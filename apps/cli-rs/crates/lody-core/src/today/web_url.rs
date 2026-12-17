//! The https address of a Today page or node (contract §2). Mirrors
//! `buildTodayWebUrl` / `parseTodayWebUrl` in `packages/shared/src/session-link.ts`.

use lody_ports::encode_uri_component;
use std::collections::BTreeSet;
use url::Url;

/// Origins whose https Today addresses are trusted without configuration.
pub const TODAY_WEB_DEFAULT_ORIGINS: [&str; 1] = ["https://lody.ai"];

/// A parsed Today Web address.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedTodayWebUrl {
    pub user_id: String,
    pub date: String,
    pub workspace_id: String,
    pub workspace_slug: String,
    pub focus: Option<String>,
}

/// `day` or a Loro TreeID `counter@peer`.
pub fn parse_today_focus(value: &str) -> Option<&str> {
    if value == "day" {
        return Some(value);
    }
    let (counter, peer) = value.split_once('@')?;
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    (digits(counter) && digits(peer)).then_some(value)
}

fn is_valid_date(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    let number = |range: std::ops::Range<usize>| {
        value
            .get(range)
            .filter(|part| part.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|part| part.parse::<u32>().ok())
    };
    let (Some(year), Some(month), Some(day)) = (number(0..4), number(5..7), number(8..10)) else {
        return false;
    };
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1..=days).contains(&day)
}

fn trim_trailing_slashes(value: &str) -> &str {
    value.trim_end_matches('/')
}

fn is_trusted_origin(origin: &str, trusted: &[&str]) -> bool {
    if trusted
        .iter()
        .any(|entry| entry.strip_suffix('/').unwrap_or(entry) == origin)
    {
        return true;
    }
    let Some(host) = origin.strip_prefix("https://") else {
        return false;
    };
    if host == "lody.ai" {
        return true;
    }
    host.strip_suffix(".lody.ai").is_some_and(|labels| {
        labels.split('.').all(|label| {
            !label.is_empty()
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
    })
}

/// `https://<origin>/<workspaceSlug>/today?member=<enc userId>&date=<date>&workspace=<id>[&focus=<enc focus>]`.
/// Returns `None` when the origin or slug is empty or `focus` is not a TreeID / `day`.
pub fn build_today_web_url(
    origin: &str,
    workspace_slug: &str,
    user_id: &str,
    date: &str,
    workspace_id: &str,
    focus: Option<&str>,
) -> Option<String> {
    let base = trim_trailing_slashes(origin);
    let slug = workspace_slug.trim().trim_matches('/');
    if base.is_empty() || slug.is_empty() {
        return None;
    }
    let mut query = format!(
        "member={}&date={date}&workspace={}",
        encode_uri_component(user_id),
        encode_uri_component(workspace_id)
    );
    if let Some(focus) = focus {
        parse_today_focus(focus)?;
        query.push_str("&focus=");
        query.push_str(&encode_uri_component(focus));
    }
    Some(format!(
        "{base}/{}/today?{query}",
        encode_uri_component(slug)
    ))
}

/// A Today Web address from a trusted origin (`lody.ai`, its subdomains, or one of
/// `trusted_origins`, such as the app's own origin), or `None`.
pub fn parse_today_web_url(raw: &str, trusted_origins: &[&str]) -> Option<ParsedTodayWebUrl> {
    if raw.len() > 8192 || raw.chars().any(|ch| ch.is_whitespace() || ch == '\\') {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    let origin = url.origin().ascii_serialization();
    let trusted_http = url.scheme() == "http"
        && trusted_origins
            .iter()
            .any(|entry| entry.strip_suffix('/').unwrap_or(entry) == origin);
    if url.scheme() != "https" && !trusted_http {
        return None;
    }
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return None;
    }
    if !is_trusted_origin(&origin, trusted_origins) {
        return None;
    }
    let path = url.path();
    let rest = path.strip_prefix('/')?;
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    let (slug_raw, tail) = rest.split_once('/')?;
    if slug_raw.is_empty() || tail != "today" {
        return None;
    }
    let mut seen = BTreeSet::new();
    let (mut member, mut date, mut workspace, mut focus) = (None, None, None, None);
    for (key, value) in url.query_pairs() {
        if !seen.insert(key.to_string()) {
            return None;
        }
        let value = value.into_owned();
        match key.as_ref() {
            "member" => member = Some(value),
            "date" => date = Some(value),
            "workspace" => workspace = Some(value),
            "focus" => focus = Some(value),
            _ => return None,
        }
    }
    let user_id = member.filter(|value| !value.is_empty())?;
    let date = date.filter(|value| is_valid_date(value))?;
    let workspace_id = workspace.filter(|value| {
        !value.is_empty()
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })?;
    let focus = match focus {
        Some(value) => Some(parse_today_focus(&value)?.to_string()),
        None => None,
    };
    let workspace_slug = percent_encoding::percent_decode_str(slug_raw)
        .decode_utf8()
        .ok()?
        .into_owned();
    Some(ParsedTodayWebUrl {
        user_id,
        date,
        workspace_id,
        workspace_slug,
        focus,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn web_urls_round_trip_and_reject_untrusted_origins() {
        let url = build_today_web_url(
            "https://app.lody.ai/",
            "team",
            "user:1",
            "2026-12-17",
            "ws_1",
            Some("12@34"),
        )
        .expect("url");
        assert_eq!(
            url,
            "https://app.lody.ai/team/today?member=user%3A1&date=2026-12-17&workspace=ws_1&focus=12%4034"
        );
        let parsed = parse_today_web_url(&url, &[]).expect("trusted subdomain");
        assert_eq!(parsed.user_id, "user:1");
        assert_eq!(parsed.focus.as_deref(), Some("12@34"));
        let other = url.replace("app.lody.ai", "evil.example");
        assert_eq!(parse_today_web_url(&other, &[]), None);
        assert!(parse_today_web_url(&other, &["https://evil.example"]).is_some());
        assert_eq!(parse_today_web_url(&format!("{url}&focus=1@2"), &[]), None);
        assert_eq!(parse_today_web_url(&format!("{url}#x"), &[]), None);
        assert_eq!(
            parse_today_web_url(&url.replace("https://", "https://u:p@"), &[]),
            None
        );
    }
}
