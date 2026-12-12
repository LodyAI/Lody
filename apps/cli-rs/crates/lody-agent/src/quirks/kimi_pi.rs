use crate::quirks::OpenPreference;

pub fn open_preference() -> OpenPreference {
    OpenPreference::PreferResume
}

/// Pi exposes missing local credentials as session/new internal error details.
pub(crate) fn missing_pi_credentials(code: i64, data: Option<&serde_json::Value>) -> bool {
    code == -32603
        && data.and_then(|d| d["details"].as_str()).is_some_and(|s| {
            let text = s.to_ascii_lowercase();
            text.contains("api key") && text.contains("login")
        })
}
