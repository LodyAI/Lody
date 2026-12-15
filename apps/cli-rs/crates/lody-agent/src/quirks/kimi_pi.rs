use crate::quirks::OpenPreference;

pub fn open_preference() -> OpenPreference {
    OpenPreference::PreferResume
}

pub const PI_MODEL_SETUP: &str = "Pi has no configured model. Add a provider API key to this agent or run pi /login on the daemon machine, then retry.";

pub(super) fn missing_pi_credentials(code: i64, data: Option<&serde_json::Value>) -> bool {
    code == -32603
        && data.and_then(|d| d["details"].as_str()).is_some_and(|s| {
            let text = s.to_ascii_lowercase();
            text.starts_with("pi has no configured model")
                || (text.contains("api key") && text.contains("login"))
        })
}
