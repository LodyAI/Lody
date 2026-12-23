use super::*;
use crate::code_collab_rpc::remote_sensitive_path::is_remote_sensitive_path;
use lody_app::{CodeCollabRpcPort, CodeCollabV3StreamsAuthKind, CodeCollabV3VerifiedStreamsCaller};

impl RuntimeCodeCollabRpc {
    /// Every operation, including status and abort, needs its own verified write proof.
    /// The transport guard checks current admission and binding without a backend round trip.
    pub(crate) fn v3_streams_save_impl(
        &self,
        caller: &CodeCollabV3VerifiedStreamsCaller,
        req: &CodeCollabV3SaveRequest,
        budget: CodeCollabV3MessageBudget,
        guard: &(dyn Fn() -> bool + Sync),
    ) -> PortResult<CodeCollabV3SaveResponse> {
        let error = CodeCollabV3SaveResponse::error;
        let denied = || error(CodeCollabV3ErrorCode::PermissionDenied);
        if caller.scope != CodeCollabV3StreamsAuthKind::MachineWrite || !guard() {
            return Ok(denied());
        }
        if !validate_v3_save_request(req) {
            return Ok(error(CodeCollabV3ErrorCode::InvalidRequest));
        }
        let (session_id, root_id, instance, generation, _) = req.routing();
        let resolved = match self
            .authorize_and_resolve_v3_streams(caller, session_id, root_id, instance, generation)?
        {
            Ok(resolved) => resolved,
            Err(CodeCollabV3ErrorCode::ContextMismatch) => {
                return Ok(CodeCollabV3SaveResponse::Error(
                    CodeCollabV3RichErrorResponse::context_mismatch(
                        self.host_instance(),
                        CODE_COLLAB_V3_CAPABILITY_GENERATION,
                        CodeCollabV3Capabilities {
                            code_collab_v3_streams_save: self.v3_streams_save_ready().then_some(1),
                            ..self.v3_streams_capabilities()
                        },
                    ),
                ));
            }
            Err(code) => return Ok(error(code)),
        };

        let admitted =
            || guard() && self.runtime.deps.clock.now_epoch_ms().as_u64() < caller.expires_at_ms;
        self.execute_remote_save(resolved, req, budget, &admitted)
    }

    /// Both remote planes use the same path policy, receipt isolation and replacement checks.
    pub(crate) fn execute_remote_save(
        &self,
        resolved: ResolvedV3Session,
        req: &CodeCollabV3SaveRequest,
        budget: CodeCollabV3MessageBudget,
        admitted: &(dyn Fn() -> bool + Sync),
    ) -> PortResult<CodeCollabV3SaveResponse> {
        let error = CodeCollabV3SaveResponse::error;
        let save_id = req.routing().4;
        // The wire saveId is caller-controlled. Never let it alias another authority's
        // transient state, tombstones or durable receipts (including local IPC).
        // Keep the key stable across daemon restarts. Physical root is rechecked
        // against the upload/receipt instead of making a rebind look like a new save.
        let key = Sha256::digest(
            json!([
                self.runtime.deps.machine_id.0,
                resolved.principal_key,
                resolved.workspace_id.0,
                resolved.session_id.0,
                resolved.owner_session_id,
                resolved.root_id,
                save_id
            ])
            .to_string()
            .as_bytes(),
        );
        let registry = &self.runtime.code_collab_v3_files;
        let stripe = usize::from(key[0]) % registry.streams_save_locks.len();
        let _serial = registry.streams_save_locks[stripe].lock();
        let scoped_id = format!("streams:{}", hex::encode(key));
        let target = match req {
            CodeCollabV3SaveRequest::Single { path, .. }
            | CodeCollabV3SaveRequest::Begin { path, .. } => Some(path.clone()),
            _ => registry
                .state
                .lock()
                .uploads
                .get(&scoped_id)
                .map(|up| up.rel_path.clone()),
        };
        let path_allowed = || {
            !target
                .as_deref()
                .is_some_and(|path| is_remote_sensitive_path(&resolved.root, path))
        };
        let write_authorized = || admitted() && path_allowed();
        let check = || -> PortResult<Result<(), CodeCollabV3ErrorCode>> {
            if let Err(code) = self.reverify_v3_access(&resolved)? {
                return Ok(Err(code));
            }
            if !admitted() {
                self.purge_v3_principal(
                    &resolved.workspace_id.0,
                    &resolved.session_id.0,
                    &resolved.principal_key,
                );
                return Ok(Err(CodeCollabV3ErrorCode::PermissionDenied));
            }
            if !path_allowed() {
                return Ok(Err(CodeCollabV3ErrorCode::PermissionDenied));
            }
            Ok(Ok(()))
        };
        if let Err(code) = check()? {
            return Ok(error(code));
        }
        let mut result =
            self.execute_v3_save(&resolved, req, &scoped_id, budget, &write_authorized)?;
        // A committed write survives lost authority. Suppress the receipt, never
        // roll the file back or retry replacement.
        if let Err(code) = check()? {
            return Ok(error(code));
        }
        if !budget.fits(&result) {
            if let CodeCollabV3SaveResponse::Conflict(ref mut conflict) = result {
                conflict.disk_ref = None;
            }
            if !budget.fits(&result) {
                return Ok(error(CodeCollabV3ErrorCode::BudgetTooSmall));
            }
        }
        Ok(result)
    }
}
