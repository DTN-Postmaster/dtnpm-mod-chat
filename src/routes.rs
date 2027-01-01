//! REST handlers for Chat conversations and message dispatching.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use hardy_bpv7::builder::Builder;
use hardy_bpv7::creation_timestamp::CreationTimestamp;
use hardy_bpv7::eid::Eid;
use serde::Deserialize;
use serde_json::json;
use tracing::{error, info};

use crate::chat_manager::{ChatMessage, ConversationSummary, normalize_chat_target};
use dtnpm_web_core::ModuleContext as AppState;

/// Maximum accepted outbound chat message content size in bytes (64 KiB).
pub const MAX_CHAT_CONTENT_BYTES: usize = 64 * 1024;

/// Request payload for sending a chat message.
#[derive(Debug, Deserialize)]
pub struct SendChatMessageRequest {
    pub peer: Option<String>,
    pub content: String,
    pub lifetime: Option<u64>,
    #[serde(default)]
    pub hop_limit: Option<u8>,
    #[serde(default)]
    pub aprs_path: Option<String>,
    #[serde(default)]
    pub spray_quota: Option<u32>,
    #[serde(default)]
    pub status_reports: Option<bool>,
}

/// Optional BPv7 routing and status-report options for outbound chat messages.
#[derive(Debug, Default)]
struct ChatRoutingOptions {
    hop_limit: Option<u8>,
    aprs_path: Option<String>,
    spray_quota: Option<u32>,
    status_reports: bool,
}

/// Request payload for creating a persistent conversation.
#[derive(Debug, Deserialize)]
pub struct CreateConversationRequest {
    pub peer: String,
}

/// Query parameters for peer-filtered operations.
#[derive(Debug, Deserialize)]
pub struct PeerQuery {
    pub peer: String,
}

/// Request payload for marking a conversation read.
#[derive(Debug, Deserialize)]
pub struct MarkReadRequest {
    pub peer: String,
}

/// Helper to convert internal errors into sanitized Axum 500 responses.
fn internal_error<E: std::fmt::Display>(err: E) -> (StatusCode, Json<serde_json::Value>) {
    error!(error = %err, "Chat API internal error");
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({ "error": "Internal server error" })),
    )
}

/// GET /api/chat/v1/conversations - Returns list of all conversation threads.
pub async fn list_conversations(
    State(state): State<AppState>,
) -> Result<Json<Vec<ConversationSummary>>, (StatusCode, Json<serde_json::Value>)> {
    let convs = state
        .internal_storage
        .list_conversations()
        .map_err(internal_error)?;
    Ok(Json(convs))
}

/// POST /api/chat/v1/conversations - Explicitly creates and persists a new conversation thread.
pub async fn create_conversation(
    State(state): State<AppState>,
    Json(payload): Json<CreateConversationRequest>,
) -> impl IntoResponse {
    let peer = payload.peer.trim();
    if peer.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Peer cannot be empty" })),
        )
            .into_response();
    }
    match state.internal_storage.create_conversation(peer) {
        Ok(conv) => (StatusCode::CREATED, Json(conv)).into_response(),
        Err(e) => internal_error(e).into_response(),
    }
}

/// GET /api/chat/v1/conversations/{peer} - Returns all messages for a given peer conversation.
pub async fn get_conversation_messages(
    State(state): State<AppState>,
    Path(peer): Path<String>,
) -> Result<Json<Vec<ChatMessage>>, (StatusCode, Json<serde_json::Value>)> {
    let messages = state
        .internal_storage
        .get_conversation_messages(&peer)
        .map_err(internal_error)?;
    Ok(Json(messages))
}

/// GET /api/chat/v1/messages?peer=... - Query-based message retrieval.
pub async fn get_conversation_messages_query(
    State(state): State<AppState>,
    Query(query): Query<PeerQuery>,
) -> Result<Json<Vec<ChatMessage>>, (StatusCode, Json<serde_json::Value>)> {
    let messages = state
        .internal_storage
        .get_conversation_messages(&query.peer)
        .map_err(internal_error)?;
    Ok(Json(messages))
}

/// Core dispatch logic for sending a chat message.
async fn do_send_chat_message(
    state: AppState,
    peer: &str,
    content: &str,
    lifetime_override: Option<u64>,
    routing: ChatRoutingOptions,
) -> Response {
    let content = content.trim();
    if content.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Message content cannot be empty" })),
        )
            .into_response();
    }
    if content.len() > MAX_CHAT_CONTENT_BYTES {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": format!(
                    "Message content exceeds maximum size of {} bytes",
                    MAX_CHAT_CONTENT_BYTES
                )
            })),
        )
            .into_response();
    }
    if peer.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Peer cannot be empty" })),
        )
            .into_response();
    }

    let target = normalize_chat_target(peer);
    let sender_str = normalize_chat_target(&state.config.node_id);

    let recipient_eid: Eid = match target.parse() {
        Ok(e) => e,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": format!("Invalid recipient EID '{target}': {err}") })),
            )
                .into_response();
        }
    };

    let sender_eid: Eid = match sender_str.parse() {
        Ok(e) => e,
        Err(err) => {
            return internal_error(format!("Invalid sender EID '{sender_str}': {err}"))
                .into_response();
        }
    };

    // Chat message lifetime: default to 3600 seconds (1 hour), capped at 1 year (365 days)
    let lifetime_secs = lifetime_override.unwrap_or(3600).min(365 * 86_400);
    let lifetime = std::time::Duration::from_secs(lifetime_secs);

    let mut builder = Builder::new(sender_eid.clone(), recipient_eid.clone())
        .with_payload(content.as_bytes().into())
        .with_lifetime(lifetime);
    if routing.status_reports {
        builder = builder.with_flags(dtnpm_core::mesh_blocks::status_report_flags());
    }
    let builder = match dtnpm_core::mesh_blocks::apply_routing_extensions(
        builder,
        routing.hop_limit,
        routing.aprs_path.as_deref(),
        routing.spray_quota,
    ) {
        Ok(b) => b,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": e.to_string() })),
            )
                .into_response();
        }
    };
    let (bundle, binbundle) = match builder.build(CreationTimestamp::now()) {
        Ok(res) => res,
        Err(e) => {
            return internal_error(format!("Failed to build chat bundle: {e}")).into_response();
        }
    };

    let dest_str = recipient_eid.to_string();
    let (binbundle_vec, auth_status) = if let Some(key) =
        state.keystore.find_outbound_key(&dest_str)
    {
        tracing::info!(
            "Signing chat message with BPSec BIB key pattern '{}'",
            key.pattern
        );
        match dtnpm_core::security::sign_bundle_with_key(&bundle, &binbundle, &key, None) {
            Ok(bytes) => (bytes, "valid".to_string()),
            Err(e) => {
                return internal_error(format!("Failed to sign chat bundle with BPSec key: {e}"))
                    .into_response();
            }
        }
    } else {
        (binbundle.into_vec(), "unsigned".to_string())
    };

    let bundle_id = bundle.primary.id.to_key();
    let bundle_bytes = Bytes::from(binbundle_vec);

    let mut message = ChatMessage::outbound_from_bundle(&bundle, content.to_string(), auth_status);
    message.status = "queued".to_string();

    info!(
        "Dispatching chat message to {} (id: {}, bytes: {})",
        recipient_eid,
        bundle_id,
        content.len()
    );

    // Inject into BPA sink
    if let Err(e) = state.injector.inject(bundle_bytes.clone()).await {
        return internal_error(format!("Failed to dispatch chat bundle to BPA: {e}"))
            .into_response();
    }

    // Mark as sent once injected into BPA forwarder
    message.status = "sent".to_string();

    if let Err(e) = state.internal_storage.insert_message(&message) {
        error!("Failed to store outbound chat message: {e}");
    } else if let Err(retain_err) = state.internal_storage.retain_raw_bundle(
        &bundle_id,
        &bundle_bytes,
        message.expiry_timestamp,
    ) {
        tracing::warn!(
            bundle_id = %bundle_id,
            "Failed to retain outbound chat raw bundle: {retain_err}"
        );
    }

    state
        .service_tracker
        .broadcast_chat_message(message.clone());

    (StatusCode::CREATED, Json(message)).into_response()
}

/// POST /api/chat/v1/conversations/{peer} - Sends a new chat message to a peer.
pub async fn send_chat_message(
    State(state): State<AppState>,
    Path(peer): Path<String>,
    Json(payload): Json<SendChatMessageRequest>,
) -> impl IntoResponse {
    let routing = ChatRoutingOptions {
        hop_limit: payload.hop_limit,
        aprs_path: payload.aprs_path,
        spray_quota: payload.spray_quota,
        status_reports: payload.status_reports.unwrap_or(false),
    };
    do_send_chat_message(state, &peer, &payload.content, payload.lifetime, routing).await
}

/// POST /api/chat/v1/messages - Sends a new chat message using JSON body peer & content.
pub async fn send_chat_message_body(
    State(state): State<AppState>,
    Json(payload): Json<SendChatMessageRequest>,
) -> impl IntoResponse {
    let peer = payload.peer.as_deref().unwrap_or("");
    let routing = ChatRoutingOptions {
        hop_limit: payload.hop_limit,
        aprs_path: payload.aprs_path,
        spray_quota: payload.spray_quota,
        status_reports: payload.status_reports.unwrap_or(false),
    };
    do_send_chat_message(state, peer, &payload.content, payload.lifetime, routing).await
}

/// POST /api/chat/v1/conversations/{peer}/read - Marks inbound messages in a conversation as read.
pub async fn mark_conversation_read(
    State(state): State<AppState>,
    Path(peer): Path<String>,
) -> impl IntoResponse {
    match state.internal_storage.mark_conversation_read(&peer) {
        Ok(count) => (
            StatusCode::OK,
            Json(json!({ "status": "ok", "marked": count })),
        )
            .into_response(),
        Err(e) => internal_error(e).into_response(),
    }
}

/// POST /api/chat/v1/read - Marks inbound messages in a conversation as read via JSON body.
pub async fn mark_conversation_read_body(
    State(state): State<AppState>,
    Json(payload): Json<MarkReadRequest>,
) -> impl IntoResponse {
    match state.internal_storage.mark_conversation_read(&payload.peer) {
        Ok(count) => (
            StatusCode::OK,
            Json(json!({ "status": "ok", "marked": count })),
        )
            .into_response(),
        Err(e) => internal_error(e).into_response(),
    }
}

/// POST /api/chat/v1/messages/{id}/sticky - Toggles sticky retention for a chat message.
pub async fn toggle_chat_sticky(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    match state.internal_storage.toggle_chat_sticky(&id) {
        Ok(is_sticky) => (
            StatusCode::OK,
            Json(json!({ "id": id, "is_sticky": is_sticky })),
        )
            .into_response(),
        Err(e) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use dtnpm_web_core::TestServerBuilder;
    use serde_json::json;
    use std::sync::Arc;

    #[tokio::test]
    async fn test_send_chat_with_routing_options_and_validation() {
        let srv = TestServerBuilder::new()
            .node_id("dtn://stata/")
            .callsign("STATA")
            .with_module(Arc::new(crate::ChatModule::new()))
            .build()
            .await
            .expect("TestServerBuilder should build with ChatModule");

        // 1. Valid routing options (hop_limit, aprs_path, spray_quota, status_reports)
        let resp = srv
            .post_json(
                "/api/chat/v1/messages",
                json!({
                    "peer": "dtn://statb/chat",
                    "content": "routed chat",
                    "lifetime": 1800,
                    "hop_limit": 5,
                    "aprs_path": "WIDE1-1,WIDE2-1",
                    "spray_quota": 4,
                    "status_reports": true
                }),
            )
            .await;
        assert_eq!(resp.status(), axum::http::StatusCode::CREATED);

        let sent = srv.mock_bpa.sent_bundles();
        assert_eq!(sent.len(), 1);
        let parsed = hardy_bpv7::parse::parse(sent[0].raw.clone()).unwrap();
        let ext = dtnpm_core::mesh_blocks::extract_routing_extensions(&parsed.bundle, &parsed.data);
        assert_eq!(ext.hop_count.as_ref().map(|h| h.limit), Some(5));
        assert_eq!(ext.aprs_path_formatted.as_deref(), Some("WIDE1-1,WIDE2-1"));
        assert_eq!(ext.spray_permit, Some(4));
        assert!(parsed.bundle.primary.flags.delivery_report_requested);

        // 2. Invalid hop_limit (0) -> 400 Bad Request
        let bad_resp = srv
            .post_json(
                "/api/chat/v1/messages",
                json!({
                    "peer": "dtn://statb/chat",
                    "content": "bad hop limit",
                    "hop_limit": 0
                }),
            )
            .await;
        assert_eq!(bad_resp.status(), axum::http::StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn test_send_chat_rejects_oversized_content() {
        let srv = TestServerBuilder::new()
            .node_id("dtn://stata/")
            .callsign("STATA")
            .with_module(Arc::new(crate::ChatModule::new()))
            .build()
            .await
            .expect("TestServerBuilder should build with ChatModule");

        let oversized = "a".repeat(super::MAX_CHAT_CONTENT_BYTES + 1);
        let resp = srv
            .post_json(
                "/api/chat/v1/messages",
                json!({
                    "peer": "dtn://statb/chat",
                    "content": oversized
                }),
            )
            .await;
        assert_eq!(resp.status(), axum::http::StatusCode::BAD_REQUEST);
        assert!(srv.mock_bpa.sent_bundles().is_empty());

        // Exact limit succeeds
        let at_limit = "a".repeat(super::MAX_CHAT_CONTENT_BYTES);
        let ok_resp = srv
            .post_json(
                "/api/chat/v1/messages",
                json!({
                    "peer": "dtn://statb/chat",
                    "content": at_limit
                }),
            )
            .await;
        assert_eq!(ok_resp.status(), axum::http::StatusCode::CREATED);
        assert_eq!(srv.mock_bpa.sent_bundles().len(), 1);
    }

    #[tokio::test]
    async fn test_internal_error_does_not_leak_details() {
        // 1. Direct helper test with sentinel "sqlite_secret_table"
        let (status, axum::Json(body)) =
            super::internal_error("query failed on sqlite_secret_table");
        assert_eq!(status, axum::http::StatusCode::INTERNAL_SERVER_ERROR);
        let serialized = body.to_string();
        assert!(
            !serialized.contains("sqlite_secret_table"),
            "HTTP 500 body leaked internal error details: {serialized}"
        );
        assert_eq!(body, json!({ "error": "Internal server error" }));

        // 2. End-to-end HTTP 500 when SQLite schema is broken
        let srv = TestServerBuilder::new()
            .node_id("dtn://stata/")
            .callsign("STATA")
            .with_module(Arc::new(crate::ChatModule::new()))
            .build()
            .await
            .expect("TestServerBuilder should build with ChatModule");

        {
            let conn_arc = srv.ctx.internal_storage.connection();
            let conn = conn_arc.lock().unwrap();
            conn.execute_batch("DROP TABLE chat_conversations; DROP TABLE chat_messages;")
                .unwrap();
        }

        let resp = srv.get("/api/chat/v1/conversations").await;
        assert_eq!(resp.status(), axum::http::StatusCode::INTERNAL_SERVER_ERROR);
        let resp_bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let resp_text = String::from_utf8_lossy(&resp_bytes);
        assert!(
            !resp_text.contains("chat_conversations")
                && !resp_text.contains("chat_messages")
                && !resp_text.contains("no such table"),
            "HTTP 500 leaked SQLite table details: {resp_text}"
        );
        let parsed: serde_json::Value = serde_json::from_slice(&resp_bytes).unwrap();
        assert_eq!(parsed, json!({ "error": "Internal server error" }));
    }
}
