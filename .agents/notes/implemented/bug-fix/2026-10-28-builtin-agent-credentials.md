# Builtin agent credential detection

Status: implemented
Translation: current

[中文](2026-10-28-builtin-agent-credentials.zh.md)

## Abstract

Kimi and Grok were automatically registered without local credentials. Default registration now checks for the files each Agent leaves on this machine, without reading secrets. Explicit CLI selection and user removals keep their existing behavior. File presence does not prove credentials are valid.

Kimi uses `KIMI_CODE_HOME/credentials/kimi-code.json` and Grok uses `GROK_HOME/auth.json`, with native home directories as defaults. The other Agents each need a different sign:

- Devin: `credentials.toml` under `$XDG_DATA_HOME/devin` (default `~/.local/share/devin`), or `%APPDATA%\devin` on Windows. The directory alone is no sign, because any Devin command creates it.
- Antigravity: the `~/.gemini/antigravity-cli` directory. Its login lives in the OS keychain, and reading that could prompt the user. The directory shows only that the CLI has run, possibly signed out. `~/.gemini` alone may belong to Gemini CLI.
- Pi: the `$PI_CODING_AGENT_DIR` directory (default `~/.pi/agent`). Pi also runs on API keys from the environment, so requiring `auth.json` would miss those users.

The Node and Rust daemons apply the same rules. Detection runs at daemon startup; logging in later requires a restart for automatic registration. Manual provider creation remains available.
