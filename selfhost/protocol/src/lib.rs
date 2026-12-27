//! Explicit state machines and validated domain types shared between
//! `cloudroom-stdb-module` (SpacetimeDB WASM) and `cloudroom-stdb-bridge` (native Rust).
//!
//! Every implicit stringly-typed state machine in the control plane is replaced by an
//! exhaustive sum type with explicit legal transitions so invalid states cannot be represented.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;

pub const SANDBOX_PORT_MIN: u16 = 20_000;
pub const SANDBOX_PORT_MAX: u16 = 29_999;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum StateError {
    #[error("illegal transition from {from} to {to}")]
    IllegalTransition { from: &'static str, to: &'static str },
    #[error("invalid value for {field}: {reason}")]
    InvalidValue { field: &'static str, reason: String },
    #[error("failed to decode SATS-JSON for {ty}: {reason}")]
    Decode { ty: &'static str, reason: String },
}

// ---------------------------------------------------------------------------
// Validated domain primitives
// ---------------------------------------------------------------------------

/// Loopback host port allocated to a sandbox Core proxy (`20_000..=29_999`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(try_from = "u16", into = "u16")]
pub struct SandboxPort(u16);

impl SandboxPort {
    pub fn new(port: u16) -> Result<Self, StateError> {
        if (SANDBOX_PORT_MIN..=SANDBOX_PORT_MAX).contains(&port) {
            Ok(Self(port))
        } else {
            Err(StateError::InvalidValue {
                field: "core_port",
                reason: format!("must be in {SANDBOX_PORT_MIN}..={SANDBOX_PORT_MAX}, got {port}"),
            })
        }
    }

    #[must_use]
    pub const fn get(self) -> u16 {
        self.0
    }
}

impl TryFrom<u16> for SandboxPort {
    type Error = StateError;
    fn try_from(value: u16) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

impl From<SandboxPort> for u16 {
    fn from(value: SandboxPort) -> Self {
        value.0
    }
}

/// Validated non-empty trimmed string helper.
pub fn validate_non_empty(field: &'static str, value: &str) -> Result<(), StateError> {
    if value.trim().is_empty() {
        return Err(StateError::InvalidValue {
            field,
            reason: "must not be empty".to_owned(),
        });
    }
    Ok(())
}

/// Strict environment variable name (`[A-Za-z_][A-Za-z0-9_]*`).
pub fn validate_env_key(key: &str) -> Result<(), StateError> {
    let mut chars = key.chars();
    let Some(first) = chars.next() else {
        return Err(StateError::InvalidValue {
            field: "env_key",
            reason: "must not be empty".to_owned(),
        });
    };
    if !(first.is_ascii_alphabetic() || first == '_') {
        return Err(StateError::InvalidValue {
            field: "env_key",
            reason: format!("invalid key {key:?}: must start with ASCII letter or '_'"),
        });
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return Err(StateError::InvalidValue {
            field: "env_key",
            reason: format!("invalid key {key:?}: only ASCII alphanumeric and '_' allowed"),
        });
    }
    Ok(())
}

pub fn validate_env_value(value: &str) -> Result<(), StateError> {
    if value.contains(['\r', '\n', '\0']) {
        return Err(StateError::InvalidValue {
            field: "env_value",
            reason: "must not contain CR, LF, or NUL".to_owned(),
        });
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 1. Sandbox Lifecycle State Machine
// ---------------------------------------------------------------------------

#[cfg_attr(feature = "stdb", derive(spacetimedb::SpacetimeType))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DesiredSandboxState {
    Running,
    Stopped,
    Archived,
}

impl DesiredSandboxState {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Stopped => "stopped",
            Self::Archived => "archived",
        }
    }

    pub fn to_sats_json(self) -> Value {
        match self {
            Self::Running => json!({ "Running": [] }),
            Self::Stopped => json!({ "Stopped": [] }),
            Self::Archived => json!({ "Archived": [] }),
        }
    }

    pub fn from_sats_json(v: &Value) -> Result<Self, StateError> {
        if let Some(s) = v.as_str() {
            return match s {
                "running" | "Running" => Ok(Self::Running),
                "stopped" | "Stopped" => Ok(Self::Stopped),
                "archived" | "Archived" => Ok(Self::Archived),
                other => Err(StateError::Decode {
                    ty: "DesiredSandboxState",
                    reason: format!("unknown variant {other:?}"),
                }),
            };
        }
        if let Some(obj) = v.as_object() {
            if obj.contains_key("Running") {
                return Ok(Self::Running);
            }
            if obj.contains_key("Stopped") {
                return Ok(Self::Stopped);
            }
            if obj.contains_key("Archived") {
                return Ok(Self::Archived);
            }
        }
        Err(StateError::Decode {
            ty: "DesiredSandboxState",
            reason: format!("unexpected encoding {v}"),
        })
    }
}

/// Actual runtime lifecycle of an LXC sandbox.
///
/// Unrepresentable invalid states:
/// - `Missing` and `Provisioning` cannot hold an attached active `session_id`.
/// - Only `Running` and `Stopped` carry an optional `session_id`.
#[cfg_attr(feature = "stdb", derive(spacetimedb::SpacetimeType))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SandboxLifecycle {
    Provisioning,
    Running(Option<String>),
    Stopped(Option<String>),
    Missing,
}

impl SandboxLifecycle {
    #[must_use]
    pub const fn label(&self) -> &'static str {
        match self {
            Self::Provisioning => "provisioning",
            Self::Running(_) => "running",
            Self::Stopped(_) => "stopped",
            Self::Missing => "missing",
        }
    }

    #[must_use]
    pub fn session_id(&self) -> Option<&str> {
        match self {
            Self::Running(session_id) | Self::Stopped(session_id) => session_id.as_deref(),
            Self::Provisioning | Self::Missing => None,
        }
    }

    #[must_use]
    pub const fn is_running(&self) -> bool {
        matches!(self, Self::Running(_))
    }

    /// Enforce legal sandbox lifecycle transitions:
    /// - `Missing` cannot jump directly to `Stopped` without provisioning or running.
    pub fn transition(self, next: Self) -> Result<Self, StateError> {
        match (&self, &next) {
            (Self::Missing, Self::Stopped(_)) => Err(StateError::IllegalTransition {
                from: self.label(),
                to: next.label(),
            }),
            _ => Ok(next),
        }
    }

    pub fn to_sats_json(&self) -> Value {
        match self {
            Self::Provisioning => json!({ "Provisioning": [] }),
            Self::Running(session_id) => json!({ "Running": sats_opt(session_id.as_deref()) }),
            Self::Stopped(session_id) => json!({ "Stopped": sats_opt(session_id.as_deref()) }),
            Self::Missing => json!({ "Missing": [] }),
        }
    }

    pub fn from_sats_json(v: &Value) -> Result<Self, StateError> {
        if let Some(obj) = v.as_object() {
            if obj.contains_key("Provisioning") {
                return Ok(Self::Provisioning);
            }
            if obj.contains_key("Missing") {
                return Ok(Self::Missing);
            }
            if let Some(inner) = obj.get("Running") {
                return Ok(Self::Running(
                    parse_sats_opt(inner)
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                ));
            }
            if let Some(inner) = obj.get("Stopped") {
                return Ok(Self::Stopped(
                    parse_sats_opt(inner)
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                ));
            }
        }
        Err(StateError::Decode {
            ty: "SandboxLifecycle",
            reason: format!("unexpected encoding {v}"),
        })
    }
}

// ---------------------------------------------------------------------------
// 2. Cross-Sandbox Relay State Machine
// ---------------------------------------------------------------------------

#[cfg_attr(feature = "stdb", derive(spacetimedb::SpacetimeType))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayAction {
    Tell,
    Report,
    Stop,
    Compact,
    QueueList,
    QueueDelete,
    QueueClear,
    Archive,
    Pin,
}

impl RelayAction {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Tell => "tell",
            Self::Report => "report",
            Self::Stop => "stop",
            Self::Compact => "compact",
            Self::QueueList => "queue_list",
            Self::QueueDelete => "queue_delete",
            Self::QueueClear => "queue_clear",
            Self::Archive => "archive",
            Self::Pin => "pin",
        }
    }

    /// `Pin` is recorded in diagnostics without waking or forwarding to Core.
    #[must_use]
    pub const fn is_forwarded(self) -> bool {
        !matches!(self, Self::Pin)
    }

    pub fn parse(raw: &str) -> Result<Self, StateError> {
        match raw {
            "tell" => Ok(Self::Tell),
            "report" => Ok(Self::Report),
            "stop" => Ok(Self::Stop),
            "compact" => Ok(Self::Compact),
            "queue_list" => Ok(Self::QueueList),
            "queue_delete" => Ok(Self::QueueDelete),
            "queue_clear" => Ok(Self::QueueClear),
            "archive" => Ok(Self::Archive),
            "pin" => Ok(Self::Pin),
            other => Err(StateError::InvalidValue {
                field: "action",
                reason: format!("unsupported relay action {other:?}"),
            }),
        }
    }

    pub fn to_sats_json(self) -> Value {
        match self {
            Self::Tell => json!({ "Tell": [] }),
            Self::Report => json!({ "Report": [] }),
            Self::Stop => json!({ "Stop": [] }),
            Self::Compact => json!({ "Compact": [] }),
            Self::QueueList => json!({ "QueueList": [] }),
            Self::QueueDelete => json!({ "QueueDelete": [] }),
            Self::QueueClear => json!({ "QueueClear": [] }),
            Self::Archive => json!({ "Archive": [] }),
            Self::Pin => json!({ "Pin": [] }),
        }
    }

    pub fn from_sats_json(v: &Value) -> Result<Self, StateError> {
        if let Some(s) = v.as_str() {
            return Self::parse(&s.to_ascii_lowercase());
        }
        if let Some(obj) = v.as_object() {
            for (k, variant) in [
                ("Tell", Self::Tell),
                ("Report", Self::Report),
                ("Stop", Self::Stop),
                ("Compact", Self::Compact),
                ("QueueList", Self::QueueList),
                ("QueueDelete", Self::QueueDelete),
                ("QueueClear", Self::QueueClear),
                ("Archive", Self::Archive),
                ("Pin", Self::Pin),
            ] {
                if obj.contains_key(k) {
                    return Ok(variant);
                }
            }
        }
        Err(StateError::Decode {
            ty: "RelayAction",
            reason: format!("unexpected encoding {v}"),
        })
    }
}

/// Relay message delivery state.
///
/// Unrepresentable invalid states:
/// - `Pending` and `Delivered` cannot carry an error string.
/// - `Failed` and `TargetGone` MUST carry a non-empty `reason`.
/// - Terminal states (`Delivered`, `Failed`, `TargetGone`) cannot transition again.
#[cfg_attr(feature = "stdb", derive(spacetimedb::SpacetimeType))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum RelayDeliveryState {
    Pending,
    Delivered,
    Failed(String),
    TargetGone(String),
}

impl RelayDeliveryState {
    #[must_use]
    pub const fn label(&self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Delivered => "delivered",
            Self::Failed(_) => "failed",
            Self::TargetGone(_) => "gone",
        }
    }

    #[must_use]
    pub fn reason(&self) -> Option<&str> {
        match self {
            Self::Failed(r) | Self::TargetGone(r) => Some(r.as_str()),
            Self::Pending | Self::Delivered => None,
        }
    }

    pub fn transition(self, next: Self) -> Result<Self, StateError> {
        match (&self, &next) {
            (Self::Pending, Self::Delivered) => Ok(next),
            (Self::Pending, Self::Failed(reason)) | (Self::Pending, Self::TargetGone(reason)) => {
                validate_non_empty("reason", reason)?;
                Ok(next)
            }
            _ => Err(StateError::IllegalTransition {
                from: self.label(),
                to: next.label(),
            }),
        }
    }

    pub fn to_sats_json(&self) -> Value {
        match self {
            Self::Pending => json!({ "Pending": [] }),
            Self::Delivered => json!({ "Delivered": [] }),
            Self::Failed(reason) => json!({ "Failed": reason }),
            Self::TargetGone(reason) => json!({ "TargetGone": reason }),
        }
    }

    pub fn from_sats_json(v: &Value) -> Result<Self, StateError> {
        if let Some(obj) = v.as_object() {
            if obj.contains_key("Pending") {
                return Ok(Self::Pending);
            }
            if obj.contains_key("Delivered") {
                return Ok(Self::Delivered);
            }
            if let Some(inner) = obj.get("Failed") {
                return Ok(Self::Failed(extract_sats_field_str(inner, "reason").unwrap_or_default()));
            }
            if let Some(inner) = obj.get("TargetGone") {
                return Ok(Self::TargetGone(
                    extract_sats_field_str(inner, "reason").unwrap_or_default(),
                ));
            }
        }
        Err(StateError::Decode {
            ty: "RelayDeliveryState",
            reason: format!("unexpected encoding {v}"),
        })
    }
}

// ---------------------------------------------------------------------------
// 3. Automation Loop Mode State Machine
// ---------------------------------------------------------------------------

/// Loop scheduling mode.
///
/// Unrepresentable invalid states:
/// - `Active` is guaranteed to have `interval_secs >= 1`.
/// - `ManualOnly` cannot hold a scheduling interval.
#[cfg_attr(feature = "stdb", derive(spacetimedb::SpacetimeType))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum LoopMode {
    Active(u64),
    Paused(u64),
    ManualOnly,
}

impl LoopMode {
    pub fn from_parts(paused: bool, interval_secs: u64) -> Self {
        if interval_secs == 0 {
            Self::ManualOnly
        } else if paused {
            Self::Paused(interval_secs)
        } else {
            Self::Active(interval_secs)
        }
    }

    pub fn validate(self) -> Result<Self, StateError> {
        match self {
            Self::Active(0) | Self::Paused(0) => Err(StateError::InvalidValue {
                field: "interval_secs",
                reason: "scheduled loop requires interval_secs >= 1 (use ManualOnly otherwise)"
                    .to_owned(),
            }),
            valid => Ok(valid),
        }
    }

    #[must_use]
    pub const fn is_paused(self) -> bool {
        matches!(self, Self::Paused(_))
    }

    #[must_use]
    pub const fn active_interval_secs(self) -> Option<u64> {
        match self {
            Self::Active(secs) if secs > 0 => Some(secs),
            _ => None,
        }
    }

    #[must_use]
    pub const fn interval_secs(self) -> u64 {
        match self {
            Self::Active(secs) | Self::Paused(secs) => secs,
            Self::ManualOnly => 0,
        }
    }

    pub fn to_sats_json(self) -> Value {
        match self {
            Self::Active(secs) => json!({ "Active": secs }),
            Self::Paused(secs) => json!({ "Paused": secs }),
            Self::ManualOnly => json!({ "ManualOnly": [] }),
        }
    }

    pub fn from_sats_json(v: &Value) -> Result<Self, StateError> {
        if let Some(obj) = v.as_object() {
            if obj.contains_key("ManualOnly") {
                return Ok(Self::ManualOnly);
            }
            if let Some(inner) = obj.get("Active") {
                let n = extract_sats_field_u64(inner, "interval_secs").unwrap_or(0);
                return Self::Active(n).validate();
            }
            if let Some(inner) = obj.get("Paused") {
                let n = extract_sats_field_u64(inner, "interval_secs").unwrap_or(0);
                return Self::Paused(n).validate();
            }
        }
        Err(StateError::Decode {
            ty: "LoopMode",
            reason: format!("unexpected encoding {v}"),
        })
    }
}

// ---------------------------------------------------------------------------
// 4. Loop Run Outbox State Machine
// ---------------------------------------------------------------------------

#[cfg_attr(feature = "stdb", derive(spacetimedb::SpacetimeType))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DispatchedLoopRun {
    pub request_id: String,
    pub woke_sandbox: bool,
}

/// Outbox execution state for a single scheduled loop firing.
///
/// Legal transitions:
/// - `Pending -> Dispatched | Skipped | Failed`
/// - `Dispatched -> Done | Failed`
/// - `Done`, `Skipped`, `Failed` are strictly terminal.
#[cfg_attr(feature = "stdb", derive(spacetimedb::SpacetimeType))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum LoopRunState {
    Pending,
    Dispatched(DispatchedLoopRun),
    Done(String),
    Skipped(String),
    Failed(String),
}

impl LoopRunState {
    #[must_use]
    pub const fn label(&self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Dispatched(_) => "dispatched",
            Self::Done(_) => "done",
            Self::Skipped(_) => "skipped",
            Self::Failed(_) => "failed",
        }
    }

    #[must_use]
    pub const fn is_pending(&self) -> bool {
        matches!(self, Self::Pending)
    }

    pub fn transition(self, next: Self) -> Result<Self, StateError> {
        match (&self, &next) {
            (Self::Pending, Self::Dispatched(info)) => {
                validate_non_empty("request_id", &info.request_id)?;
                Ok(next)
            }
            (Self::Pending, Self::Skipped(reason)) => {
                validate_non_empty("reason", reason)?;
                Ok(next)
            }
            (Self::Pending, Self::Failed(error))
            | (Self::Dispatched(_), Self::Failed(error)) => {
                validate_non_empty("error", error)?;
                Ok(next)
            }
            (Self::Dispatched(_), Self::Done(_)) => Ok(next),
            _ => Err(StateError::IllegalTransition {
                from: self.label(),
                to: next.label(),
            }),
        }
    }

    pub fn to_sats_json(&self) -> Value {
        match self {
            Self::Pending => json!({ "Pending": [] }),
            Self::Dispatched(info) => json!({
                "Dispatched": {
                    "request_id": info.request_id,
                    "woke_sandbox": info.woke_sandbox
                }
            }),
            Self::Done(result_json) => json!({ "Done": result_json }),
            Self::Skipped(reason) => json!({ "Skipped": reason }),
            Self::Failed(error) => json!({ "Failed": error }),
        }
    }

    pub fn from_sats_json(v: &Value) -> Result<Self, StateError> {
        if let Some(obj) = v.as_object() {
            if obj.contains_key("Pending") {
                return Ok(Self::Pending);
            }
            if let Some(inner) = obj.get("Dispatched") {
                return Ok(Self::Dispatched(DispatchedLoopRun {
                    request_id: extract_sats_field_str(inner, "request_id").unwrap_or_default(),
                    woke_sandbox: extract_sats_field_bool(inner, "woke_sandbox").unwrap_or(false),
                }));
            }
            if let Some(inner) = obj.get("Done") {
                return Ok(Self::Done(
                    extract_sats_field_str(inner, "result_json").unwrap_or_default(),
                ));
            }
            if let Some(inner) = obj.get("Skipped") {
                return Ok(Self::Skipped(
                    extract_sats_field_str(inner, "reason").unwrap_or_default(),
                ));
            }
            if let Some(inner) = obj.get("Failed") {
                return Ok(Self::Failed(
                    extract_sats_field_str(inner, "error").unwrap_or_default(),
                ));
            }
        }
        Err(StateError::Decode {
            ty: "LoopRunState",
            reason: format!("unexpected encoding {v}"),
        })
    }
}

// ---------------------------------------------------------------------------
// 5. Thread Lifecycle State Machine (Phase-2 ready)
// ---------------------------------------------------------------------------

#[cfg_attr(feature = "stdb", derive(spacetimedb::SpacetimeType))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThreadLifecycleState {
    Pending,
    Starting,
    Active,
    Idle,
    Stopping,
    Error,
    Archived,
    Deleted,
}

impl ThreadLifecycleState {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Starting => "starting",
            Self::Active => "active",
            Self::Idle => "idle",
            Self::Stopping => "stopping",
            Self::Error => "error",
            Self::Archived => "archived",
            Self::Deleted => "deleted",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, StateError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "pending" => Ok(Self::Pending),
            "starting" => Ok(Self::Starting),
            "active" | "running" => Ok(Self::Active),
            "idle" | "waiting" | "open" => Ok(Self::Idle),
            "stopping" => Ok(Self::Stopping),
            "error" | "failed" => Ok(Self::Error),
            "archived" => Ok(Self::Archived),
            "deleted" => Ok(Self::Deleted),
            other => Err(StateError::InvalidValue {
                field: "thread_status",
                reason: format!("unknown thread lifecycle state {other:?}"),
            }),
        }
    }

    /// `Deleted` is terminal: a deleted thread cannot transition back to any live state.
    pub fn transition(self, next: Self) -> Result<Self, StateError> {
        if self == Self::Deleted && next != Self::Deleted {
            return Err(StateError::IllegalTransition {
                from: self.as_str(),
                to: next.as_str(),
            });
        }
        Ok(next)
    }

    pub fn to_sats_json(self) -> Value {
        match self {
            Self::Pending => json!({ "Pending": [] }),
            Self::Starting => json!({ "Starting": [] }),
            Self::Active => json!({ "Active": [] }),
            Self::Idle => json!({ "Idle": [] }),
            Self::Stopping => json!({ "Stopping": [] }),
            Self::Error => json!({ "Error": [] }),
            Self::Archived => json!({ "Archived": [] }),
            Self::Deleted => json!({ "Deleted": [] }),
        }
    }

    pub fn from_sats_json(v: &Value) -> Result<Self, StateError> {
        if let Some(s) = v.as_str() {
            return Self::parse(s);
        }
        if let Some(obj) = v.as_object() {
            for (k, variant) in [
                ("Pending", Self::Pending),
                ("Starting", Self::Starting),
                ("Active", Self::Active),
                ("Idle", Self::Idle),
                ("Stopping", Self::Stopping),
                ("Error", Self::Error),
                ("Archived", Self::Archived),
                ("Deleted", Self::Deleted),
            ] {
                if obj.contains_key(k) {
                    return Ok(variant);
                }
            }
        }
        Err(StateError::Decode {
            ty: "ThreadLifecycleState",
            reason: format!("unexpected encoding {v}"),
        })
    }
}

// ---------------------------------------------------------------------------
// 6. Ordered Thread Access Policy & Auto-Delete Retention Policy
// ---------------------------------------------------------------------------

/// Monotonically ordered thread access level (`Off < Read < Full`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThreadAccessLevel {
    Off,
    Read,
    Full,
}

impl ThreadAccessLevel {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Read => "read",
            Self::Full => "full",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, StateError> {
        match raw {
            "off" => Ok(Self::Off),
            "read" => Ok(Self::Read),
            "full" => Ok(Self::Full),
            other => Err(StateError::InvalidValue {
                field: "thread_access_level",
                reason: format!("invalid thread access level {other:?}"),
            }),
        }
    }

    /// Monotone lowering: never raises access above `self`.
    #[must_use]
    pub fn lower_to(self, requested: Self) -> Self {
        self.min(requested)
    }
}

/// Allowed auto-delete retention windows. Invalid day counts cannot be represented.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AutoDeletePolicy {
    Never,
    Days30,
    Days90,
    Days180,
    Days365,
}

impl AutoDeletePolicy {
    pub fn from_json(v: &Value) -> Result<Self, StateError> {
        if v.is_null() {
            return Ok(Self::Never);
        }
        if v.as_f64().is_some_and(|f| f.fract() != 0.0) {
            return Err(StateError::InvalidValue {
                field: "auto_delete_days",
                reason: format!("non-integer retention days {v}"),
            });
        }
        match v.as_i64() {
            Some(30) => Ok(Self::Days30),
            Some(90) => Ok(Self::Days90),
            Some(180) => Ok(Self::Days180),
            Some(365) => Ok(Self::Days365),
            _ => Err(StateError::InvalidValue {
                field: "auto_delete_days",
                reason: format!("expected null, 30, 90, 180, or 365; got {v}"),
            }),
        }
    }

    #[must_use]
    pub const fn days(self) -> Option<i64> {
        match self {
            Self::Never => None,
            Self::Days30 => Some(30),
            Self::Days90 => Some(90),
            Self::Days180 => Some(180),
            Self::Days365 => Some(365),
        }
    }

    #[must_use]
    pub fn to_json(self) -> Value {
        match self.days() {
            Some(d) => json!(d),
            None => Value::Null,
        }
    }
}

// ---------------------------------------------------------------------------
// SATS-JSON helpers
// ---------------------------------------------------------------------------

pub fn sats_opt<T: Serialize>(value: Option<T>) -> Value {
    match value {
        Some(v) => json!({ "some": v }),
        None => json!({ "none": [] }),
    }
}

pub fn parse_sats_opt(value: &Value) -> Option<&Value> {
    match value {
        Value::Null => None,
        Value::Object(map) => {
            if let Some(inner) = map.get("some") {
                Some(inner)
            } else if map.contains_key("none") {
                None
            } else {
                Some(value)
            }
        }
        other => Some(other),
    }
}

fn extract_sats_field_str(container: &Value, name: &str) -> Option<String> {
    if let Some(obj) = container.as_object() {
        return obj.get(name).and_then(Value::as_str).map(ToOwned::to_owned);
    }
    if let Some(arr) = container.as_array() {
        return arr.first().and_then(Value::as_str).map(ToOwned::to_owned);
    }
    container.as_str().map(ToOwned::to_owned)
}

fn extract_sats_field_u64(container: &Value, name: &str) -> Option<u64> {
    if let Some(obj) = container.as_object() {
        return obj.get(name).and_then(Value::as_u64);
    }
    if let Some(arr) = container.as_array() {
        return arr.first().and_then(Value::as_u64);
    }
    container.as_u64()
}

fn extract_sats_field_bool(container: &Value, name: &str) -> Option<bool> {
    if let Some(obj) = container.as_object() {
        return obj.get(name).and_then(Value::as_bool);
    }
    if let Some(arr) = container.as_array() {
        return arr.get(1).and_then(Value::as_bool);
    }
    container.as_bool()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sandbox_port_rejects_out_of_range() {
        assert!(SandboxPort::new(0).is_err());
        assert!(SandboxPort::new(19_999).is_err());
        assert!(SandboxPort::new(30_000).is_err());
        assert_eq!(SandboxPort::new(20_000).unwrap().get(), 20_000);
        assert_eq!(SandboxPort::new(29_999).unwrap().get(), 29_999);
    }

    #[test]
    fn sandbox_lifecycle_forbids_missing_to_stopped() {
        assert!(
            SandboxLifecycle::Missing
                .transition(SandboxLifecycle::Stopped(None))
                .is_err()
        );
        assert!(
            SandboxLifecycle::Missing
                .transition(SandboxLifecycle::Provisioning)
                .is_ok()
        );
        let running = SandboxLifecycle::Running(Some("cr_1".into()));
        assert_eq!(
            SandboxLifecycle::from_sats_json(&running.to_sats_json()).unwrap(),
            running
        );
        assert!(
            running
                .transition(SandboxLifecycle::Stopped(Some("cr_1".into())))
                .is_ok()
        );
    }

    #[test]
    fn relay_delivery_is_strictly_one_way_and_requires_reasons() {
        assert!(
            RelayDeliveryState::Pending
                .transition(RelayDeliveryState::Delivered)
                .is_ok()
        );
        assert!(
            RelayDeliveryState::Pending
                .transition(RelayDeliveryState::Failed("".into()))
                .is_err()
        );
        assert!(
            RelayDeliveryState::Delivered
                .transition(RelayDeliveryState::Pending)
                .is_err()
        );
        assert!(
            RelayDeliveryState::TargetGone("local".into())
                .transition(RelayDeliveryState::Delivered)
                .is_err()
        );
    }

    #[test]
    fn loop_mode_forbids_active_zero_interval() {
        assert!(LoopMode::Active(0).validate().is_err());
        assert!(LoopMode::Paused(0).validate().is_err());
        assert_eq!(LoopMode::from_parts(false, 0), LoopMode::ManualOnly);
        assert_eq!(
            LoopMode::from_parts(false, 60).active_interval_secs(),
            Some(60)
        );
        assert_eq!(LoopMode::from_parts(true, 60).active_interval_secs(), None);
        assert_eq!(
            LoopMode::from_sats_json(&LoopMode::Active(90).to_sats_json()).unwrap(),
            LoopMode::Active(90)
        );
    }

    #[test]
    fn loop_run_state_transitions_and_sats_roundtrip() {
        let s = LoopRunState::Pending
            .transition(LoopRunState::Dispatched(DispatchedLoopRun {
                request_id: "loop_1".into(),
                woke_sandbox: true,
            }))
            .unwrap();
        let encoded = s.to_sats_json();
        assert_eq!(LoopRunState::from_sats_json(&encoded).unwrap(), s);

        let done = s.transition(LoopRunState::Done("{}".into())).unwrap();
        assert!(done.clone().transition(LoopRunState::Pending).is_err());
        assert!(
            LoopRunState::Pending
                .transition(LoopRunState::Done("{}".into()))
                .is_err()
        );
    }

    #[test]
    fn thread_deleted_is_terminal() {
        assert!(
            ThreadLifecycleState::Deleted
                .transition(ThreadLifecycleState::Active)
                .is_err()
        );
        assert!(
            ThreadLifecycleState::Idle
                .transition(ThreadLifecycleState::Deleted)
                .is_ok()
        );
    }
}
