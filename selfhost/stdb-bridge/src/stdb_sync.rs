use crate::AppState;
use crate::auth::verify_desktop_auth;
use crate::stdb_client::{ProjectRecord, ThreadRowRecord, now_ms};
use axum::Json;
use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};
use http::{HeaderMap, StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

fn unauthorized() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(json!({ "error": "Unauthorized.", "code": "desktop_signed_out" })),
    )
        .into_response()
}

fn bad_request(msg: impl Into<String>) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "error": msg.into() })),
    )
        .into_response()
}

fn internal_error(msg: impl Into<String>) -> Response {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({ "error": msg.into() })),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProjectPayload {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub repo_url: Option<String>,
    #[serde(default)]
    pub default_branch: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncThreadPayload {
    pub id: String,
    pub project_id: String,
    #[serde(default)]
    pub title: Option<String>,
    pub status: String,
    #[serde(default)]
    pub parent_thread_id: Option<String>,
    #[serde(default)]
    pub sandbox_thread_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncEventItem {
    pub thread_id: String,
    pub sequence: u64,
    pub kind: String,
    #[serde(default)]
    pub payload_json: Option<String>,
    #[serde(default)]
    pub payload: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum SyncEventPayload {
    Batch { events: Vec<SyncEventItem> },
    Single(SyncEventItem),
}

pub async fn handle_sync_project(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<SyncProjectPayload>,
) -> Response {
    if !verify_desktop_auth(&headers, &state.config) {
        return unauthorized();
    }
    if body.id.trim().is_empty() || body.name.trim().is_empty() {
        return bad_request("id and name are required.");
    }
    let now = now_ms();
    let rec = ProjectRecord {
        id: body.id.trim().to_owned(),
        name: body.name.trim().to_owned(),
        repo_url: body.repo_url.filter(|s| !s.trim().is_empty()),
        default_branch: body.default_branch.filter(|s| !s.trim().is_empty()),
        created_at_ms: now,
        updated_at_ms: now,
    };
    match state.store.upsert_project(rec).await {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))).into_response(),
        Err(err) => internal_error(err.to_string()),
    }
}

pub async fn handle_sync_thread(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<SyncThreadPayload>,
) -> Response {
    if !verify_desktop_auth(&headers, &state.config) {
        return unauthorized();
    }
    if body.id.trim().is_empty()
        || body.project_id.trim().is_empty()
        || body.status.trim().is_empty()
    {
        return bad_request("id, projectId, and status are required.");
    }
    let now = now_ms();
    let rec = ThreadRowRecord {
        id: body.id.trim().to_owned(),
        project_id: body.project_id.trim().to_owned(),
        title: body.title.filter(|s| !s.trim().is_empty()),
        status: body.status.trim().to_owned(),
        parent_thread_id: body.parent_thread_id.filter(|s| !s.trim().is_empty()),
        sandbox_thread_id: body.sandbox_thread_id.filter(|s| !s.trim().is_empty()),
        created_at_ms: now,
        updated_at_ms: now,
    };
    match state.store.upsert_thread_row(rec).await {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))).into_response(),
        Err(err) => internal_error(err.to_string()),
    }
}

pub async fn handle_sync_event(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<SyncEventPayload>,
) -> Response {
    if !verify_desktop_auth(&headers, &state.config) {
        return unauthorized();
    }
    let items = match body {
        SyncEventPayload::Batch { events } => events,
        SyncEventPayload::Single(item) => vec![item],
    };
    let mut synced = 0usize;
    for item in items {
        if item.thread_id.trim().is_empty() || item.kind.trim().is_empty() {
            return bad_request("threadId and kind are required on every event.");
        }
        let payload_json = match item.payload_json {
            Some(raw) => raw,
            None => item
                .payload
                .map(|v| v.to_string())
                .unwrap_or_else(|| "{}".to_owned()),
        };
        if let Err(err) = state
            .store
            .append_thread_event(
                item.thread_id.trim(),
                item.sequence,
                item.kind.trim(),
                &payload_json,
            )
            .await
        {
            return internal_error(err.to_string());
        }
        synced += 1;
    }
    (StatusCode::OK, Json(json!({ "ok": true, "synced": synced }))).into_response()
}

pub async fn handle_snapshot(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if !verify_desktop_auth(&headers, &state.config) {
        return unauthorized();
    }
    let projects = match state.store.list_projects().await {
        Ok(v) => v,
        Err(err) => return internal_error(err.to_string()),
    };
    let threads = match state.store.list_threads().await {
        Ok(v) => v,
        Err(err) => return internal_error(err.to_string()),
    };
    let sandboxes = match state.store.list_sandboxes().await {
        Ok(v) => v,
        Err(err) => return internal_error(err.to_string()),
    };
    let loops = match state.store.list_loops().await {
        Ok(v) => v,
        Err(err) => return internal_error(err.to_string()),
    };
    let pending_loop_runs = match state.store.list_pending_loop_runs().await {
        Ok(v) => v,
        Err(err) => return internal_error(err.to_string()),
    };

    let safe_sandboxes: Vec<Value> = sandboxes
        .iter()
        .map(|s| {
            json!({
                "threadId": s.thread_id,
                "sandboxName": s.sandbox_name,
                "corePort": s.core_port,
                "sessionId": s.session_id,
                "parentThreadId": s.parent_thread_id,
                "desiredState": s.desired_state,
                "actualState": s.actual_state,
                "gpuAttached": s.gpu_attached,
                "updatedAtMs": s.updated_at_ms
            })
        })
        .collect();

    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "counts": {
                "projects": projects.len(),
                "threads": threads.len(),
                "sandboxes": sandboxes.len(),
                "loops": loops.len(),
                "pendingLoopRuns": pending_loop_runs.len()
            },
            "projects": projects,
            "threads": threads,
            "sandboxes": safe_sandboxes,
            "loops": loops
        })),
    )
        .into_response()
}

pub async fn handle_thread_events(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(thread_id): Path<String>,
) -> Response {
    if !verify_desktop_auth(&headers, &state.config) {
        return unauthorized();
    }
    match state.store.list_thread_events(&thread_id).await {
        Ok(events) => (StatusCode::OK, Json(json!({ "ok": true, "events": events }))).into_response(),
        Err(err) => internal_error(err.to_string()),
    }
}
