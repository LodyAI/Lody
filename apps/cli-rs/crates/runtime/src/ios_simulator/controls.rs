use super::baguette::terminate_child_group;
use lody_ports::{PortError, PortErrorKind, PortResult};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicUsize, Ordering};
use std::time::Duration;
use tempfile::TempDir;

const ORIENTS: [&str; 4] = [
    "portrait",
    "landscape-left",
    "portrait-upside-down",
    "landscape-right",
];

const GUEST_BUTTONS_SOURCE: &str = r#"#import <Foundation/Foundation.h>
#import <objc/message.h>
#import <dlfcn.h>
#import <mach/mach_time.h>
#import <signal.h>
#import <unistd.h>
@interface LodyButtonProperties : NSObject @end @implementation LodyButtonProperties - (id)propertyForKey:(NSString *)key forService:(id)s { return (@{@"PrimaryUsagePage":@11,@"PrimaryUsage":@1,@"DeviceUsagePairs":@[@{@"DeviceUsagePage":@11,@"DeviceUsage":@1}],@"Transport":@"CoreDevice",@"Product":@"Lody simulator buttons",@"Built-In":@YES,@"VendorID":@0,@"ProductID":@0,@"VersionNumber":@0,@"ReportInterval":@8000})[key]; } - (BOOL)setProperty:(id)v forKey:(NSString *)k forService:(id)s { return YES; } - (id)copyEventMatching:(id)m forService:(id)s { return nil; } - (BOOL)setOutputEvent:(id)e forService:(id)s { return YES; } - (void)notification:(uint32_t)t withProperty:(id)p forService:(id)s {} @end static volatile sig_atomic_t stopping = 0; static void stop(int sig) { stopping = 1; } int main(void) { @autoreleasepool { signal(SIGTERM, stop); signal(SIGINT, stop); dlopen("/System/Library/PrivateFrameworks/HID.framework/HID", RTLD_NOW); void *lib = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_NOW); CFTypeRef (*event)(CFAllocatorRef,uint64_t,uint32_t,uint32_t,Boolean,uint32_t) = dlsym(lib, "IOHIDEventCreateKeyboardEvent"); id service = [[NSClassFromString(@"HIDVirtualEventService") alloc] init]; if (!event || !service) return 1; LodyButtonProperties *props = [LodyButtonProperties new]; ((void (*)(id,SEL,id))objc_msgSend)(service,sel_registerName("setDelegate:"),props); ((void (*)(id,SEL,id))objc_msgSend)(service,sel_registerName("setDispatchQueue:"),dispatch_queue_create("ai.lody.simulator.buttons", DISPATCH_QUEUE_SERIAL)); ((void (*)(id,SEL))objc_msgSend)(service,sel_registerName("activate")); if (!((uint64_t (*)(id,SEL))objc_msgSend)(service,sel_registerName("serviceID"))) return 1; usleep(300000); if (!stopping) { puts("ready"); fflush(stdout); } char line[64]; while (!stopping && fgets(line,sizeof(line),stdin)) { unsigned seq = 0, usage = 0, count = 1; char name[32], extra; if (sscanf(line,"%u %31s %c",&seq,name,&extra) != 2 || !seq) break; if (!strcmp(name,"home")) usage = 64; else if (!strcmp(name,"app-switcher")) { usage = 64; count = 2; } else if (!strcmp(name,"lock")) usage = 48; else break; BOOL ok = YES; for (unsigned i=0; i<count && !stopping; i++) { CFTypeRef down = event(kCFAllocatorDefault,mach_absolute_time(),12,usage,true,0); if (!down) { ok = NO; break; } BOOL sent = ((BOOL (*)(id,SEL,id))objc_msgSend)(service,sel_registerName("dispatchEvent:"),(__bridge id)down); CFRelease(down); usleep(100000); CFTypeRef up = event(kCFAllocatorDefault,mach_absolute_time(),12,usage,false,0); BOOL rel = up && ((BOOL (*)(id,SEL,id))objc_msgSend)(service,sel_registerName("dispatchEvent:"),(__bridge id)up); if (up) CFRelease(up); ok = ok && sent && rel; if (i+1<count) usleep(150000); } if (stopping) break; printf("%u %s\n",seq,ok ? "ok" : "error"); fflush(stdout); if (!ok) break; } ((void (*)(id,SEL))objc_msgSend)(service,sel_registerName("cancel")); return 0; } }"#;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IosDeviceControl {
    Button(String),
    RotateLeft,
    RotateRight,
    Shake,
    Text(String),
    Appearance(String),
    OpenUrl(String),
}

pub fn parse_device_control(raw: &Value) -> Result<IosDeviceControl, &'static str> {
    let obj = raw.as_object().ok_or("invalid control")?;
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .ok_or("missing kind")?;
    match kind {
        "button" => {
            if obj.len() != 2 {
                return Err("extra keys");
            }
            let button = obj
                .get("button")
                .and_then(Value::as_str)
                .ok_or("missing button")?;
            if !matches!(
                button,
                "home"
                    | "app-switcher"
                    | "lock"
                    | "volume-up"
                    | "volume-down"
                    | "action"
                    | "software-keyboard"
            ) {
                return Err("invalid button");
            }
            Ok(IosDeviceControl::Button(button.to_string()))
        }
        "rotate" => {
            if obj.len() != 2 {
                return Err("extra keys");
            }
            match obj.get("direction").and_then(Value::as_str) {
                Some("left") => Ok(IosDeviceControl::RotateLeft),
                Some("right") => Ok(IosDeviceControl::RotateRight),
                _ => Err("invalid direction"),
            }
        }
        "shake" => {
            if obj.len() != 1 {
                return Err("extra keys");
            }
            Ok(IosDeviceControl::Shake)
        }
        "text" => {
            if obj.len() != 2 {
                return Err("extra keys");
            }
            let text = obj
                .get("text")
                .and_then(Value::as_str)
                .ok_or("missing text")?;
            let len = text.encode_utf16().count();
            if len == 0 || len > 16_000 {
                return Err("invalid text length");
            }
            Ok(IosDeviceControl::Text(text.to_string()))
        }
        "appearance" => {
            if obj.len() != 2 {
                return Err("extra keys");
            }
            let app = obj
                .get("appearance")
                .and_then(Value::as_str)
                .ok_or("missing appearance")?;
            if !matches!(app, "light" | "dark") {
                return Err("invalid appearance");
            }
            Ok(IosDeviceControl::Appearance(app.to_string()))
        }
        "open-url" => {
            if obj.len() != 2 {
                return Err("extra keys");
            }
            let raw_url = obj
                .get("url")
                .and_then(Value::as_str)
                .ok_or("missing url")?;
            if raw_url.is_empty()
                || raw_url.len() > 8192
                || raw_url.bytes().any(|b| b <= 0x20 || b == 0x7f)
            {
                return Err("invalid url");
            }
            let parsed = url::Url::parse(raw_url).map_err(|_| "invalid url")?;
            if matches!(
                parsed.scheme(),
                "javascript" | "vbscript" | "data" | "file" | "blob" | "about"
            ) {
                return Err("disallowed url scheme");
            }
            Ok(IosDeviceControl::OpenUrl(raw_url.to_string()))
        }
        _ => Err("unknown control kind"),
    }
}

struct LiveGuestButtons {
    _dir: Option<TempDir>,
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    seq: u32,
}

impl Drop for LiveGuestButtons {
    fn drop(&mut self) {
        terminate_child_group(&mut self.child, Duration::from_secs(1));
    }
}

fn kill_pgid_now(pgid: i32) {
    if pgid <= 0 {
        return;
    }
    #[cfg(unix)]
    if let Some(pid) = rustix::process::Pid::from_raw(pgid)
        && rustix::process::kill_process_group(pid, rustix::process::Signal::KILL).is_err()
    {}
}

#[derive(Default)]
struct GuestButtonsState {
    live: Option<LiveGuestButtons>,
    failed: bool,
}

pub struct GuestButtonsHelper {
    udid: String,
    custom_executable: Option<std::path::PathBuf>,
    closed: AtomicBool,
    active_pgid: AtomicI32,
    state: Mutex<GuestButtonsState>,
}

impl GuestButtonsHelper {
    pub fn new(udid: String) -> Self {
        Self {
            udid,
            custom_executable: None,
            closed: AtomicBool::new(false),
            active_pgid: AtomicI32::new(0),
            state: Mutex::new(GuestButtonsState::default()),
        }
    }

    #[cfg(test)]
    pub fn with_executable_for_test(executable: std::path::PathBuf) -> Self {
        Self {
            udid: String::new(),
            custom_executable: Some(executable),
            closed: AtomicBool::new(false),
            active_pgid: AtomicI32::new(0),
            state: Mutex::new(GuestButtonsState::default()),
        }
    }

    pub fn prepare(&self) -> PortResult<()> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Simulator buttons unavailable.",
            ));
        }
        let mut guard = self.state.lock();
        if guard.failed || self.closed.load(Ordering::SeqCst) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Simulator buttons unavailable.",
            ));
        }
        if guard.live.is_some() {
            return Ok(());
        }
        match self.spawn_live() {
            Ok(live) => {
                guard.live = Some(live);
                Ok(())
            }
            Err(err) => {
                guard.failed = true;
                Err(err)
            }
        }
    }

    pub fn press(&self, button: &str) -> PortResult<()> {
        self.prepare()?;
        let mut guard = self.state.lock();
        if self.closed.load(Ordering::SeqCst) {
            self.active_pgid.store(0, Ordering::SeqCst);
            guard.live = None;
            guard.failed = true;
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Simulator buttons unavailable.",
            ));
        }
        let Some(live) = guard.live.as_mut() else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Simulator buttons unavailable.",
            ));
        };
        live.seq = live.seq.wrapping_add(1).max(1);
        let expected = format!("{} ok", live.seq);
        let cmd = format!("{} {button}\n", live.seq);
        let write_ok = live
            .stdin
            .write_all(cmd.as_bytes())
            .and_then(|()| live.stdin.flush());
        if write_ok.is_err() {
            self.active_pgid.store(0, Ordering::SeqCst);
            guard.live = None;
            guard.failed = true;
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Simulator buttons unavailable.",
            ));
        }
        let mut line = String::new();
        match live.stdout.read_line(&mut line) {
            Ok(n) if n > 0 && line.trim_end_matches(['\r', '\n']) == expected => Ok(()),
            _ => {
                self.active_pgid.store(0, Ordering::SeqCst);
                guard.live = None;
                guard.failed = true;
                Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "Simulator buttons unavailable.",
                ))
            }
        }
    }

    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let pgid = self.active_pgid.swap(0, Ordering::SeqCst);
        kill_pgid_now(pgid);
        let mut guard = self.state.lock();
        guard.failed = true;
        guard.live = None;
    }

    fn spawn_live(&self) -> PortResult<LiveGuestButtons> {
        let (dir, mut cmd) = if let Some(ref exe) = self.custom_executable {
            let mut cmd = Command::new(exe);
            cmd.stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            (None, cmd)
        } else {
            let dir = tempfile::Builder::new()
                .prefix("lody-simulator-buttons-")
                .tempdir()
                .map_err(|_| {
                    PortError::new(PortErrorKind::Unavailable, "Simulator buttons unavailable.")
                })?;
            let src = dir.path().join("buttons.m");
            let bin = dir.path().join("buttons");
            std::fs::write(&src, GUEST_BUTTONS_SOURCE).map_err(|_| {
                PortError::new(PortErrorKind::Unavailable, "Simulator buttons unavailable.")
            })?;
            let mut compile_cmd = Command::new("/usr/bin/xcrun");
            compile_cmd
                .args([
                    "--sdk",
                    "iphonesimulator",
                    "clang",
                    "-arch",
                    "arm64",
                    "-target",
                    "arm64-apple-ios17.0-simulator",
                    "-framework",
                    "Foundation",
                    "-fobjc-arc",
                    "-Wl,-adhoc_codesign",
                ])
                .arg(&src)
                .arg("-o")
                .arg(&bin)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            #[cfg(unix)]
            {
                use std::os::unix::process::CommandExt;
                compile_cmd.process_group(0);
            }
            let mut compile_child = compile_cmd.spawn().map_err(|_| {
                PortError::new(PortErrorKind::Unavailable, "Simulator buttons unavailable.")
            })?;
            let compile_pgid = compile_child.id() as i32;
            self.active_pgid.store(compile_pgid, Ordering::SeqCst);
            if self.closed.load(Ordering::SeqCst) {
                self.active_pgid.store(0, Ordering::SeqCst);
                terminate_child_group(&mut compile_child, Duration::from_secs(1));
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "Simulator buttons unavailable.",
                ));
            }
            let status = compile_child.wait();
            self.active_pgid.store(0, Ordering::SeqCst);
            if !matches!(status, Ok(s) if s.success()) || self.closed.load(Ordering::SeqCst) {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "Simulator buttons unavailable.",
                ));
            }

            let mut cmd = Command::new("/usr/bin/xcrun");
            cmd.args(["simctl", "spawn", &self.udid])
                .arg(&bin)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            (Some(dir), cmd)
        };

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        let mut child = cmd.spawn().map_err(|_| {
            PortError::new(PortErrorKind::Unavailable, "Simulator buttons unavailable.")
        })?;
        let pgid = child.id() as i32;
        self.active_pgid.store(pgid, Ordering::SeqCst);
        if self.closed.load(Ordering::SeqCst) {
            self.active_pgid.store(0, Ordering::SeqCst);
            terminate_child_group(&mut child, Duration::from_secs(1));
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Simulator buttons unavailable.",
            ));
        }
        let stdin = child.stdin.take().ok_or_else(|| {
            self.active_pgid.store(0, Ordering::SeqCst);
            terminate_child_group(&mut child, Duration::from_secs(1));
            PortError::new(PortErrorKind::Unavailable, "Simulator buttons unavailable.")
        })?;
        let stdout_raw = child.stdout.take().ok_or_else(|| {
            self.active_pgid.store(0, Ordering::SeqCst);
            terminate_child_group(&mut child, Duration::from_secs(1));
            PortError::new(PortErrorKind::Unavailable, "Simulator buttons unavailable.")
        })?;
        let mut stdout = BufReader::new(stdout_raw);
        let mut line = String::new();
        let ready = matches!(stdout.read_line(&mut line), Ok(n) if n > 0 && line.trim_end_matches(['\r', '\n']) == "ready");
        if !ready || self.closed.load(Ordering::SeqCst) {
            self.active_pgid.store(0, Ordering::SeqCst);
            terminate_child_group(&mut child, Duration::from_secs(1));
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Simulator buttons unavailable.",
            ));
        }
        Ok(LiveGuestButtons {
            _dir: dir,
            child,
            stdin,
            stdout,
            seq: 0,
        })
    }
}

pub struct SimulatorControls {
    udid: String,
    port: u16,
    software_keyboard: bool,
    orient: AtomicUsize,
    guest_buttons: std::sync::Arc<GuestButtonsHelper>,
    guest_button_timeout: Duration,
    client: reqwest::Client,
}

impl SimulatorControls {
    pub fn new(udid: String, port: u16, software_keyboard: bool) -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_default();
        Self {
            guest_buttons: std::sync::Arc::new(GuestButtonsHelper::new(udid.clone())),
            guest_button_timeout: Duration::from_secs(10),
            udid,
            port,
            software_keyboard,
            orient: AtomicUsize::new(0),
            client,
        }
    }

    #[cfg(test)]
    pub fn new_with_guest_buttons_for_test(
        executable: std::path::PathBuf,
        guest_button_timeout: Duration,
    ) -> Self {
        Self {
            udid: String::new(),
            port: 0,
            software_keyboard: false,
            orient: AtomicUsize::new(0),
            guest_buttons: std::sync::Arc::new(GuestButtonsHelper::with_executable_for_test(
                executable,
            )),
            guest_button_timeout,
            client: reqwest::Client::new(),
        }
    }

    #[cfg(test)]
    pub fn prepare_guest_buttons_for_test(&self) -> PortResult<()> {
        self.guest_buttons.prepare()
    }

    pub fn rotation(&self) -> u16 {
        match self.orient.load(Ordering::Relaxed) % 4 {
            1 => 90,
            2 => 180,
            3 => 270,
            _ => 0,
        }
    }

    pub fn close(&self) {
        self.guest_buttons.close();
    }

    async fn post_baguette(&self, route: &str, body: Option<Value>) -> PortResult<()> {
        let url = format!(
            "http://127.0.0.1:{}/simulators/{}/{route}",
            self.port, self.udid
        );
        let mut req = self.client.post(url);
        if let Some(payload) = body {
            req = req.json(&payload);
        }
        let res = req
            .send()
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "Simulator control failed."))?;
        if !res.status().is_success() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Simulator control failed.",
            ));
        }
        let parsed: Value = res
            .json()
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "Simulator control failed."))?;
        if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Simulator control failed.",
            ));
        }
        Ok(())
    }

    pub async fn initialize(&self) -> PortResult<()> {
        if self.software_keyboard {
            let udid = self.udid.clone();
            let gb = std::sync::Arc::clone(&self.guest_buttons);
            let timeout = self.guest_button_timeout;
            lody_task_scope::spawn_named("runtime.ios_sim_control", async move {
                drop(
                    tokio::task::spawn_blocking(move || {
                        run_xcrun(&[
                            "simctl",
                            "spawn",
                            &udid,
                            "defaults",
                            "write",
                            "com.apple.Preferences",
                            "AutomaticMinimizationEnabled",
                            "-bool",
                            "false",
                        ]);
                        run_xcrun(&[
                            "simctl",
                            "spawn",
                            &udid,
                            "notifyutil",
                            "-p",
                            "com.apple.keyboard.preferences.changed",
                        ]);
                    })
                    .await,
                );
                let gb_prep = std::sync::Arc::clone(&gb);
                let prep = tokio::task::spawn_blocking(move || gb_prep.prepare());
                if tokio::time::timeout(timeout, prep).await.is_err() {
                    drop(tokio::task::spawn_blocking(move || gb.close()).await);
                }
            });
        }
        self.post_baguette("orientation?value=portrait", None)
            .await?;
        self.orient.store(0, Ordering::Relaxed);
        Ok(())
    }

    pub async fn execute(&self, control: IosDeviceControl) -> PortResult<()> {
        match control {
            IosDeviceControl::Button(button) => {
                if button == "software-keyboard" && !self.software_keyboard {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "Simulator keyboard unavailable.",
                    ));
                }
                if matches!(button.as_str(), "home" | "app-switcher" | "lock") {
                    let gb = std::sync::Arc::clone(&self.guest_buttons);
                    let btn = button.clone();
                    let fut = tokio::task::spawn_blocking(move || gb.press(&btn));
                    return match tokio::time::timeout(self.guest_button_timeout, fut).await {
                        Ok(Ok(res)) => res,
                        Ok(Err(_)) => Err(PortError::new(
                            PortErrorKind::Unavailable,
                            "Simulator control failed.",
                        )),
                        Err(_) => {
                            let gb_close = std::sync::Arc::clone(&self.guest_buttons);
                            drop(tokio::task::spawn_blocking(move || gb_close.close()).await);
                            Err(PortError::new(
                                PortErrorKind::Unavailable,
                                "Simulator control failed.",
                            ))
                        }
                    };
                }
                let duration = if button == "action" { 1 } else { 0 };
                self.post_baguette(
                    "input",
                    Some(json!({ "type": "button", "button": button, "duration": duration })),
                )
                .await
            }
            IosDeviceControl::RotateLeft => {
                let next = (self.orient.load(Ordering::Relaxed) + 3) % 4;
                self.post_baguette(&format!("orientation?value={}", ORIENTS[next]), None)
                    .await?;
                self.orient.store(next, Ordering::Relaxed);
                Ok(())
            }
            IosDeviceControl::RotateRight => {
                let next = (self.orient.load(Ordering::Relaxed) + 1) % 4;
                self.post_baguette(&format!("orientation?value={}", ORIENTS[next]), None)
                    .await?;
                self.orient.store(next, Ordering::Relaxed);
                Ok(())
            }
            IosDeviceControl::Text(text) => {
                let udid = self.udid.clone();
                let copy_ok = tokio::task::spawn_blocking(move || {
                    run_xcrun_stdin(
                        &[
                            "devicectl",
                            "device",
                            "pasteboard",
                            "copy",
                            "--device",
                            &udid,
                        ],
                        &text,
                    ) || run_xcrun_stdin(&["simctl", "pbcopy", &udid], &text)
                })
                .await
                .unwrap_or(false);
                if !copy_ok {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "Simulator control failed.",
                    ));
                }
                self.post_baguette(
                    "input",
                    Some(json!({
                        "type": "key",
                        "code": "KeyV",
                        "modifiers": ["command"],
                        "duration": 0
                    })),
                )
                .await
            }
            IosDeviceControl::Shake => {
                let udid = self.udid.clone();
                let ok = tokio::task::spawn_blocking(move || {
                    run_xcrun(&[
                        "simctl",
                        "spawn",
                        &udid,
                        "notifyutil",
                        "-p",
                        "com.apple.UIKit.SimulatorShake",
                    ])
                })
                .await
                .unwrap_or(false);
                if !ok {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "Simulator control failed.",
                    ));
                }
                Ok(())
            }
            IosDeviceControl::Appearance(appearance) => {
                let udid = self.udid.clone();
                let ok = tokio::task::spawn_blocking(move || {
                    run_xcrun(&["simctl", "ui", &udid, "appearance", &appearance])
                })
                .await
                .unwrap_or(false);
                if !ok {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "Simulator control failed.",
                    ));
                }
                Ok(())
            }
            IosDeviceControl::OpenUrl(url) => {
                let udid = self.udid.clone();
                let ok = tokio::task::spawn_blocking(move || {
                    run_xcrun(&["simctl", "openurl", &udid, &url])
                })
                .await
                .unwrap_or(false);
                if !ok {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "Simulator control failed.",
                    ));
                }
                Ok(())
            }
        }
    }
}

fn run_xcrun(args: &[&str]) -> bool {
    Command::new("/usr/bin/xcrun")
        .args(args)
        .env("LANG", "en_US.UTF-8")
        .env("LC_ALL", "en_US.UTF-8")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

fn run_xcrun_stdin(args: &[&str], input: &str) -> bool {
    let Ok(mut child) = Command::new("/usr/bin/xcrun")
        .args(args)
        .env("LANG", "en_US.UTF-8")
        .env("LC_ALL", "en_US.UTF-8")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    if let Some(mut stdin) = child.stdin.take() {
        drop(stdin.write_all(input.as_bytes()));
    }
    child.wait().is_ok_and(|s| s.success())
}
