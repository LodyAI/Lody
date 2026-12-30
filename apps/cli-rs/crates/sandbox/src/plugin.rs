//! Isolated, zero-IO QuickJS host profile for built-in trusted plugin pilots.
//!
//! - Accepts only static [`TrustedPluginPackage`] definitions (never caller JS source).
//! - Exposes zero host bridges, network, filesystem, process, or environment capabilities.
//! - Enforces memory, stack, deterministic clock + interrupt-tick, input, output, and
//!   JSON depth bounds on every invocation using a fresh QuickJS runtime and context.
//! - Maps all JS and engine failures to fixed sanitized error codes without echoing
//!   exception messages, stack traces, or payloads.

use lody_ports::{ClockPort, PortError, PortErrorKind, PortResult};
use rquickjs::{Context, Runtime};
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicU8, Ordering},
};
use std::time::Duration;

pub const PLUGIN_MEMORY_LIMIT_BYTES: usize = 8 * 1024 * 1024;
pub const PLUGIN_MAX_STACK_BYTES: usize = 256 * 1024;
pub const PLUGIN_EVAL_TIMEOUT: Duration = Duration::from_secs(2);
pub const PLUGIN_MAX_INTERRUPT_TICKS: u64 = 10_000;
pub const PLUGIN_MAX_SOURCE_BYTES: usize = 64 * 1024;
pub const PLUGIN_MAX_INPUT_BYTES: usize = 32 * 1024;
pub const PLUGIN_MAX_OUTPUT_BYTES: usize = 64 * 1024;
pub const PLUGIN_MAX_ACTION_BYTES: usize = 64;
pub const PLUGIN_MAX_ID_BYTES: usize = 128;
pub const PLUGIN_MAX_CONTEXT_BYTES: usize = 2048;
pub const PLUGIN_MAX_JSON_DEPTH: usize = 32;
pub const PLUGIN_MAX_JSON_NODES: usize = 4096;

const STOP_NONE: u8 = 0;
const STOP_TIMEOUT: u8 = 1;
const STOP_CPU_LIMIT: u8 = 2;

const BOOTSTRAP_SCRIPT: &str = r#"
(() => {
  "use strict";
  const __stringify = JSON.stringify;
  const __parse = JSON.parse;
  const __freeze = Object.freeze;
  const __charCodeAt = Function.prototype.call.bind(String.prototype.charCodeAt);
  const __source = globalThis.__lodyPluginSource;
  const __action = globalThis.__lodyPluginAction;
  const __payloadRaw = globalThis.__lodyPluginPayload;
  const __ctxRaw = globalThis.__lodyPluginContext;
  const __maxOut = globalThis.__lodyPluginMaxOutput;
  delete globalThis.__lodyPluginSource;
  delete globalThis.__lodyPluginAction;
  delete globalThis.__lodyPluginPayload;
  delete globalThis.__lodyPluginContext;
  delete globalThis.__lodyPluginMaxOutput;
  let __fn;
  try {
    __fn = (0, eval)(__source);
  } catch (_) {
    return "err:invalid_entry";
  }
  if (typeof __fn !== "function") {
    return "err:invalid_entry";
  }
  let __out;
  try {
    const __payload = __parse(__payloadRaw);
    const __ctx = __freeze(__parse(__ctxRaw));
    __out = __fn(__action, __payload, __ctx);
  } catch (_) {
    return "err:runtime_error";
  }
  if (__out === undefined || (__out !== null && typeof __out.then === "function")) {
    return "err:invalid_result";
  }
  let __json;
  try {
    __json = __stringify(__out);
  } catch (_) {
    return "err:invalid_result";
  }
  if (typeof __json !== "string") {
    return "err:invalid_result";
  }
  let __utf8Bytes = 0;
  for (let i = 0; i < __json.length; i++) {
    const c = __charCodeAt(__json, i);
    if (c < 0x80) {
      __utf8Bytes += 1;
    } else if (c < 0x800) {
      __utf8Bytes += 2;
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < __json.length) {
      const next = __charCodeAt(__json, i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        __utf8Bytes += 4;
        i++;
      } else {
        __utf8Bytes += 3;
      }
    } else {
      __utf8Bytes += 3;
    }
    if (__utf8Bytes > __maxOut) {
      return "err:output_too_large";
    }
  }
  return "ok:" + __json;
})()
"#;

const PILOT_SOURCE: &str = r#"
(function(action, payload, ctx) {
  "use strict";
  if (action === "capabilities") {
    return {
      pluginId: ctx.pluginId,
      version: ctx.version,
      io: "none",
      actions: ["summarizeText", "capabilities"],
      hasFetch: typeof fetch !== "undefined",
      hasRequire: typeof require !== "undefined",
      hasProcess: typeof process !== "undefined"
    };
  }
  if (action === "summarizeText") {
    const text = payload && typeof payload.text === "string" ? payload.text : "";
    const trimmed = text.trim();
    const lineCount = text.length === 0 ? 0 : text.split(/\r\n|\r|\n/).length;
    const wordCount = trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
    return {
      pluginId: ctx.pluginId,
      version: ctx.version,
      charCount: text.length,
      lineCount,
      wordCount,
      nowEpochMs: ctx.nowEpochMs
    };
  }
  throw new Error("UNSUPPORTED_ACTION");
})
"#;

/// Static compile-time trusted plugin bundle. Private fields prevent callers outside
/// this module from injecting arbitrary JS source code.
pub struct TrustedPluginPackage {
    plugin_id: &'static str,
    version: &'static str,
    source: &'static str,
    actions: &'static [&'static str],
}

impl TrustedPluginPackage {
    pub fn plugin_id(&self) -> &'static str {
        self.plugin_id
    }

    pub fn version(&self) -> &'static str {
        self.version
    }

    pub fn actions(&self) -> &'static [&'static str] {
        self.actions
    }
}

static PILOT_PACKAGE: TrustedPluginPackage = TrustedPluginPackage {
    plugin_id: "lody.pilot.summary",
    version: "1.0.0",
    source: PILOT_SOURCE,
    actions: &["summarizeText", "capabilities"],
};

/// Returns the built-in trusted zero-IO pilot package.
pub fn pilot_package() -> &'static TrustedPluginPackage {
    &PILOT_PACKAGE
}

#[derive(Clone, Debug)]
pub struct PluginLimits {
    pub memory_limit_bytes: usize,
    pub max_stack_bytes: usize,
    pub eval_timeout: Duration,
    pub max_interrupt_ticks: u64,
    pub max_input_bytes: usize,
    pub max_output_bytes: usize,
}

impl Default for PluginLimits {
    fn default() -> Self {
        Self {
            memory_limit_bytes: PLUGIN_MEMORY_LIMIT_BYTES,
            max_stack_bytes: PLUGIN_MAX_STACK_BYTES,
            eval_timeout: PLUGIN_EVAL_TIMEOUT,
            max_interrupt_ticks: PLUGIN_MAX_INTERRUPT_TICKS,
            max_input_bytes: PLUGIN_MAX_INPUT_BYTES,
            max_output_bytes: PLUGIN_MAX_OUTPUT_BYTES,
        }
    }
}

impl PluginLimits {
    pub fn validate(&self) -> PortResult<()> {
        if self.memory_limit_bytes == 0
            || self.memory_limit_bytes > PLUGIN_MEMORY_LIMIT_BYTES
            || self.max_stack_bytes == 0
            || self.max_stack_bytes > PLUGIN_MAX_STACK_BYTES
            || self.eval_timeout.is_zero()
            || self.eval_timeout > PLUGIN_EVAL_TIMEOUT
            || self.max_interrupt_ticks == 0
            || self.max_interrupt_ticks > PLUGIN_MAX_INTERRUPT_TICKS
            || self.max_input_bytes == 0
            || self.max_input_bytes > PLUGIN_MAX_INPUT_BYTES
            || self.max_output_bytes == 0
            || self.max_output_bytes > PLUGIN_MAX_OUTPUT_BYTES
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "PLUGIN_INVALID_LIMITS",
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Debug)]
pub struct PluginCallContext {
    pub workspace_id: String,
    pub user_id: String,
    pub now_epoch_ms: u64,
}

#[derive(Clone, Debug)]
pub struct PluginInvocation {
    pub action: String,
    pub payload: Value,
    pub context: PluginCallContext,
}

#[derive(Clone)]
pub struct PluginSandbox {
    limits: PluginLimits,
    clock: Arc<dyn ClockPort>,
}

impl PluginSandbox {
    /// Requires an explicit [`ClockPort`] (pass a real monotonic clock in production,
    /// e.g. `server.ports.clock` or `lody_runtime::system_effects::SystemClock`) so a
    /// frozen `VirtualClock` can never silently disable timeout enforcement.
    pub fn new(clock: Arc<dyn ClockPort>) -> Self {
        Self {
            limits: PluginLimits::default(),
            clock,
        }
    }

    pub fn with_limits(mut self, limits: PluginLimits) -> PortResult<Self> {
        limits.validate()?;
        self.limits = limits;
        Ok(self)
    }

    /// Executes a bound action on a built-in trusted plugin package with zero external IO.
    pub fn invoke(
        &self,
        package: &'static TrustedPluginPackage,
        invocation: &PluginInvocation,
    ) -> PortResult<Value> {
        self.invoke_package(package, invocation)
    }

    fn invoke_package(
        &self,
        package: &TrustedPluginPackage,
        invocation: &PluginInvocation,
    ) -> PortResult<Value> {
        self.limits.validate()?;
        validate_package(package)?;
        validate_action(&invocation.action, package.actions)?;
        validate_id(&invocation.context.workspace_id)?;
        validate_id(&invocation.context.user_id)?;

        check_json_bounds(
            &invocation.payload,
            PLUGIN_MAX_JSON_DEPTH,
            PLUGIN_MAX_JSON_NODES,
            "PLUGIN_INPUT_TOO_DEEP",
            "PLUGIN_INPUT_TOO_COMPLEX",
        )?;
        let payload_json = encode_bounded_json(
            &invocation.payload,
            self.limits.max_input_bytes,
            "PLUGIN_INPUT_TOO_LARGE",
            "PLUGIN_INVALID_INPUT",
        )?;

        let ctx_value = json!({
            "pluginId": package.plugin_id,
            "version": package.version,
            "workspaceId": invocation.context.workspace_id,
            "userId": invocation.context.user_id,
            "nowEpochMs": invocation.context.now_epoch_ms,
        });
        let ctx_json = encode_bounded_json(
            &ctx_value,
            PLUGIN_MAX_CONTEXT_BYTES,
            "PLUGIN_CONTEXT_TOO_LARGE",
            "PLUGIN_INVALID_CONTEXT",
        )?;

        let rt = Runtime::new()
            .map_err(|_| PortError::new(PortErrorKind::Internal, "PLUGIN_SANDBOX_INIT_FAILED"))?;
        rt.set_memory_limit(self.limits.memory_limit_bytes);
        rt.set_max_stack_size(self.limits.max_stack_bytes);

        let stop_reason = Arc::new(AtomicU8::new(STOP_NONE));
        let stop_flag = Arc::clone(&stop_reason);
        let clock = Arc::clone(&self.clock);
        let timeout_ms = u64::try_from(self.limits.eval_timeout.as_millis()).unwrap_or(u64::MAX);
        let deadline = clock.now_monotonic_ms().add_ms(timeout_ms);
        let max_ticks = self.limits.max_interrupt_ticks;
        let ticks = std::sync::atomic::AtomicU64::new(0);
        rt.set_interrupt_handler(Some(Box::new(move || {
            let next_tick = ticks.fetch_add(1, Ordering::Relaxed).saturating_add(1);
            if next_tick >= max_ticks {
                stop_flag.store(STOP_CPU_LIMIT, Ordering::Release);
                return true;
            }
            if clock.now_monotonic_ms() >= deadline {
                stop_flag.store(STOP_TIMEOUT, Ordering::Release);
                return true;
            }
            false
        })));

        let ctx = Context::full(&rt)
            .map_err(|_| PortError::new(PortErrorKind::Internal, "PLUGIN_SANDBOX_INIT_FAILED"))?;
        let wrapped_source = format!("(\n{}\n)", package.source);
        let max_out = u32::try_from(self.limits.max_output_bytes).unwrap_or(u32::MAX);

        let raw_result = ctx.with(|qctx| {
            let globals = qctx.globals();
            if globals.set("__lodyPluginSource", wrapped_source).is_err()
                || globals
                    .set("__lodyPluginAction", invocation.action.as_str())
                    .is_err()
                || globals.set("__lodyPluginPayload", payload_json).is_err()
                || globals.set("__lodyPluginContext", ctx_json).is_err()
                || globals.set("__lodyPluginMaxOutput", max_out).is_err()
            {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    "PLUGIN_SANDBOX_INIT_FAILED",
                ));
            }
            let eval_res: Result<String, rquickjs::Error> = qctx.eval(BOOTSTRAP_SCRIPT);
            let stopped = stop_reason.load(Ordering::Acquire);
            if stopped != STOP_NONE {
                return Err(map_stop_reason(stopped));
            }
            match eval_res {
                Ok(out) => Ok(out),
                Err(_) => Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "PLUGIN_EXECUTION_FAILED",
                )),
            }
        })?;

        if self.clock.now_monotonic_ms() >= deadline {
            return Err(PortError::new(PortErrorKind::Timeout, "PLUGIN_TIMEOUT"));
        }

        if let Some(code) = raw_result.strip_prefix("err:") {
            return Err(match code {
                "output_too_large" => {
                    PortError::new(PortErrorKind::InvalidInput, "PLUGIN_OUTPUT_TOO_LARGE")
                }
                "invalid_entry" => PortError::new(PortErrorKind::Internal, "PLUGIN_INVALID_ENTRY"),
                "invalid_result" => {
                    PortError::new(PortErrorKind::InvalidInput, "PLUGIN_INVALID_RESULT")
                }
                _ => PortError::new(PortErrorKind::InvalidInput, "PLUGIN_EXECUTION_FAILED"),
            });
        }
        let Some(json_out) = raw_result.strip_prefix("ok:") else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "PLUGIN_INVALID_OUTPUT",
            ));
        };
        if json_out.len() > self.limits.max_output_bytes {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "PLUGIN_OUTPUT_TOO_LARGE",
            ));
        }
        let value: Value = serde_json::from_str(json_out)
            .map_err(|_| PortError::new(PortErrorKind::Internal, "PLUGIN_INVALID_OUTPUT"))?;
        check_json_bounds(
            &value,
            PLUGIN_MAX_JSON_DEPTH,
            PLUGIN_MAX_JSON_NODES,
            "PLUGIN_OUTPUT_TOO_DEEP",
            "PLUGIN_OUTPUT_TOO_COMPLEX",
        )?;
        Ok(value)
    }
}

fn map_stop_reason(reason: u8) -> PortError {
    match reason {
        STOP_TIMEOUT => PortError::new(PortErrorKind::Timeout, "PLUGIN_TIMEOUT"),
        STOP_CPU_LIMIT => PortError::new(PortErrorKind::InvalidInput, "PLUGIN_CPU_LIMIT_EXCEEDED"),
        _ => PortError::new(PortErrorKind::InvalidInput, "PLUGIN_EXECUTION_FAILED"),
    }
}

fn validate_package(package: &TrustedPluginPackage) -> PortResult<()> {
    if package.plugin_id.is_empty()
        || package.version.is_empty()
        || package.source.trim().is_empty()
        || package.source.len() > PLUGIN_MAX_SOURCE_BYTES
        || package.actions.is_empty()
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "PLUGIN_INVALID_PACKAGE",
        ));
    }
    Ok(())
}

fn validate_action(action: &str, allowed: &[&str]) -> PortResult<()> {
    if action.is_empty()
        || action.len() > PLUGIN_MAX_ACTION_BYTES
        || !action
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        || !allowed.contains(&action)
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "PLUGIN_ACTION_FORBIDDEN",
        ));
    }
    Ok(())
}

fn validate_id(raw: &str) -> PortResult<()> {
    if raw.is_empty()
        || raw.len() > PLUGIN_MAX_ID_BYTES
        || raw.trim() != raw
        || raw.chars().any(char::is_control)
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "PLUGIN_INVALID_CONTEXT",
        ));
    }
    Ok(())
}

struct BoundedJsonWriter {
    buf: Vec<u8>,
    limit: usize,
    exceeded: bool,
}

impl std::io::Write for BoundedJsonWriter {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        let Some(next) = self.buf.len().checked_add(bytes.len()) else {
            self.exceeded = true;
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "limit",
            ));
        };
        if next > self.limit {
            self.exceeded = true;
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "limit",
            ));
        }
        self.buf.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn encode_bounded_json(
    value: &Value,
    max_bytes: usize,
    too_large_code: &'static str,
    invalid_code: &'static str,
) -> PortResult<String> {
    let mut writer = BoundedJsonWriter {
        buf: Vec::new(),
        limit: max_bytes,
        exceeded: false,
    };
    match serde_json::to_writer(&mut writer, value) {
        Ok(()) => String::from_utf8(writer.buf)
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, invalid_code)),
        Err(_) if writer.exceeded => {
            Err(PortError::new(PortErrorKind::InvalidInput, too_large_code))
        }
        Err(_) => Err(PortError::new(PortErrorKind::InvalidInput, invalid_code)),
    }
}

fn check_json_bounds(
    value: &Value,
    max_depth: usize,
    max_nodes: usize,
    depth_code: &'static str,
    complex_code: &'static str,
) -> PortResult<()> {
    fn visit(
        v: &Value,
        depth: usize,
        max_depth: usize,
        remaining: &mut usize,
        depth_code: &'static str,
        complex_code: &'static str,
    ) -> PortResult<()> {
        if *remaining == 0 {
            return Err(PortError::new(PortErrorKind::InvalidInput, complex_code));
        }
        *remaining -= 1;
        if depth > max_depth {
            return Err(PortError::new(PortErrorKind::InvalidInput, depth_code));
        }
        match v {
            Value::Array(items) => {
                for item in items {
                    visit(
                        item,
                        depth + 1,
                        max_depth,
                        remaining,
                        depth_code,
                        complex_code,
                    )?;
                }
            }
            Value::Object(map) => {
                for item in map.values() {
                    visit(
                        item,
                        depth + 1,
                        max_depth,
                        remaining,
                        depth_code,
                        complex_code,
                    )?;
                }
            }
            _ => {}
        }
        Ok(())
    }
    let mut remaining = max_nodes;
    visit(
        value,
        0,
        max_depth,
        &mut remaining,
        depth_code,
        complex_code,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::VirtualClock;

    fn test_sandbox() -> PluginSandbox {
        PluginSandbox::new(Arc::new(VirtualClock::default()))
    }

    fn call(action: &str, payload: Value) -> PluginInvocation {
        PluginInvocation {
            action: action.to_owned(),
            payload,
            context: PluginCallContext {
                workspace_id: "ws-local".to_owned(),
                user_id: "local:owner".to_owned(),
                now_epoch_ms: 1_700_000_000_000,
            },
        }
    }

    #[test]
    fn pilot_package_runs_pure_data_deterministically_with_no_io_globals() {
        let sandbox = test_sandbox();
        let summary = sandbox
            .invoke(
                pilot_package(),
                &call(
                    "summarizeText",
                    json!({ "text": "hello world\nsecond line" }),
                ),
            )
            .expect("summarizeText succeeds");
        assert_eq!(
            summary,
            json!({
                "pluginId": "lody.pilot.summary",
                "version": "1.0.0",
                "charCount": 23,
                "lineCount": 2,
                "wordCount": 4,
                "nowEpochMs": 1_700_000_000_000u64,
            })
        );

        let caps = sandbox
            .invoke(pilot_package(), &call("capabilities", json!({})))
            .expect("capabilities succeeds");
        assert_eq!(caps["io"], json!("none"));
        assert_eq!(caps["hasFetch"], json!(false));
        assert_eq!(caps["hasRequire"], json!(false));
        assert_eq!(caps["hasProcess"], json!(false));
    }

    #[test]
    fn rejects_forbidden_actions_invalid_limits_and_oversized_input() {
        let sandbox = test_sandbox();
        let forbidden = sandbox
            .invoke(pilot_package(), &call("deleteAll", json!({})))
            .expect_err("unlisted action rejected");
        assert_eq!(forbidden.kind, PortErrorKind::Forbidden);
        assert_eq!(forbidden.message, "PLUGIN_ACTION_FORBIDDEN");

        let oversized_payload = json!({ "text": "a".repeat(PLUGIN_MAX_INPUT_BYTES + 1) });
        let input_err = sandbox
            .invoke(pilot_package(), &call("summarizeText", oversized_payload))
            .expect_err("oversized input rejected");
        assert_eq!(input_err.kind, PortErrorKind::InvalidInput);
        assert_eq!(input_err.message, "PLUGIN_INPUT_TOO_LARGE");

        let wide_payload = json!({ "items": vec![0u8; PLUGIN_MAX_JSON_NODES + 1] });
        let wide_err = sandbox
            .invoke(pilot_package(), &call("summarizeText", wide_payload))
            .expect_err("wide input rejected before serialization");
        assert_eq!(wide_err.kind, PortErrorKind::InvalidInput);
        assert_eq!(wide_err.message, "PLUGIN_INPUT_TOO_COMPLEX");

        let mut deep_payload = json!(1);
        for _ in 0..=PLUGIN_MAX_JSON_DEPTH {
            deep_payload = json!([deep_payload]);
        }
        let deep_err = sandbox
            .invoke(pilot_package(), &call("summarizeText", deep_payload))
            .expect_err("deep input rejected before serialization");
        assert_eq!(deep_err.kind, PortErrorKind::InvalidInput);
        assert_eq!(deep_err.message, "PLUGIN_INPUT_TOO_DEEP");

        let bad_limits = PluginLimits {
            memory_limit_bytes: PLUGIN_MEMORY_LIMIT_BYTES + 1,
            ..PluginLimits::default()
        };
        assert_eq!(
            test_sandbox()
                .with_limits(bad_limits)
                .err()
                .map(|e| e.message),
            Some("PLUGIN_INVALID_LIMITS".to_owned())
        );
    }

    #[test]
    fn enforces_cpu_limit_memory_limit_utf8_output_limit_and_error_sanitization() {
        static LOOP_PKG: TrustedPluginPackage = TrustedPluginPackage {
            plugin_id: "test.loop",
            version: "1.0.0",
            source: "(function() { while (true) {} })",
            actions: &["run"],
        };
        let loop_err = test_sandbox()
            .with_limits(PluginLimits {
                max_interrupt_ticks: 64,
                ..PluginLimits::default()
            })
            .expect("valid limits")
            .invoke_package(&LOOP_PKG, &call("run", json!({})))
            .expect_err("infinite loop stopped deterministically");
        assert_eq!(loop_err.kind, PortErrorKind::InvalidInput);
        assert_eq!(loop_err.message, "PLUGIN_CPU_LIMIT_EXCEEDED");

        // 100 CJK chars fit in UTF-16 length (100 <= 256) but exceed 256 UTF-8 bytes (300 > 256).
        static UTF8_OUTPUT_PKG: TrustedPluginPackage = TrustedPluginPackage {
            plugin_id: "test.utf8",
            version: "1.0.0",
            source: "(function() { return '字'.repeat(100); })",
            actions: &["run"],
        };
        let out_err = test_sandbox()
            .with_limits(PluginLimits {
                max_output_bytes: 256,
                ..PluginLimits::default()
            })
            .expect("valid limits")
            .invoke_package(&UTF8_OUTPUT_PKG, &call("run", json!({})))
            .expect_err("oversized utf8 output rejected");
        assert_eq!(out_err.kind, PortErrorKind::InvalidInput);
        assert_eq!(out_err.message, "PLUGIN_OUTPUT_TOO_LARGE");

        // Mutating JSON.stringify inside plugin must not bypass the output byte cap.
        static TAMPER_PKG: TrustedPluginPackage = TrustedPluginPackage {
            plugin_id: "test.tamper",
            version: "1.0.0",
            source: "(function() { JSON.stringify = () => 'ok'; return 'x'.repeat(2048); })",
            actions: &["run"],
        };
        let tamper_err = test_sandbox()
            .with_limits(PluginLimits {
                max_output_bytes: 256,
                ..PluginLimits::default()
            })
            .expect("valid limits")
            .invoke_package(&TAMPER_PKG, &call("run", json!({})))
            .expect_err("tampered JSON.stringify cannot bypass cap");
        assert_eq!(tamper_err.message, "PLUGIN_OUTPUT_TOO_LARGE");

        static THROW_SECRET_PKG: TrustedPluginPackage = TrustedPluginPackage {
            plugin_id: "test.secret",
            version: "1.0.0",
            source: "(function() { throw new Error('super-secret-token-xyz'); })",
            actions: &["run"],
        };
        let secret_err = test_sandbox()
            .invoke_package(&THROW_SECRET_PKG, &call("run", json!({})))
            .expect_err("exception sanitized");
        assert_eq!(secret_err.message, "PLUGIN_EXECUTION_FAILED");
        assert!(!secret_err.message.contains("secret"));

        static OOM_PKG: TrustedPluginPackage = TrustedPluginPackage {
            plugin_id: "test.oom",
            version: "1.0.0",
            source: "(function() { const a = []; while (true) { a.push('x'.repeat(4096)); } })",
            actions: &["run"],
        };
        let oom_err = test_sandbox()
            .with_limits(PluginLimits {
                memory_limit_bytes: 512 * 1024,
                ..PluginLimits::default()
            })
            .expect("valid limits")
            .invoke_package(&OOM_PKG, &call("run", json!({})))
            .expect_err("oom caught");
        assert_eq!(oom_err.kind, PortErrorKind::InvalidInput);
        assert!(!oom_err.message.contains("repeat"));
    }

    #[test]
    fn rejects_promise_return_values_and_deep_json_output() {
        static ASYNC_PKG: TrustedPluginPackage = TrustedPluginPackage {
            plugin_id: "test.async",
            version: "1.0.0",
            source: "(function() { return Promise.resolve({ ok: true }); })",
            actions: &["run"],
        };
        let async_err = test_sandbox()
            .invoke_package(&ASYNC_PKG, &call("run", json!({})))
            .expect_err("promise rejected");
        assert_eq!(async_err.message, "PLUGIN_INVALID_RESULT");

        static DEEP_PKG: TrustedPluginPackage = TrustedPluginPackage {
            plugin_id: "test.deep",
            version: "1.0.0",
            source: "(function() { let v = 1; for (let i = 0; i < 40; i++) v = [v]; return v; })",
            actions: &["run"],
        };
        let deep_err = test_sandbox()
            .invoke_package(&DEEP_PKG, &call("run", json!({})))
            .expect_err("deep output rejected");
        assert_eq!(deep_err.message, "PLUGIN_OUTPUT_TOO_DEEP");
    }

    #[test]
    fn clock_timeout_stops_execution_deterministically() {
        struct AdvancingClock(std::sync::atomic::AtomicU64);
        impl ClockPort for AdvancingClock {
            fn now_epoch_ms(&self) -> lody_ports::EpochMs {
                lody_ports::EpochMs(1_700_000_000_000)
            }
            fn now_monotonic_ms(&self) -> lody_ports::MonotonicMs {
                lody_ports::MonotonicMs(self.0.fetch_add(1_500, Ordering::Relaxed))
            }
            fn now_iso_utc(&self) -> String {
                "2026-12-31T00:00:00Z".to_owned()
            }
        }

        static LOOP_PKG: TrustedPluginPackage = TrustedPluginPackage {
            plugin_id: "test.timeout",
            version: "1.0.0",
            source: "(function() { while (true) {} })",
            actions: &["run"],
        };
        let err = PluginSandbox::new(Arc::new(AdvancingClock(std::sync::atomic::AtomicU64::new(
            0,
        ))))
        .with_limits(PluginLimits {
            eval_timeout: Duration::from_secs(1),
            ..PluginLimits::default()
        })
        .expect("valid limits")
        .invoke_package(&LOOP_PKG, &call("run", json!({})))
        .expect_err("timeout stops loop");
        assert_eq!(err.kind, PortErrorKind::Timeout);
        assert_eq!(err.message, "PLUGIN_TIMEOUT");

        // Even a single-pass non-looping call that finishes past the monotonic deadline fails closed.
        let post_err = PluginSandbox::new(Arc::new(AdvancingClock(
            std::sync::atomic::AtomicU64::new(0),
        )))
        .with_limits(PluginLimits {
            eval_timeout: Duration::from_secs(1),
            ..PluginLimits::default()
        })
        .expect("valid limits")
        .invoke(pilot_package(), &call("capabilities", json!({})))
        .expect_err("post-eval deadline rejected");
        assert_eq!(post_err.kind, PortErrorKind::Timeout);
        assert_eq!(post_err.message, "PLUGIN_TIMEOUT");
    }
}
