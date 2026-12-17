//! Local shell only. No session, synced message or RPC can provision grants.
use super::*;
use lody_entry::McpAuthAction;
use lody_runtime::McpFileGrant;
use std::io::IsTerminal;
use zeroize::Zeroizing;

pub(super) fn run(
    host: &HostEnv,
    action: McpAuthAction,
    clock: Arc<dyn ClockPort>,
) -> Result<(), &'static str> {
    let (workspace, server, url) = match &action {
        McpAuthAction::Token {
            workspace,
            server,
            url,
        } => (workspace, server, Some(url)),
        McpAuthAction::Logout { workspace, server } => (workspace, server, None),
    };
    let (discovery, persisted) = resolve_login_network_policies(
        host,
        &LoginNetworkOverrides::default(),
        env_ca_bundle_path(host),
    );
    let endpoints = lody_backend::resolve_cloud_auth_endpoints(
        &host.data_dir,
        &cloud_env_from_host(host),
        None,
        discovery,
        persisted,
    )
    .map_err(|_| "Cannot resolve the current Lody backend")?;
    let root = &endpoints.effective_data_dir;
    let creds =
        lody_backend::read_cloud_credentials(root).ok_or("Log in to Lody on this machine first")?;
    let account = creds
        .user_id
        .as_deref()
        .ok_or("Missing Lody account binding")?;
    let machine = build_identity_store(host, root, endpoints.has_isolated_backend_profile, clock)
        .get_or_create_machine_id()
        .map_err(|_| "Cannot identify the current machine")?;
    if creds.machine_id.as_deref() != Some(&machine.0) {
        return Err("Lody credentials do not match the current machine");
    }
    let grant = McpFileGrant::new(root, &machine.0, workspace, account, server)?;
    let Some(url) = url else {
        if grant.remove()? {
            println!(
                "Removed the local MCP file credential. System vault and mounted secrets are unchanged."
            );
        } else {
            println!(
                "No local MCP file credential. System vault and mounted secrets are unchanged."
            );
        }
        return Ok(());
    };
    McpFileGrant::ensure_file_store()?;
    if std::io::stdin().is_terminal() {
        return Err("Pipe the MCP bearer token on stdin. Do not pass the token as an argument.");
    }
    if !matches!(lody_backend::validate_cli_token_blocking(&endpoints,&creds.token),
        lody_backend::ValidateCliTokenOutcome::Valid{user_id,..} if user_id==account)
    {
        return Err("Could not verify the current machine account. No MCP credential saved.");
    }
    #[cfg(unix)]
    eprintln!(
        "Warning: no system vault helper. Saving an unencrypted, owner-only file under auth/mcp. Processes running as you can read it."
    );
    #[cfg(windows)]
    eprintln!("Using a local file protected by Windows DPAPI for the current user.");
    let token = Zeroizing::new(
        resolve_auth_credential_source(&AuthCredentialSource::Stdin)
            .map_err(|_| "Failed to read the MCP bearer token from stdin")?,
    );
    grant.save_token(url, &token)?;
    println!("Saved the local MCP credential. It will be checked on the next authorized turn.");
    Ok(())
}
