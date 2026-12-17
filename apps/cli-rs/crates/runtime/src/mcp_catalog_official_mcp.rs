use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use url::Url;

pub(super) struct OfficialMcpTemplate {
    pub(super) id: &'static str,
    pub(super) name: &'static str,
    pub(super) publisher: &'static str,
    pub(super) description: &'static str,
    pub(super) category: &'static str,
    pub(super) transport: &'static str,
    pub(super) authentication: &'static str,
    pub(super) endpoint_url: Option<&'static str>,
    pub(super) command: Option<&'static str>,
    pub(super) package_name: Option<&'static str>,
}

pub(super) const OFFICIAL_MCP_TEMPLATES: &[OfficialMcpTemplate] = &[
    OfficialMcpTemplate {
        id: "context7",
        name: "Context7",
        publisher: "Upstash",
        description: "Up-to-date library documentation and code examples.",
        category: "documentation",
        transport: "http",
        authentication: "none",
        endpoint_url: Some("https://mcp.context7.com/mcp"),
        command: None,
        package_name: None,
    },
    OfficialMcpTemplate {
        id: "deepwiki",
        name: "DeepWiki",
        publisher: "Cognition",
        description: "Ask questions and browse AI-generated docs for public GitHub repositories.",
        category: "documentation",
        transport: "http",
        authentication: "none",
        endpoint_url: Some("https://mcp.deepwiki.com/mcp"),
        command: None,
        package_name: None,
    },
    OfficialMcpTemplate {
        id: "microsoft-learn",
        name: "Microsoft Learn",
        publisher: "Microsoft",
        description: "Search and read official Microsoft documentation and code samples.",
        category: "documentation",
        transport: "http",
        authentication: "none",
        endpoint_url: Some("https://learn.microsoft.com/api/mcp"),
        command: None,
        package_name: None,
    },
    OfficialMcpTemplate {
        id: "cloudflare-docs",
        name: "Cloudflare Docs",
        publisher: "Cloudflare",
        description: "Search and read official Cloudflare developer documentation.",
        category: "documentation",
        transport: "http",
        authentication: "none",
        endpoint_url: Some("https://docs.mcp.cloudflare.com/mcp"),
        command: None,
        package_name: None,
    },
    OfficialMcpTemplate {
        id: "linear",
        name: "Linear",
        publisher: "Linear",
        description: "Issues, projects, cycles, and team workflows in Linear.",
        category: "productivity",
        transport: "http",
        authentication: "oauth",
        endpoint_url: Some("https://mcp.linear.app/mcp"),
        command: None,
        package_name: None,
    },
    OfficialMcpTemplate {
        id: "sentry",
        name: "Sentry",
        publisher: "Sentry",
        description: "Inspect Sentry issues, stack traces, and releases.",
        category: "development",
        transport: "http",
        authentication: "oauth",
        endpoint_url: Some("https://mcp.sentry.dev/mcp"),
        command: None,
        package_name: None,
    },
    OfficialMcpTemplate {
        id: "notion",
        name: "Notion",
        publisher: "Notion",
        description: "Search, read, and update Notion pages and databases.",
        category: "productivity",
        transport: "http",
        authentication: "oauth",
        endpoint_url: Some("https://mcp.notion.com/mcp"),
        command: None,
        package_name: None,
    },
    OfficialMcpTemplate {
        id: "supabase",
        name: "Supabase",
        publisher: "Supabase",
        description: "Manage Supabase projects, databases, edge functions, and logs.",
        category: "development",
        transport: "http",
        authentication: "oauth",
        endpoint_url: Some("https://mcp.supabase.com/mcp"),
        command: None,
        package_name: None,
    },
    OfficialMcpTemplate {
        id: "github",
        name: "GitHub",
        publisher: "GitHub",
        description: "Repositories, pull requests, issues, and code search on GitHub.",
        category: "development",
        transport: "http",
        authentication: "token",
        endpoint_url: Some("https://api.githubcopilot.com/mcp/"),
        command: None,
        package_name: None,
    },
    OfficialMcpTemplate {
        id: "playwright",
        name: "Playwright",
        publisher: "Microsoft",
        description: "Automate real browsers through accessibility snapshots.",
        category: "browser",
        transport: "stdio",
        authentication: "none",
        endpoint_url: None,
        command: Some("npx"),
        package_name: Some("@playwright/mcp"),
    },
    OfficialMcpTemplate {
        id: "chrome-devtools",
        name: "Chrome DevTools",
        publisher: "Google",
        description: "Inspect and debug live Chrome pages, network, and performance traces.",
        category: "browser",
        transport: "stdio",
        authentication: "none",
        endpoint_url: None,
        command: Some("npx"),
        package_name: Some("chrome-devtools-mcp"),
    },
    OfficialMcpTemplate {
        id: "exa",
        name: "Exa",
        publisher: "Exa",
        description: "Web search and code context lookup powered by Exa.",
        category: "search",
        transport: "http",
        authentication: "none",
        endpoint_url: Some("https://mcp.exa.ai/mcp"),
        command: None,
        package_name: None,
    },
    OfficialMcpTemplate {
        id: "stripe",
        name: "Stripe",
        publisher: "Stripe",
        description: "Inspect and manage Stripe customers, payments, subscriptions, and docs.",
        category: "development",
        transport: "http",
        authentication: "oauth",
        endpoint_url: Some("https://mcp.stripe.com"),
        command: None,
        package_name: None,
    },
    OfficialMcpTemplate {
        id: "posthog",
        name: "PostHog",
        publisher: "PostHog",
        description: "Query PostHog analytics, feature flags, experiments, and errors.",
        category: "development",
        transport: "http",
        authentication: "oauth",
        endpoint_url: Some("https://mcp.posthog.com/mcp"),
        command: None,
        package_name: None,
    },
    OfficialMcpTemplate {
        id: "figma-desktop",
        name: "Figma",
        publisher: "Figma",
        description: "Read designs, variables, and code-connect context from the local Figma desktop app.",
        category: "design",
        transport: "http",
        authentication: "none",
        endpoint_url: Some("http://127.0.0.1:3845/mcp"),
        command: None,
        package_name: None,
    },
];

fn endpoint_key(raw: &str) -> Option<String> {
    let url = Url::parse(raw.trim()).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    let loopback = matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]");
    if url.scheme() != "https" && !(loopback && url.scheme() == "http") {
        return None;
    }
    let host_port = match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host,
    };
    let path = url.path().trim_end_matches('/');
    Some(format!("{host_port}{path}"))
}

fn package_of(spec: &str) -> &str {
    let start = usize::from(spec.starts_with('@'));
    match spec[start..].find('@') {
        Some(idx) if start + idx > 0 => &spec[..start + idx],
        _ => spec,
    }
}

pub(super) fn find_official_mcp_template(
    connection: Option<&Value>,
) -> Option<&'static OfficialMcpTemplate> {
    let conn = connection.and_then(Value::as_object)?;
    let transport = conn.get("transport").and_then(Value::as_str)?;
    if transport == "http" {
        let key = conn
            .get("url")
            .and_then(Value::as_str)
            .and_then(endpoint_key)?;
        return OFFICIAL_MCP_TEMPLATES.iter().find(|template| {
            template.transport == "http"
                && template
                    .endpoint_url
                    .and_then(endpoint_key)
                    .is_some_and(|tpl_key| tpl_key == key)
        });
    }
    if transport == "stdio" {
        let cmd = conn.get("command").and_then(Value::as_str)?.trim();
        let packages: Vec<&str> = conn
            .get("args")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(package_of)
            .collect();
        return OFFICIAL_MCP_TEMPLATES.iter().find(|template| {
            template.transport == "stdio"
                && template.command == Some(cmd)
                && template
                    .package_name
                    .is_some_and(|pkg| packages.contains(&pkg))
        });
    }
    None
}

pub(super) fn summarize_discovery_mcp(
    server_id: &str,
    raw: &Value,
    turn: Option<&lody_ports::ActiveInvocationContext>,
    blocked: &std::collections::BTreeSet<String>,
) -> Option<Value> {
    let obj = raw.as_object()?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(server_id);
    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let transport = obj
        .get("transport")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let connection = obj.get("connection").filter(|v| v.is_object());
    let description = obj
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| find_official_mcp_template(connection).map(|t| t.description));

    let mut row = Map::new();
    row.insert("id".to_string(), json!(id));
    row.insert("name".to_string(), json!(name));
    if let Some(desc) = description {
        row.insert("description".to_string(), json!(desc));
    }
    row.insert("transport".to_string(), json!(transport));
    row.insert("configured".to_string(), json!(connection.is_some()));
    row.insert(
        "enabledByDefault".to_string(),
        json!(obj.get("enabledByDefault").and_then(Value::as_bool) == Some(true)),
    );
    if let Some(turn) = turn {
        // Lookup uses the Flock key, just like the mount resolver. An edited
        // catalog row cannot change which server the driving turn requested.
        let selected = turn.input_config["mcpServerIds"]
            .as_array()
            .is_some_and(|ids| ids.iter().any(|candidate| candidate == server_id));
        row.insert("selectedForCurrentTurn".to_string(), json!(selected));
        if selected && blocked.contains(server_id) {
            row.insert("mountError".to_string(), json!({
                "code": "MCP_REQUESTER_UNVERIFIED",
                "message": "Selected for this turn, but the executing machine could not verify permission to use its local credentials."
            }));
        }
    }
    Some(Value::Object(row))
}

pub(super) fn summarize_official_mcp_templates(servers: &[(String, Value)]) -> Vec<Value> {
    let mut grouped: BTreeMap<&'static str, Vec<String>> = BTreeMap::new();
    for (fallback_id, raw) in servers {
        let Some(obj) = raw.as_object() else {
            continue;
        };
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback_id.as_str());
        if let Some(template) = find_official_mcp_template(obj.get("connection")) {
            grouped.entry(template.id).or_default().push(id.to_string());
        }
    }
    OFFICIAL_MCP_TEMPLATES
        .iter()
        .map(|template| {
            let ids = grouped.get(template.id).cloned().unwrap_or_default();
            json!({
                "id": format!("official:{}", template.id),
                "name": template.name,
                "publisher": template.publisher,
                "description": template.description,
                "category": template.category,
                "transport": template.transport,
                "authentication": template.authentication,
                "workspaceMcpServerIds": ids,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::ActiveInvocationContext;

    #[test]
    fn selected_local_mcp_reports_blocked_mount_independently_of_defaults() {
        let server = json!({
            "name": "Metrics", "transport": "http", "enabledByDefault": false,
            "connection": {"authentication": "local", "url": "https://metrics.example.test/mcp"}
        });
        let mut turn = ActiveInvocationContext {
            requester_user_id: "account".into(),
            source_turn_id: "turn".into(),
            input_config: json!({"mcpServerIds":["metrics"]}),
            notification_origin_turn_ids: None,
        };
        let blocked = ["metrics".to_string()].into();
        let row = summarize_discovery_mcp("metrics", &server, Some(&turn), &blocked).unwrap();
        assert_eq!(row["selectedForCurrentTurn"], true);
        assert_eq!(row["enabledByDefault"], false);
        assert_eq!(row["mountError"]["code"], "MCP_REQUESTER_UNVERIFIED");
        assert!(!row.to_string().contains("metrics.example.test"));

        turn.input_config = json!({"mcpServerIds":[]});
        let row = summarize_discovery_mcp("metrics", &server, Some(&turn), &blocked).unwrap();
        assert_eq!(row["selectedForCurrentTurn"], false);
        assert!(row.get("mountError").is_none());
        let unknown = summarize_discovery_mcp("metrics", &server, None, &blocked).unwrap();
        assert!(unknown.get("selectedForCurrentTurn").is_none());
        assert!(unknown.get("mountError").is_none());
    }
}
