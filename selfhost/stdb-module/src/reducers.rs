use spacetimedb::{ReducerContext, ScheduleAt, Table, Timestamp};

use crate::tables::*;

const MICROS_PER_MILLI: i64 = 1_000;
const MICROS_PER_SEC: u64 = 1_000_000;

/// Converts a SpacetimeDB `Timestamp` to milliseconds since the Unix epoch.
pub fn timestamp_to_ms(ts: Timestamp) -> i64 {
    ts.to_micros_since_unix_epoch() / MICROS_PER_MILLI
}

/// Computes the next scheduled timestamp in microseconds since the Unix epoch.
pub fn next_schedule_time_micros(now_micros: i64, interval_secs: u64) -> Result<i64, String> {
    if interval_secs == 0 {
        return Err("interval_secs must be greater than zero".into());
    }
    let delta_u64 = interval_secs
        .checked_mul(MICROS_PER_SEC)
        .ok_or_else(|| "interval_secs overflows microseconds".to_string())?;
    let delta_i64 = i64::try_from(delta_u64)
        .map_err(|_| "interval_secs overflows signed microsecond timestamp".to_string())?;
    now_micros
        .checked_add(delta_i64)
        .ok_or_else(|| "scheduled timestamp overflows i64 microseconds".to_string())
}

pub fn next_schedule_at(now: Timestamp, interval_secs: u64) -> Result<ScheduleAt, String> {
    let next_micros = next_schedule_time_micros(now.to_micros_since_unix_epoch(), interval_secs)?;
    Ok(ScheduleAt::Time(Timestamp::from_micros_since_unix_epoch(
        next_micros,
    )))
}

pub fn validate_non_empty(field: &str, value: &str) -> Result<(), String> {
    if value.trim().is_empty() {
        return Err(format!("{field} must not be empty"));
    }
    Ok(())
}

/// Validates an environment variable key against `[A-Za-z_][A-Za-z0-9_]*`.
pub fn validate_env_key(key: &str) -> Result<(), String> {
    let mut chars = key.chars();
    let Some(first) = chars.next() else {
        return Err("env secret key must not be empty".into());
    };
    if !(first.is_ascii_alphabetic() || first == '_') {
        return Err(format!(
            "invalid env secret key {key:?}: must start with [A-Za-z_]"
        ));
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return Err(format!(
            "invalid env secret key {key:?}: must match [A-Za-z_][A-Za-z0-9_]*"
        ));
    }
    Ok(())
}

/// Rejects control characters (`\r`, `\n`, `\0`) that can break dotenv/env serialization.
pub fn validate_env_value(value: &str) -> Result<(), String> {
    if value.bytes().any(|b| matches!(b, b'\r' | b'\n' | b'\0')) {
        return Err("env secret value must not contain CR, LF, or NUL bytes".into());
    }
    Ok(())
}

pub fn validate_desired_state(state: &str) -> Result<(), String> {
    match state {
        "running" | "stopped" => Ok(()),
        other => Err(format!(
            "invalid desired_state {other:?}: expected \"running\" or \"stopped\""
        )),
    }
}

pub fn validate_actual_state(state: &str) -> Result<(), String> {
    match state {
        "running" | "stopped" | "missing" => Ok(()),
        other => Err(format!(
            "invalid actual_state {other:?}: expected \"running\", \"stopped\", or \"missing\""
        )),
    }
}

pub fn validate_relay_status(status: &str) -> Result<(), String> {
    match status {
        "pending" | "delivered" | "failed" | "gone" => Ok(()),
        other => Err(format!(
            "invalid relay status {other:?}: expected \"pending\", \"delivered\", \"failed\", or \"gone\""
        )),
    }
}

pub fn validate_loop_run_status(status: &str) -> Result<(), String> {
    match status {
        "pending" | "dispatched" | "done" | "failed" | "skipped" => Ok(()),
        other => Err(format!(
            "invalid loop run status {other:?}: expected \"pending\", \"dispatched\", \"done\", \"failed\", or \"skipped\""
        )),
    }
}

pub(crate) fn seed_config_if_missing(
    ctx: &ReducerContext,
    key: &str,
    value_json: &str,
    now_ms: i64,
) {
    let key_owned = key.to_string();
    if ctx.db.config_entry().key().find(&key_owned).is_none() {
        ctx.db.config_entry().insert(ConfigEntry {
            key: key_owned,
            value_json: value_json.to_string(),
            updated_at_ms: now_ms,
        });
    }
}

fn clear_loop_schedules(ctx: &ReducerContext, loop_id: &String) {
    let stale_ids: Vec<u64> = ctx
        .db
        .loop_schedule()
        .loop_id()
        .filter(loop_id)
        .map(|row| row.scheduled_id)
        .collect();
    for scheduled_id in stale_ids {
        ctx.db.loop_schedule().scheduled_id().delete(&scheduled_id);
    }
}

// ---------------------------------------------------------------------------
// Config, secrets, and logins
// ---------------------------------------------------------------------------

#[spacetimedb::reducer]
pub fn set_config(ctx: &ReducerContext, key: String, value_json: String) -> Result<(), String> {
    validate_non_empty("key", &key)?;
    let row = ConfigEntry {
        key: key.clone(),
        value_json,
        updated_at_ms: timestamp_to_ms(ctx.timestamp),
    };
    if ctx.db.config_entry().key().find(&key).is_some() {
        ctx.db.config_entry().key().update(row);
    } else {
        ctx.db.config_entry().insert(row);
    }
    Ok(())
}

#[spacetimedb::reducer]
pub fn set_env_secret(ctx: &ReducerContext, key: String, value: String) -> Result<(), String> {
    validate_env_key(&key)?;
    validate_env_value(&value)?;
    let row = EnvSecret {
        key: key.clone(),
        value,
        updated_at_ms: timestamp_to_ms(ctx.timestamp),
    };
    if ctx.db.env_secret().key().find(&key).is_some() {
        ctx.db.env_secret().key().update(row);
    } else {
        ctx.db.env_secret().insert(row);
    }
    Ok(())
}

#[spacetimedb::reducer]
pub fn delete_env_secret(ctx: &ReducerContext, key: String) -> Result<(), String> {
    validate_non_empty("key", &key)?;
    ctx.db.env_secret().key().delete(&key);
    Ok(())
}

#[spacetimedb::reducer]
pub fn set_login(ctx: &ReducerContext, name: String, payload_json: String) -> Result<(), String> {
    validate_non_empty("name", &name)?;
    let row = LoginEntry {
        name: name.clone(),
        payload_json,
        updated_at_ms: timestamp_to_ms(ctx.timestamp),
    };
    if ctx.db.login_entry().name().find(&name).is_some() {
        ctx.db.login_entry().name().update(row);
    } else {
        ctx.db.login_entry().insert(row);
    }
    Ok(())
}

#[spacetimedb::reducer]
pub fn delete_login(ctx: &ReducerContext, name: String) -> Result<(), String> {
    validate_non_empty("name", &name)?;
    ctx.db.login_entry().name().delete(&name);
    Ok(())
}

// ---------------------------------------------------------------------------
// Sandboxes
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
#[spacetimedb::reducer]
pub fn upsert_sandbox(
    ctx: &ReducerContext,
    thread_id: String,
    sandbox_name: String,
    store_id: String,
    core_port: u16,
    core_url: String,
    core_token: String,
    session_id: Option<String>,
    parent_thread_id: Option<String>,
    environment_id: Option<String>,
    secrets_json: Option<String>,
    allow_mac: bool,
    gpu_attached: bool,
    desired_state: String,
    actual_state: String,
    generation: u64,
) -> Result<(), String> {
    validate_non_empty("thread_id", &thread_id)?;
    validate_non_empty("sandbox_name", &sandbox_name)?;
    validate_non_empty("store_id", &store_id)?;
    validate_non_empty("core_url", &core_url)?;
    validate_non_empty("core_token", &core_token)?;
    validate_desired_state(&desired_state)?;
    validate_actual_state(&actual_state)?;

    if let Some(other) = ctx.db.sandbox().sandbox_name().find(&sandbox_name)
        && other.thread_id != thread_id
    {
        return Err(format!(
            "sandbox_name {sandbox_name:?} already belongs to thread {}",
            other.thread_id
        ));
    }
    if let Some(other) = ctx.db.sandbox().store_id().find(&store_id)
        && other.thread_id != thread_id
    {
        return Err(format!(
            "store_id {store_id:?} already belongs to thread {}",
            other.thread_id
        ));
    }

    let now_ms = timestamp_to_ms(ctx.timestamp);
    if let Some(existing) = ctx.db.sandbox().thread_id().find(&thread_id) {
        ctx.db.sandbox().thread_id().update(Sandbox {
            thread_id,
            sandbox_name,
            store_id,
            core_port,
            core_url,
            core_token,
            session_id,
            parent_thread_id,
            environment_id,
            secrets_json,
            allow_mac,
            gpu_attached,
            desired_state,
            actual_state,
            generation,
            created_at_ms: existing.created_at_ms,
            updated_at_ms: now_ms,
        });
    } else {
        ctx.db.sandbox().insert(Sandbox {
            thread_id,
            sandbox_name,
            store_id,
            core_port,
            core_url,
            core_token,
            session_id,
            parent_thread_id,
            environment_id,
            secrets_json,
            allow_mac,
            gpu_attached,
            desired_state,
            actual_state,
            generation,
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
        });
    }
    Ok(())
}

/// Updates sandbox desired/actual state. Preserves existing `session_id` when `None` is passed.
#[spacetimedb::reducer]
pub fn update_sandbox_state(
    ctx: &ReducerContext,
    thread_id: String,
    desired_state: String,
    actual_state: String,
    session_id: Option<String>,
) -> Result<(), String> {
    validate_non_empty("thread_id", &thread_id)?;
    validate_desired_state(&desired_state)?;
    validate_actual_state(&actual_state)?;

    let existing = ctx
        .db
        .sandbox()
        .thread_id()
        .find(&thread_id)
        .ok_or_else(|| "sandbox_not_found".to_string())?;

    ctx.db.sandbox().thread_id().update(Sandbox {
        desired_state,
        actual_state,
        session_id: session_id.or(existing.session_id),
        updated_at_ms: timestamp_to_ms(ctx.timestamp),
        ..existing
    });
    Ok(())
}

#[spacetimedb::reducer]
pub fn delete_sandbox(ctx: &ReducerContext, thread_id: String) -> Result<(), String> {
    validate_non_empty("thread_id", &thread_id)?;
    ctx.db.sandbox().thread_id().delete(&thread_id);
    Ok(())
}

// ---------------------------------------------------------------------------
// History chunks
// ---------------------------------------------------------------------------

#[spacetimedb::reducer]
pub fn put_history_chunk(
    ctx: &ReducerContext,
    chunk_key: String,
    store_id: String,
    session_id: String,
    first_seq: u64,
    last_seq: u64,
    gzip_bytes: Vec<u8>,
) -> Result<(), String> {
    validate_non_empty("chunk_key", &chunk_key)?;
    validate_non_empty("store_id", &store_id)?;
    validate_non_empty("session_id", &session_id)?;
    if first_seq > last_seq {
        return Err(format!(
            "invalid chunk sequence range: first_seq ({first_seq}) > last_seq ({last_seq})"
        ));
    }
    if ctx.db.history_chunk().chunk_key().find(&chunk_key).is_some() {
        return Err("chunk_exists".into());
    }

    ctx.db.history_chunk().insert(HistoryChunk {
        chunk_key,
        store_id,
        session_id,
        first_seq,
        last_seq,
        gzip_bytes,
        created_at_ms: timestamp_to_ms(ctx.timestamp),
    });
    Ok(())
}

// ---------------------------------------------------------------------------
// Relay messages
// ---------------------------------------------------------------------------

#[spacetimedb::reducer]
pub fn enqueue_relay(
    ctx: &ReducerContext,
    from_thread_id: String,
    to_thread_id: String,
    request_id: String,
    action: String,
    payload_json: String,
) -> Result<(), String> {
    validate_non_empty("from_thread_id", &from_thread_id)?;
    validate_non_empty("to_thread_id", &to_thread_id)?;
    validate_non_empty("request_id", &request_id)?;
    validate_non_empty("action", &action)?;

    ctx.db.relay_message().insert(RelayMessage {
        id: 0,
        from_thread_id,
        to_thread_id,
        request_id,
        action,
        payload_json,
        status: "pending".into(),
        error: None,
        created_at_ms: timestamp_to_ms(ctx.timestamp),
    });
    Ok(())
}

#[spacetimedb::reducer]
pub fn ack_relay(
    ctx: &ReducerContext,
    id: u64,
    status: String,
    error: Option<String>,
) -> Result<(), String> {
    validate_relay_status(&status)?;
    let existing = ctx
        .db
        .relay_message()
        .id()
        .find(&id)
        .ok_or_else(|| "relay_not_found".to_string())?;

    ctx.db.relay_message().id().update(RelayMessage {
        status,
        error,
        ..existing
    });
    Ok(())
}

// ---------------------------------------------------------------------------
// Automation loops & scheduler
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
#[spacetimedb::reducer]
pub fn upsert_loop(
    ctx: &ReducerContext,
    loop_id: String,
    project_id: String,
    name: String,
    schedule_json: String,
    payload_json: String,
    interval_secs: u64,
    paused: bool,
) -> Result<(), String> {
    validate_non_empty("loop_id", &loop_id)?;
    validate_non_empty("project_id", &project_id)?;
    validate_non_empty("name", &name)?;

    let scheduled_at = if !paused && interval_secs > 0 {
        Some(next_schedule_at(ctx.timestamp, interval_secs)?)
    } else {
        None
    };

    let now_ms = timestamp_to_ms(ctx.timestamp);
    if let Some(existing) = ctx.db.automation_loop().loop_id().find(&loop_id) {
        ctx.db.automation_loop().loop_id().update(AutomationLoop {
            loop_id: loop_id.clone(),
            project_id,
            name,
            schedule_json,
            payload_json,
            interval_secs,
            paused,
            last_run_at_ms: existing.last_run_at_ms,
            created_at_ms: existing.created_at_ms,
            updated_at_ms: now_ms,
        });
    } else {
        ctx.db.automation_loop().insert(AutomationLoop {
            loop_id: loop_id.clone(),
            project_id,
            name,
            schedule_json,
            payload_json,
            interval_secs,
            paused,
            last_run_at_ms: None,
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
        });
    }

    clear_loop_schedules(ctx, &loop_id);
    if let Some(scheduled_at) = scheduled_at {
        ctx.db.loop_schedule().insert(LoopSchedule {
            scheduled_id: 0,
            scheduled_at,
            loop_id,
        });
    }
    Ok(())
}

#[spacetimedb::reducer]
pub fn delete_loop(ctx: &ReducerContext, loop_id: String) -> Result<(), String> {
    validate_non_empty("loop_id", &loop_id)?;
    clear_loop_schedules(ctx, &loop_id);
    ctx.db.automation_loop().loop_id().delete(&loop_id);
    Ok(())
}

#[spacetimedb::reducer]
pub fn run_scheduled_loop(ctx: &ReducerContext, arg: LoopSchedule) {
    let Some(loop_row) = ctx.db.automation_loop().loop_id().find(&arg.loop_id) else {
        log::debug!("skipping scheduled run for deleted loop {}", arg.loop_id);
        return;
    };
    if loop_row.paused {
        log::debug!("skipping scheduled run for paused loop {}", arg.loop_id);
        return;
    }

    let now_ms = timestamp_to_ms(ctx.timestamp);
    ctx.db.loop_run_outbox().insert(LoopRunOutbox {
        id: 0,
        loop_id: arg.loop_id.clone(),
        fired_at_ms: now_ms,
        status: "pending".into(),
        result_json: None,
    });

    let interval_secs = loop_row.interval_secs;
    ctx.db.automation_loop().loop_id().update(AutomationLoop {
        last_run_at_ms: Some(now_ms),
        updated_at_ms: now_ms,
        ..loop_row
    });

    if interval_secs > 0 {
        match next_schedule_at(ctx.timestamp, interval_secs) {
            Ok(scheduled_at) => {
                ctx.db.loop_schedule().insert(LoopSchedule {
                    scheduled_id: 0,
                    scheduled_at,
                    loop_id: arg.loop_id,
                });
            }
            Err(err) => {
                log::error!("failed to reschedule loop {}: {err}", arg.loop_id);
            }
        }
    }
}

#[spacetimedb::reducer]
pub fn ack_loop_run(
    ctx: &ReducerContext,
    id: u64,
    status: String,
    result_json: Option<String>,
) -> Result<(), String> {
    validate_loop_run_status(&status)?;
    let existing = ctx
        .db
        .loop_run_outbox()
        .id()
        .find(&id)
        .ok_or_else(|| "loop_run_not_found".to_string())?;

    ctx.db.loop_run_outbox().id().update(LoopRunOutbox {
        status,
        result_json,
        ..existing
    });
    Ok(())
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

#[spacetimedb::reducer]
pub fn append_diagnostic(
    ctx: &ReducerContext,
    store_id: String,
    kind: String,
    payload_json: String,
) -> Result<(), String> {
    validate_non_empty("store_id", &store_id)?;
    validate_non_empty("kind", &kind)?;

    ctx.db.diagnostic_log().insert(DiagnosticLog {
        id: 0,
        store_id,
        kind,
        payload_json,
        created_at_ms: timestamp_to_ms(ctx.timestamp),
    });
    Ok(())
}

// ---------------------------------------------------------------------------
// Phase-2 reducers
// ---------------------------------------------------------------------------

#[spacetimedb::reducer]
pub fn upsert_project(
    ctx: &ReducerContext,
    id: String,
    name: String,
    repo_url: Option<String>,
    default_branch: Option<String>,
) -> Result<(), String> {
    validate_non_empty("id", &id)?;
    validate_non_empty("name", &name)?;

    let now_ms = timestamp_to_ms(ctx.timestamp);
    if let Some(existing) = ctx.db.project().id().find(&id) {
        ctx.db.project().id().update(Project {
            id,
            name,
            repo_url,
            default_branch,
            created_at_ms: existing.created_at_ms,
            updated_at_ms: now_ms,
        });
    } else {
        ctx.db.project().insert(Project {
            id,
            name,
            repo_url,
            default_branch,
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
        });
    }
    Ok(())
}

#[spacetimedb::reducer]
pub fn upsert_thread_row(
    ctx: &ReducerContext,
    id: String,
    project_id: String,
    title: Option<String>,
    status: String,
    parent_thread_id: Option<String>,
    sandbox_thread_id: Option<String>,
) -> Result<(), String> {
    validate_non_empty("id", &id)?;
    validate_non_empty("project_id", &project_id)?;
    validate_non_empty("status", &status)?;

    let now_ms = timestamp_to_ms(ctx.timestamp);
    if let Some(existing) = ctx.db.thread_row().id().find(&id) {
        ctx.db.thread_row().id().update(ThreadRow {
            id,
            project_id,
            title,
            status,
            parent_thread_id,
            sandbox_thread_id,
            created_at_ms: existing.created_at_ms,
            updated_at_ms: now_ms,
        });
    } else {
        ctx.db.thread_row().insert(ThreadRow {
            id,
            project_id,
            title,
            status,
            parent_thread_id,
            sandbox_thread_id,
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
        });
    }
    Ok(())
}

#[spacetimedb::reducer]
pub fn append_thread_event(
    ctx: &ReducerContext,
    thread_id: String,
    sequence: u64,
    kind: String,
    payload_json: String,
) -> Result<(), String> {
    validate_non_empty("thread_id", &thread_id)?;
    validate_non_empty("kind", &kind)?;

    let already_exists = ctx
        .db
        .thread_event()
        .thread_id()
        .filter(&thread_id)
        .any(|existing| existing.sequence == sequence);
    if already_exists {
        return Ok(());
    }

    ctx.db.thread_event().insert(ThreadEvent {
        id: 0,
        thread_id,
        sequence,
        kind,
        payload_json,
        created_at_ms: timestamp_to_ms(ctx.timestamp),
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_key_validation() {
        assert!(validate_env_key("FOO").is_ok());
        assert!(validate_env_key("_BAR_123").is_ok());
        assert!(validate_env_key("a1_b2").is_ok());

        assert!(validate_env_key("").is_err());
        assert!(validate_env_key("1ABC").is_err());
        assert!(validate_env_key("FOO-BAR").is_err());
        assert!(validate_env_key("FOO.BAR").is_err());
        assert!(validate_env_key("FOO BAR").is_err());
        assert!(validate_env_key("FOO=1").is_err());
    }

    #[test]
    fn env_value_validation() {
        assert!(validate_env_value("").is_ok());
        assert!(validate_env_value("sk-test-123!@#$%").is_ok());
        assert!(validate_env_value("line1\nline2").is_err());
        assert!(validate_env_value("line1\rline2").is_err());
        assert!(validate_env_value("nul\0byte").is_err());
    }

    #[test]
    fn state_and_status_validation() {
        assert!(validate_desired_state("running").is_ok());
        assert!(validate_desired_state("stopped").is_ok());
        assert!(validate_desired_state("missing").is_err());

        assert!(validate_actual_state("running").is_ok());
        assert!(validate_actual_state("stopped").is_ok());
        assert!(validate_actual_state("missing").is_ok());
        assert!(validate_actual_state("crashed").is_err());

        for s in ["pending", "delivered", "failed", "gone"] {
            assert!(validate_relay_status(s).is_ok());
        }
        assert!(validate_relay_status("unknown").is_err());

        for s in ["pending", "dispatched", "done", "failed"] {
            assert!(validate_loop_run_status(s).is_ok());
        }
        assert!(validate_loop_run_status("queued").is_err());
    }

    #[test]
    fn schedule_time_math() {
        let base = 1_700_000_000_000_000_i64;
        assert_eq!(
            next_schedule_time_micros(base, 60).unwrap(),
            base + 60_000_000
        );
        assert!(next_schedule_time_micros(base, 0).is_err());
        assert!(next_schedule_time_micros(base, u64::MAX).is_err());
        assert!(next_schedule_time_micros(i64::MAX - 10, 1).is_err());
    }

    #[test]
    fn timestamp_to_ms_truncates_sub_millis() {
        let ts = Timestamp::from_micros_since_unix_epoch(1_700_000_000_123_999);
        assert_eq!(timestamp_to_ms(ts), 1_700_000_000_123);
    }

    #[test]
    fn non_empty_validation() {
        assert!(validate_non_empty("key", "abc").is_ok());
        assert!(validate_non_empty("key", "").is_err());
        assert!(validate_non_empty("key", "   \t ").is_err());
    }
}
