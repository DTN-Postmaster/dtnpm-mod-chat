//! Built-in permanent Chat service handling incoming `dtn://<station>/chat` bundles.

use std::sync::Arc;

use bytes::Bytes;
use hardy_async::async_trait;
use hardy_bpa::services::{Result as ServiceResult, Service, ServiceSink, StatusNotify};
use hardy_bpa::stream::{Receiver, Segment, buffer_stream};
use hardy_bpv7::bundle::Id;
use hardy_bpv7::eid::Eid;
use hardy_bpv7::parse::parse;
use hardy_bpv7::status_report::ReasonCode;
use time::OffsetDateTime;
use tokio::sync::OnceCell;
use tracing::{debug, info, warn};

use crate::chat_manager::{ChatManager, ChatMessage, normalize_chat_target};
use dtnpm_core::internal_storage::status_notify_to_parts;
use dtnpm_core::security::{AuthStatus, DirectionalKeyStore, VerifyPolicy, verify_parsed_bundle};
use dtnpm_core::service_tracker::ServiceTracker;

/// Default maximum accepted inbound chat bundle size in bytes (256 KiB).
pub const MAX_CHAT_BUNDLE_BYTES: u64 = 256 * 1024;

/// Permanent DTN BPv7 service for text messaging and chat conversations.
#[derive(Clone)]
pub struct ChatService {
    chat_manager: ChatManager,
    service_tracker: ServiceTracker,
    keystore: Arc<DirectionalKeyStore>,
    sink: Arc<OnceCell<Box<dyn ServiceSink>>>,
    max_bundle_bytes: u64,
}

impl ChatService {
    /// Creates a new Chat service bound to a chat storage manager, service tracker and keystore.
    pub fn new(
        chat_manager: ChatManager,
        service_tracker: ServiceTracker,
        keystore: Arc<DirectionalKeyStore>,
    ) -> Self {
        Self {
            chat_manager,
            service_tracker,
            keystore,
            sink: Arc::new(OnceCell::new()),
            max_bundle_bytes: MAX_CHAT_BUNDLE_BYTES,
        }
    }

    /// Configures the maximum accepted inbound bundle size in bytes before buffering.
    #[must_use]
    pub fn with_max_bundle_bytes(mut self, max_bundle_bytes: u64) -> Self {
        self.max_bundle_bytes = max_bundle_bytes;
        self
    }

    /// Returns the configured maximum accepted inbound bundle size in bytes.
    #[must_use]
    pub fn max_bundle_bytes(&self) -> u64 {
        self.max_bundle_bytes
    }

    async fn handle_delivered_bundle(&self, data: Bytes) -> ServiceResult<()> {
        if (data.len() as u64) > self.max_bundle_bytes {
            warn!(
                total_len = data.len(),
                max_bundle_bytes = self.max_bundle_bytes,
                "ChatService: dropping delivered bundle exceeding chat size limit"
            );
            return Ok(());
        }
        let Ok(parsed) = parse(data) else {
            debug!("ChatService: failed to parse delivered bundle");
            return Ok(());
        };

        let auth_status = verify_parsed_bundle(&parsed, &self.keystore);
        let policy = self.keystore.get_policy();
        if policy == VerifyPolicy::Strict && auth_status != AuthStatus::Valid {
            warn!(
                auth_status = ?auth_status,
                "ChatService: dropping delivered bundle due to strict policy without valid BPSec signature"
            );
            return Ok(());
        } else if policy == VerifyPolicy::Warn && auth_status != AuthStatus::Valid {
            warn!(
                auth_status = ?auth_status,
                "ChatService: accepting delivered bundle under warn policy without valid BPSec signature"
            );
        }

        let bundle = &parsed.bundle;
        let source_eid = &bundle.primary.id.source;
        let dest_eid = &bundle.primary.destination;

        // Skip null source or administrative records
        if source_eid.is_null() || bundle.primary.flags.is_admin_record {
            debug!("ChatService: ignoring null source or admin bundle");
            return Ok(());
        }

        // Extract payload block (#1)
        let Some(payload_slice) = bundle
            .blocks
            .get(&1)
            .and_then(|block| block.payload(&parsed.data))
        else {
            debug!("ChatService: delivered bundle has no payload block");
            return Ok(());
        };

        let content = String::from_utf8_lossy(payload_slice).to_string();
        let bundle_id = bundle.primary.id.to_key();
        let conversation_peer = normalize_chat_target(&source_eid.to_string());

        let dt = bundle
            .primary
            .id
            .timestamp
            .as_datetime()
            .unwrap_or_else(OffsetDateTime::now_utc);

        let created_at = dt
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_else(|_| dt.to_string());

        let creation_time_ms = (dt.unix_timestamp_nanos() / 1_000_000) as i64;
        let lifetime_secs = bundle.primary.lifetime.as_secs().min(365 * 86_400);
        let expiry_timestamp =
            creation_time_ms.saturating_add((lifetime_secs as i64).saturating_mul(1000));

        let msg = ChatMessage {
            id: bundle_id.clone(),
            conversation_peer,
            sender_eid: source_eid.to_string(),
            recipient_eid: dest_eid.to_string(),
            content,
            direction: "inbound".to_string(),
            status: "received".to_string(),
            is_read: false,
            is_sticky: false,
            timestamp: creation_time_ms,
            expiry_timestamp,
            created_at,
            auth_status: auth_status.as_str().to_string(),
            delivery_status: None,
            delivery_reason: None,
            delivery_updated_at: None,
        };

        if let Err(e) = self.chat_manager.insert_message(&msg) {
            warn!("Failed to store inbound chat message {}: {}", bundle_id, e);
        } else {
            if let Err(retain_err) =
                self.chat_manager
                    .retain_raw_bundle(&bundle_id, &parsed.data, expiry_timestamp)
            {
                warn!(
                    bundle_id = %bundle_id,
                    "ChatService: failed to retain raw bundle: {retain_err}"
                );
            }
            info!(
                "Stored new inbound chat message from {} (id: {})",
                source_eid, bundle_id
            );
            self.service_tracker.broadcast_chat_message(msg);
        }

        Ok(())
    }
}

#[async_trait]
impl Service for ChatService {
    async fn on_register(&self, _source: &Eid, sink: Box<dyn ServiceSink>) {
        let _ = self.sink.set(sink);
        debug!("ChatService registered with BPA");
    }

    async fn on_unregister(&self) {
        debug!("ChatService unregistered from BPA");
    }

    async fn on_status_notify(
        &self,
        bundle_id: &Id,
        from: &Eid,
        kind: StatusNotify,
        reason: ReasonCode,
        timestamp: Option<OffsetDateTime>,
    ) {
        let (status_str, reason_u64, ts_ms) = status_notify_to_parts(kind, reason, timestamp);
        let key = bundle_id.to_key();

        match self
            .chat_manager
            .update_chat_delivery_status(&key, status_str, reason_u64, ts_ms)
        {
            Ok(true) => {
                debug!(
                    bundle_id = %key,
                    from = %from,
                    delivery_status = status_str,
                    reason = reason_u64,
                    "Updated chat bundle delivery receipt"
                );
                if let Ok(Some(updated)) = self.chat_manager.get_chat_message(&key) {
                    self.service_tracker.broadcast_chat_message(updated);
                }
            }
            Ok(false) => debug!(
                bundle_id = %key,
                delivery_status = status_str,
                "Ignored chat status notification (unknown bundle or non-progressive status)"
            ),
            Err(err) => warn!(
                bundle_id = %key,
                delivery_status = status_str,
                "Failed to persist chat delivery receipt: {err}"
            ),
        }
    }

    async fn on_deliver(
        &self,
        bundle_id: &Id,
        _expiry: OffsetDateTime,
        total_len: u64,
        stream: &mut dyn Receiver<Segment>,
    ) -> ServiceResult<()> {
        debug!("ChatService on_deliver called for bundle_id={bundle_id:?}, len={total_len}");
        if total_len > self.max_bundle_bytes {
            warn!(
                bundle_id = ?bundle_id,
                total_len,
                max_bundle_bytes = self.max_bundle_bytes,
                "ChatService: dropping incoming bundle before buffering because total_len exceeds chat limit"
            );
            return Ok(());
        }
        let data = buffer_stream(stream, total_len).await?;
        self.handle_delivered_bundle(data).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dtnpm_core::MockBpa;
    use dtnpm_core::internal_storage::InternalStorage;
    use dtnpm_core::security::{Direction, KeyEntry, sign_bundle_with_key};
    use hardy_bpv7::builder::Builder;
    use hardy_bpv7::creation_timestamp::CreationTimestamp;
    use std::time::Duration;

    fn make_chat_service(keystore: Arc<DirectionalKeyStore>) -> (ChatService, InternalStorage) {
        let storage = InternalStorage::new_in_memory().unwrap();
        let bpa = Arc::new(MockBpa::new("dtn://stata/"));
        let tracker = ServiceTracker::new(bpa);
        (
            ChatService::new(storage.clone(), tracker, keystore),
            storage,
        )
    }

    fn build_chat_bundle(src: &str, dst: &str, text: &str, lifetime_secs: u64) -> Vec<u8> {
        let src_eid: Eid = src.parse().unwrap();
        let dst_eid: Eid = dst.parse().unwrap();
        let (_bundle, raw) = Builder::new(src_eid, dst_eid)
            .with_lifetime(Duration::from_secs(lifetime_secs))
            .with_payload(text.as_bytes().to_vec().into())
            .build(CreationTimestamp::now())
            .unwrap();
        raw.into_vec()
    }

    #[tokio::test]
    async fn strict_policy_rejects_unsigned_missing_key_and_invalid_accepts_valid() {
        let keystore = Arc::new(DirectionalKeyStore::empty());
        keystore.set_policy(VerifyPolicy::Strict).unwrap();
        let valid_secret = b"chat_inbound_secret_key_32_bytes".to_vec();
        keystore
            .add_key(
                Direction::Inbound,
                "dtn://f4jxq/*".to_string(),
                valid_secret.clone(),
                None,
            )
            .unwrap();

        let (service, storage) = make_chat_service(keystore);

        // 1. Unsigned bundle must be dropped
        let unsigned = build_chat_bundle("dtn://f4jxq/chat", "dtn://stata/chat", "unsigned", 3600);
        service
            .handle_delivered_bundle(Bytes::from(unsigned.clone()))
            .await
            .unwrap();
        assert!(storage.list_conversations().unwrap().is_empty());

        // 2. Signed by peer without a matching inbound key (MissingKey) must be dropped
        let unknown_raw = build_chat_bundle(
            "dtn://unknown/chat",
            "dtn://stata/chat",
            "missing key",
            3600,
        );
        let unknown_parsed = parse(Bytes::from(unknown_raw.clone())).unwrap();
        let unknown_key = KeyEntry {
            id: "u1".into(),
            direction: Direction::Outbound,
            pattern: "dtn://stata/*".into(),
            label: None,
            secret: b"another_secret_key_32_bytes_long".to_vec(),
            created_at: "now".into(),
        };
        let missing_key_signed =
            sign_bundle_with_key(&unknown_parsed.bundle, &unknown_raw, &unknown_key, None).unwrap();
        service
            .handle_delivered_bundle(Bytes::from(missing_key_signed))
            .await
            .unwrap();
        assert!(storage.list_conversations().unwrap().is_empty());

        // 3. Signed with wrong secret for matching peer (Invalid) must be dropped
        let parsed = parse(Bytes::from(unsigned.clone())).unwrap();
        let wrong_key = KeyEntry {
            id: "bad".into(),
            direction: Direction::Outbound,
            pattern: "dtn://stata/*".into(),
            label: None,
            secret: b"wrong_secret_key_32_bytes_123456".to_vec(),
            created_at: "now".into(),
        };
        let invalid_signed =
            sign_bundle_with_key(&parsed.bundle, &unsigned, &wrong_key, None).unwrap();
        service
            .handle_delivered_bundle(Bytes::from(invalid_signed))
            .await
            .unwrap();
        assert!(storage.list_conversations().unwrap().is_empty());

        // 4. Valid signature (AuthStatus::Valid) must be accepted
        let good_key = KeyEntry {
            id: "good".into(),
            direction: Direction::Outbound,
            pattern: "dtn://stata/*".into(),
            label: None,
            secret: valid_secret,
            created_at: "now".into(),
        };
        let valid_signed =
            sign_bundle_with_key(&parsed.bundle, &unsigned, &good_key, None).unwrap();
        service
            .handle_delivered_bundle(Bytes::from(valid_signed))
            .await
            .unwrap();
        let convs = storage.list_conversations().unwrap();
        assert_eq!(convs.len(), 1);
        assert_eq!(convs[0].total_messages, 1);
    }

    #[derive(Clone, Debug)]
    struct CapturedWarn {
        auth_status: Option<String>,
        message: Option<String>,
    }

    struct WarnFieldVisitor {
        auth_status: Option<String>,
        message: Option<String>,
    }

    impl tracing::field::Visit for WarnFieldVisitor {
        fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
            match field.name() {
                "auth_status" => self.auth_status = Some(value.to_string()),
                "message" => self.message = Some(value.to_string()),
                _ => {}
            }
        }

        fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
            match field.name() {
                "auth_status" => self.auth_status = Some(format!("{value:?}")),
                "message" => self.message = Some(format!("{value:?}")),
                _ => {}
            }
        }
    }

    struct WarnCaptureSubscriber {
        warns: Arc<std::sync::Mutex<Vec<CapturedWarn>>>,
    }

    impl WarnCaptureSubscriber {
        fn new() -> (Self, Arc<std::sync::Mutex<Vec<CapturedWarn>>>) {
            let warns = Arc::new(std::sync::Mutex::new(Vec::new()));
            (
                Self {
                    warns: Arc::clone(&warns),
                },
                warns,
            )
        }
    }

    impl tracing::Subscriber for WarnCaptureSubscriber {
        fn enabled(&self, _metadata: &tracing::Metadata<'_>) -> bool {
            true
        }

        fn new_span(&self, _span: &tracing::span::Attributes<'_>) -> tracing::span::Id {
            tracing::span::Id::from_u64(1)
        }

        fn record(&self, _span: &tracing::span::Id, _values: &tracing::span::Record<'_>) {}

        fn record_follows_from(&self, _span: &tracing::span::Id, _follows: &tracing::span::Id) {}

        fn event(&self, event: &tracing::Event<'_>) {
            if *event.metadata().level() != tracing::Level::WARN {
                return;
            }
            let mut visitor = WarnFieldVisitor {
                auth_status: None,
                message: None,
            };
            event.record(&mut visitor);
            if let Ok(mut guard) = self.warns.lock() {
                guard.push(CapturedWarn {
                    auth_status: visitor.auth_status,
                    message: visitor.message,
                });
            }
        }

        fn enter(&self, _span: &tracing::span::Id) {}

        fn exit(&self, _span: &tracing::span::Id) {}
    }

    fn sign_test_bundle(raw: &[u8], secret: &[u8]) -> Vec<u8> {
        let parsed = parse(Bytes::from(raw.to_vec())).unwrap();
        let key = KeyEntry {
            id: "test-key".into(),
            direction: Direction::Outbound,
            pattern: "dtn://stata/*".into(),
            label: None,
            secret: secret.to_vec(),
            created_at: "now".into(),
        };
        sign_bundle_with_key(&parsed.bundle, raw, &key, None).unwrap()
    }

    async fn deliver_capturing_warns(service: &ChatService, raw: Vec<u8>) -> Vec<CapturedWarn> {
        use tracing::instrument::WithSubscriber;

        let (subscriber, warns) = WarnCaptureSubscriber::new();
        service
            .handle_delivered_bundle(Bytes::from(raw))
            .with_subscriber(subscriber)
            .await
            .unwrap();
        warns.lock().unwrap().clone()
    }

    fn assert_single_warn(warns: &[CapturedWarn], expected_status: &str) {
        assert_eq!(
            warns.len(),
            1,
            "expected 1 warn for {expected_status}: {warns:?}"
        );
        assert_eq!(warns[0].auth_status.as_deref(), Some(expected_status));
        assert!(
            warns[0]
                .message
                .as_deref()
                .is_some_and(|m| m.contains("warn policy")),
            "expected warn message to mention warn policy: {:?}",
            warns[0].message
        );
    }

    #[tokio::test]
    async fn warn_policy_logs_and_accepts_unverified_while_ignore_stays_silent() {
        let valid_secret = b"chat_inbound_secret_key_32_bytes".to_vec();
        let wrong_secret = b"wrong_secret_key_32_bytes_123456".to_vec();

        // 1. VerifyPolicy::Warn emits a warn! for every non-Valid bundle while still accepting it,
        //    and emits no warn! for Valid bundles.
        let warn_keystore = Arc::new(DirectionalKeyStore::empty());
        warn_keystore.set_policy(VerifyPolicy::Warn).unwrap();
        warn_keystore
            .add_key(
                Direction::Inbound,
                "dtn://f4jxq/*".to_string(),
                valid_secret.clone(),
                None,
            )
            .unwrap();
        let (warn_service, warn_storage) = make_chat_service(warn_keystore);

        // Unsigned
        let unsigned = build_chat_bundle("dtn://f4jxq/chat", "dtn://stata/chat", "unsigned", 3600);
        assert_single_warn(
            &deliver_capturing_warns(&warn_service, unsigned).await,
            "Unsigned",
        );

        // MissingKey
        let unknown_raw =
            build_chat_bundle("dtn://unknown/chat", "dtn://stata/chat", "missing", 3600);
        let missing_signed = sign_test_bundle(&unknown_raw, &valid_secret);
        assert_single_warn(
            &deliver_capturing_warns(&warn_service, missing_signed).await,
            "MissingKey",
        );

        // Invalid signature
        let invalid_raw =
            build_chat_bundle("dtn://f4jxq/chat", "dtn://stata/chat", "invalid", 3600);
        let invalid_signed = sign_test_bundle(&invalid_raw, &wrong_secret);
        assert_single_warn(
            &deliver_capturing_warns(&warn_service, invalid_signed).await,
            "Invalid",
        );

        // Valid signature stays silent
        let valid_raw = build_chat_bundle("dtn://f4jxq/chat", "dtn://stata/chat", "valid", 3600);
        let valid_signed = sign_test_bundle(&valid_raw, &valid_secret);
        let warns = deliver_capturing_warns(&warn_service, valid_signed).await;
        assert!(warns.is_empty(), "expected no warn for valid: {warns:?}");

        let f4jxq_msgs = warn_storage
            .get_conversation_messages("dtn://f4jxq/chat")
            .unwrap();
        assert_eq!(f4jxq_msgs.len(), 3);
        let statuses: Vec<&str> = f4jxq_msgs.iter().map(|m| m.auth_status.as_str()).collect();
        assert_eq!(statuses, vec!["unsigned", "invalid", "valid"]);

        let unknown_msgs = warn_storage
            .get_conversation_messages("dtn://unknown/chat")
            .unwrap();
        assert_eq!(unknown_msgs.len(), 1);
        assert_eq!(unknown_msgs[0].auth_status, "missing_key");

        // 2. VerifyPolicy::Ignore accepts unverified bundles silently without emitting warn!.
        let ignore_keystore = Arc::new(DirectionalKeyStore::empty());
        ignore_keystore.set_policy(VerifyPolicy::Ignore).unwrap();
        ignore_keystore
            .add_key(
                Direction::Inbound,
                "dtn://f4jxq/*".to_string(),
                valid_secret,
                None,
            )
            .unwrap();
        let (ignore_service, ignore_storage) = make_chat_service(ignore_keystore);

        let ignore_unsigned =
            build_chat_bundle("dtn://f4jxq/chat", "dtn://stata/chat", "ignored", 3600);
        let warns = deliver_capturing_warns(&ignore_service, ignore_unsigned).await;
        assert!(
            warns.is_empty(),
            "VerifyPolicy::Ignore must stay silent for unsigned: {warns:?}"
        );

        let ignore_invalid_raw = build_chat_bundle(
            "dtn://f4jxq/chat",
            "dtn://stata/chat",
            "ignored-invalid",
            3600,
        );
        let ignore_invalid = sign_test_bundle(&ignore_invalid_raw, &wrong_secret);
        let warns = deliver_capturing_warns(&ignore_service, ignore_invalid).await;
        assert!(
            warns.is_empty(),
            "VerifyPolicy::Ignore must stay silent for invalid signature: {warns:?}"
        );

        let convs = ignore_storage.list_conversations().unwrap();
        assert_eq!(convs.len(), 1);
        assert_eq!(convs[0].total_messages, 2);
    }

    #[tokio::test]
    async fn huge_bundle_lifetime_is_clamped_without_overflow() {
        let keystore = Arc::new(DirectionalKeyStore::empty());
        keystore.set_policy(VerifyPolicy::Warn).unwrap();
        let (service, storage) = make_chat_service(keystore);
        let raw = build_chat_bundle(
            "dtn://f4jxq/chat",
            "dtn://stata/chat",
            "huge lifetime",
            u64::MAX / 1000,
        );
        service
            .handle_delivered_bundle(Bytes::from(raw))
            .await
            .unwrap();
        let msgs = storage
            .get_conversation_messages("dtn://f4jxq/chat")
            .unwrap();
        assert_eq!(msgs.len(), 1);
        let delta_ms = msgs[0].expiry_timestamp - msgs[0].timestamp;
        assert_eq!(delta_ms, 365 * 86_400 * 1000);
    }

    #[tokio::test]
    async fn status_notify_persists_delivery_receipt_without_breaking_status_check() {
        let keystore = Arc::new(DirectionalKeyStore::empty());
        let (service, storage) = make_chat_service(keystore);

        let src: Eid = "dtn://stata/chat".parse().unwrap();
        let dst: Eid = "dtn://statb/chat".parse().unwrap();
        let (bundle, _) = Builder::new(src, dst)
            .with_lifetime(Duration::from_secs(3600))
            .with_payload(b"outbound receipt test".to_vec().into())
            .build(CreationTimestamp::now())
            .unwrap();
        let bundle_key = bundle.primary.id.to_key();

        let outbound = ChatMessage {
            id: bundle_key.clone(),
            conversation_peer: "dtn://statb/chat".to_string(),
            sender_eid: "dtn://stata/chat".to_string(),
            recipient_eid: "dtn://statb/chat".to_string(),
            content: "outbound receipt test".to_string(),
            direction: "outbound".to_string(),
            status: "sent".to_string(),
            is_read: true,
            is_sticky: false,
            timestamp: 1_700_000_000_000,
            expiry_timestamp: 1_700_003_600_000,
            created_at: "2026-11-22T12:00:00Z".to_string(),
            auth_status: "valid".to_string(),
            delivery_status: None,
            delivery_reason: None,
            delivery_updated_at: None,
        };
        storage.insert_message(&outbound).unwrap();

        let mut rx = service.service_tracker.subscribe();
        let report_from: Eid = "dtn://statb/".parse().unwrap();
        let ts = OffsetDateTime::from_unix_timestamp(1_700_000_500).unwrap();
        service
            .on_status_notify(
                &bundle.primary.id,
                &report_from,
                StatusNotify::Delivered,
                ReasonCode::NoAdditionalInformation,
                Some(ts),
            )
            .await;

        let msgs = storage
            .get_conversation_messages("dtn://statb/chat")
            .unwrap();
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].id, bundle_key);
        assert_eq!(msgs[0].status, "sent");
        assert_eq!(msgs[0].delivery_status.as_deref(), Some("delivered"));
        assert_eq!(msgs[0].delivery_reason, Some(0));
        assert_eq!(msgs[0].delivery_updated_at, Some(1_700_000_500_000));

        let ev = rx.try_recv().expect("expected SSE ChatMessage event");
        match ev {
            dtnpm_core::service_tracker::ServiceEvent::ChatMessage { message } => {
                assert_eq!(message["id"], bundle_key);
                assert_eq!(message["delivery_status"], "delivered");
            }
            other => panic!("unexpected service event: {other:?}"),
        }
    }

    struct TrackingRejectStream {
        recv_called: Arc<std::sync::atomic::AtomicBool>,
    }

    #[async_trait]
    impl Receiver<Segment> for TrackingRejectStream {
        async fn recv(&mut self) -> core::result::Result<Segment, hardy_bpa::stream::RecvError> {
            self.recv_called
                .store(true, std::sync::atomic::Ordering::SeqCst);
            Err(hardy_bpa::stream::RecvError)
        }
    }

    #[tokio::test]
    async fn on_deliver_rejects_oversized_bundle_before_buffering_stream() {
        let keystore = Arc::new(DirectionalKeyStore::empty());
        let (service, storage) = make_chat_service(keystore);
        let recv_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut stream = TrackingRejectStream {
            recv_called: recv_called.clone(),
        };
        let raw = build_chat_bundle("dtn://f4jxq/chat", "dtn://stata/chat", "hi", 3600);
        let parsed = parse(Bytes::from(raw)).unwrap();

        let res = service
            .on_deliver(
                &parsed.bundle.primary.id,
                OffsetDateTime::now_utc(),
                MAX_CHAT_BUNDLE_BYTES + 1,
                &mut stream,
            )
            .await;

        assert!(res.is_ok(), "oversized bundle should be dropped cleanly");
        assert!(
            !recv_called.load(std::sync::atomic::Ordering::SeqCst),
            "buffer_stream must not pull segments when total_len exceeds chat limit"
        );
        assert!(storage.list_conversations().unwrap().is_empty());

        // Custom tighter limit configured on ChatService is also enforced pre-buffering
        let custom_service = service.with_max_bundle_bytes(1024);
        assert_eq!(custom_service.max_bundle_bytes(), 1024);
        let res_custom = custom_service
            .on_deliver(
                &parsed.bundle.primary.id,
                OffsetDateTime::now_utc(),
                1025,
                &mut stream,
            )
            .await;
        assert!(res_custom.is_ok());
        assert!(
            !recv_called.load(std::sync::atomic::Ordering::SeqCst),
            "buffer_stream must not pull segments when total_len exceeds custom chat limit"
        );
    }
}
