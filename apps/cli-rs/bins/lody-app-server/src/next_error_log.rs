//! Request-scoped logging helper for canonical `desktop-next` port error mapping.

use lody_app_protocol::next::Error;
use lody_app_protocol::next_error_map::{DomainConflictPolicy, OpAccess, map_port_error};
use lody_ports::PortError;

tokio::task_local! {
    static NEXT_LOG_CTX: (String, String);
}

pub(crate) async fn scope_next_request_log_context<F: std::future::Future>(
    method: &str,
    req_id: &str,
    fut: F,
) -> F::Output {
    NEXT_LOG_CTX
        .scope((method.to_owned(), req_id.to_owned()), fut)
        .await
}

pub(crate) fn port_op(
    op: &'static str,
    access: OpAccess,
    policy: DomainConflictPolicy,
    e: PortError,
) -> Error {
    let m = map_port_error(&e, access, policy);
    let (method, req_id) = NEXT_LOG_CTX.try_with(Clone::clone).unwrap_or_default();
    if m.deferred {
        lody_telemetry::tracing::debug!(
            op,
            %method,
            %req_id,
            ?access,
            port_code = m.port_code,
            disposition = ?m.disposition,
            retry_after_ms = m.retry_after_ms,
            next_code = m.error.wire_code(),
            cause_chain = %m.cause_chain,
            "Next port operation deferred"
        );
    } else {
        lody_telemetry::tracing::warn!(
            op,
            %method,
            %req_id,
            ?access,
            port_code = m.port_code,
            disposition = ?m.disposition,
            retry_after_ms = m.retry_after_ms,
            next_code = m.error.wire_code(),
            cause_chain = %m.cause_chain,
            "Next port operation failed"
        );
    }
    m.error
}
