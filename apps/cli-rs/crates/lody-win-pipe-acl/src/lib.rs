#![cfg_attr(not(windows), forbid(unsafe_code))]
#![cfg_attr(windows, deny(unsafe_code))]

//! Minimal Win32 SDDL owner-only Named Pipe ACL wrapper.
//!
//! Restricts `CreateNamedPipeW` DACLs to `D:P(A;;GA;;;<USER_SID>)(A;;GA;;;SY)`
//! (protected DACL granting Generic All exclusively to the current process user
//! SID and `SYSTEM`) while exposing a 100% safe API and an empty `unsafe`-free
//! stub on non-Windows targets.

use std::io;

/// Canonical protected DACL template applied to owner-only Windows Named Pipes.
pub const OWNER_SDDL_POLICY_TEMPLATE: &str = "D:P(A;;GA;;;<USER_SID>)(A;;GA;;;SY)";

/// Validates a Windows SID string (`S-<rev>-...`) and rejects SDDL metacharacters.
pub fn validate_sid_string(user_sid: &str) -> io::Result<&str> {
    let trimmed = user_sid.trim();
    let Some(rest) = trimmed.strip_prefix("S-") else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Windows user SID must start with 'S-'",
        ));
    };
    if rest.is_empty()
        || rest.starts_with('-')
        || rest.ends_with('-')
        || rest.contains("--")
        || !rest.contains('-')
        || !rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Windows user SID contains invalid characters for SDDL",
        ));
    }
    Ok(trimmed)
}

/// Formats the protected owner-only SDDL policy `D:P(A;;GA;;;<USER_SID>)(A;;GA;;;SY)`.
pub fn build_owner_only_sddl(user_sid: &str) -> io::Result<String> {
    let valid_sid = validate_sid_string(user_sid)?;
    Ok(format!("D:P(A;;GA;;;{valid_sid})(A;;GA;;;SY)"))
}

/// Validates a Windows Named Pipe path/name before passing it to Win32 APIs.
pub fn validate_pipe_name(pipe_name: &str) -> io::Result<&str> {
    let trimmed = pipe_name.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Windows Named Pipe name must be non-empty and free of NUL bytes",
        ));
    }
    Ok(trimmed)
}

/// Formats a Windows `CreateProcessW` command line using standard `CommandLineToArgvW` quoting.
#[cfg(any(windows, test))]
fn append_quoted_windows_arg_u16(out: &mut Vec<u16>, arg: &[u16]) {
    let needs_quotes = arg.is_empty()
        || arg
            .iter()
            .any(|&c| c == b' ' as u16 || c == b'\t' as u16 || c == b'"' as u16);
    if !needs_quotes {
        out.extend_from_slice(arg);
        return;
    }
    out.push(b'"' as u16);
    let mut backslashes = 0usize;
    for &unit in arg {
        if unit == b'\\' as u16 {
            backslashes += 1;
        } else if unit == b'"' as u16 {
            for _ in 0..backslashes * 2 + 1 {
                out.push(b'\\' as u16);
            }
            backslashes = 0;
            out.push(b'"' as u16);
        } else {
            for _ in 0..backslashes {
                out.push(b'\\' as u16);
            }
            backslashes = 0;
            out.push(unit);
        }
    }
    for _ in 0..backslashes * 2 {
        out.push(b'\\' as u16);
    }
    out.push(b'"' as u16);
}

#[cfg(any(windows, test))]
fn build_windows_command_line_u16(exe_wide: &[u16], args: &[&str]) -> io::Result<Vec<u16>> {
    if exe_wide.is_empty() || exe_wide.contains(&0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Windows executable path must be non-empty and free of NUL units",
        ));
    }
    let mut out = Vec::with_capacity(exe_wide.len() + 32);
    append_quoted_windows_arg_u16(&mut out, exe_wide);
    for arg in args {
        if arg.contains('\0') {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Windows command line argument cannot contain NUL bytes",
            ));
        }
        out.push(b' ' as u16);
        let arg_wide: Vec<u16> = arg.encode_utf16().collect();
        append_quoted_windows_arg_u16(&mut out, &arg_wide);
    }
    out.push(0);
    Ok(out)
}

#[cfg(windows)]
#[allow(unsafe_code)]
mod win32_acl {
    use super::{build_owner_only_sddl, build_windows_command_line_u16, validate_pipe_name};
    use core::ffi::c_void;
    use std::io;
    use std::mem::size_of;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsRawHandle, BorrowedHandle};
    use std::path::Path;
    use std::ptr;
    use std::time::Duration;
    use tokio::net::windows::named_pipe::{NamedPipeServer, PipeMode, ServerOptions};
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_ACCESS_DENIED, ERROR_INSUFFICIENT_BUFFER, HANDLE, HANDLE_FLAG_INHERIT,
        HLOCAL, INVALID_HANDLE_VALUE, LocalFree, STILL_ACTIVE, SetHandleInformation, WAIT_OBJECT_0,
        WAIT_TIMEOUT,
    };
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::{
        GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
        TokenUser,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    };
    use windows_sys::Win32::System::Threading::{
        CREATE_NEW_PROCESS_GROUP, CreateProcessW, DETACHED_PROCESS, DeleteProcThreadAttributeList,
        EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcess, GetExitCodeProcess,
        InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST, OpenProcess,
        OpenProcessToken, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROCESS_INFORMATION,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, STARTF_USESTDHANDLES,
        STARTUPINFOEXW, UpdateProcThreadAttribute, WaitForSingleObject,
    };

    struct HandleGuard(HANDLE);

    // SAFETY: Win32 kernel process/job/token handles are thread-safe to transfer and
    // close across threads; `HandleGuard` exclusively owns the underlying handle.
    unsafe impl Send for HandleGuard {}
    // SAFETY: `AssignProcessToJobObject` and wait/query syscalls on an immutable handle are
    // kernel-synchronized and safe across shared references while `HandleGuard` stays alive.
    unsafe impl Sync for HandleGuard {}

    pub(super) struct JobHandle(HandleGuard);

    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                // SAFETY: `self.0` is an owned Win32 HANDLE obtained from `OpenProcessToken`.
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    struct LocalFreeGuard(*mut c_void);

    impl LocalFreeGuard {
        fn as_ptr(&self) -> *mut c_void {
            self.0
        }
    }

    impl Drop for LocalFreeGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` was allocated by Win32 `ConvertSidToStringSidW` or
                // `ConvertStringSecurityDescriptorToSecurityDescriptorW` and must be freed via `LocalFree`.
                unsafe {
                    LocalFree(self.0 as HLOCAL);
                }
            }
        }
    }

    fn current_process_user_sid() -> io::Result<String> {
        let mut token_raw: HANDLE = ptr::null_mut();
        // SAFETY: `GetCurrentProcess()` returns a pseudo-handle; `token_raw` receives the owned handle.
        let opened = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token_raw) };
        if opened == 0 {
            return Err(io::Error::last_os_error());
        }
        let token = HandleGuard(token_raw);

        let mut needed: u32 = 0;
        // SAFETY: Querying required buffer length with null buffer and zero length.
        let probe_ok =
            unsafe { GetTokenInformation(token.0, TokenUser, ptr::null_mut(), 0, &mut needed) };
        if probe_ok != 0 {
            return Err(io::Error::other(
                "GetTokenInformation zero-byte probe succeeded unexpectedly",
            ));
        }
        let err = io::Error::last_os_error();
        if err.raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32) || needed == 0 {
            return Err(err);
        }

        let word_len = (needed as usize).div_ceil(size_of::<usize>());
        let mut aligned_buf = vec![0usize; word_len];
        let buf_bytes = u32::try_from(aligned_buf.len().saturating_mul(size_of::<usize>()))
            .map_err(|_| io::Error::other("TokenUser buffer size overflow"))?;

        // SAFETY: `aligned_buf` is pointer-aligned and at least `needed` bytes long.
        let info_ok = unsafe {
            GetTokenInformation(
                token.0,
                TokenUser,
                aligned_buf.as_mut_ptr().cast(),
                buf_bytes,
                &mut needed,
            )
        };
        if info_ok == 0 {
            return Err(io::Error::last_os_error());
        }

        // SAFETY: `GetTokenInformation(TokenUser)` initializes `TOKEN_USER` at the start of `aligned_buf`.
        let token_user = unsafe { &*aligned_buf.as_ptr().cast::<TOKEN_USER>() };
        let mut sid_wstr: *mut u16 = ptr::null_mut();
        // SAFETY: `token_user.User.Sid` points into `aligned_buf`; Win32 allocates `sid_wstr` via `LocalAlloc`.
        let conv_ok = unsafe { ConvertSidToStringSidW(token_user.User.Sid, &mut sid_wstr) };
        if conv_ok == 0 || sid_wstr.is_null() {
            return Err(io::Error::last_os_error());
        }
        let sid_guard = LocalFreeGuard(sid_wstr.cast());

        let mut len = 0usize;
        // SAFETY: `ConvertSidToStringSidW` guarantees a NUL-terminated UTF-16 string; bound scan defensively.
        while len < 512 && unsafe { *sid_wstr.add(len) } != 0 {
            len += 1;
        }
        if len == 512 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "SID returned by ConvertSidToStringSidW exceeds 512 UTF-16 code units without NUL terminator",
            ));
        }
        // SAFETY: `sid_wstr` is valid for `len` `u16` code units while `sid_guard` is alive.
        let wide_slice = unsafe { core::slice::from_raw_parts(sid_wstr, len) };
        let result = String::from_utf16(wide_slice).map_err(|e| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("invalid UTF-16 SID returned by ConvertSidToStringSidW: {e}"),
            )
        });
        drop(sid_guard);
        result
    }

    fn owner_descriptor() -> io::Result<LocalFreeGuard> {
        let user_sid = current_process_user_sid()?;
        let sddl = build_owner_only_sddl(&user_sid)?;
        let sddl_wide: Vec<u16> = sddl.encode_utf16().chain(core::iter::once(0)).collect();

        let mut sd_ptr: PSECURITY_DESCRIPTOR = ptr::null_mut();
        // SAFETY: `sddl_wide` is NUL-terminated UTF-16; Win32 allocates `sd_ptr` via `LocalAlloc`.
        let sd_ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl_wide.as_ptr(),
                SDDL_REVISION_1,
                &mut sd_ptr,
                ptr::null_mut(),
            )
        };
        if sd_ok == 0 || sd_ptr.is_null() {
            return Err(io::Error::last_os_error());
        }
        Ok(LocalFreeGuard(sd_ptr))
    }

    /// New entries receive the same protected user + SYSTEM DACL as our pipes.
    pub fn create_private_entry(path: &Path, directory: bool) -> io::Result<Option<std::fs::File>> {
        use std::os::windows::io::FromRawHandle;
        use windows_sys::Win32::Foundation::GENERIC_WRITE;
        use windows_sys::Win32::Storage::FileSystem::{
            CREATE_NEW, CreateDirectoryW, CreateFileW, FILE_ATTRIBUTE_NORMAL,
        };
        let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        if wide.contains(&0) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        wide.push(0);
        let descriptor = owner_descriptor()?;
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.as_ptr(),
            bInheritHandle: 0,
        };
        if directory {
            // SAFETY: path is terminated and descriptor outlives the synchronous call.
            if unsafe { CreateDirectoryW(wide.as_ptr(), &attributes) } == 0 {
                return Err(io::Error::last_os_error());
            }
            return Ok(None);
        }
        // SAFETY: path and descriptor stay alive, CREATE_NEW refuses existing files.
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_WRITE,
                0,
                &attributes,
                CREATE_NEW,
                FILE_ATTRIBUTE_NORMAL,
                ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the returned file takes sole ownership of the fresh handle.
        Ok(Some(unsafe { std::fs::File::from_raw_handle(handle) }))
    }

    /// Bind the encrypted record to this logon and the exact MCP credential slot.
    pub fn protect_mcp_record(bytes: &[u8], slot: &str, encrypt: bool) -> io::Result<Vec<u8>> {
        use windows_sys::Win32::Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        };
        fn blob(bytes: &[u8]) -> io::Result<CRYPT_INTEGER_BLOB> {
            Ok(CRYPT_INTEGER_BLOB {
                cbData: u32::try_from(bytes.len()).map_err(|_| io::ErrorKind::InvalidInput)?,
                pbData: bytes.as_ptr().cast_mut(),
            })
        }
        let input = blob(bytes)?;
        let entropy = blob(slot.as_bytes())?;
        let mut output = CRYPT_INTEGER_BLOB::default();
        // SAFETY: DPAPI treats the input and extra entropy buffers as read-only.
        // No machine flag, user interaction, or returned description is requested.
        let ok = unsafe {
            if encrypt {
                CryptProtectData(
                    &input,
                    ptr::null(),
                    &entropy,
                    ptr::null(),
                    ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            } else {
                CryptUnprotectData(
                    &input,
                    ptr::null_mut(),
                    &entropy,
                    ptr::null(),
                    ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            }
        };
        if ok == 0 || output.pbData.is_null() {
            return Err(io::Error::last_os_error());
        }
        let _guard = LocalFreeGuard(output.pbData.cast());
        // SAFETY: DPAPI returned cbData initialized bytes in a private LocalAlloc buffer.
        let result =
            unsafe { std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize) };
        let copy = result.to_vec();
        for byte in result {
            // SAFETY: each byte belongs to the live output buffer until _guard drops.
            unsafe { ptr::write_volatile(byte, 0) };
        }
        Ok(copy)
    }
    pub fn create_owner_only_named_pipe_impl(
        pipe_name: &str,
        first_instance: bool,
    ) -> io::Result<NamedPipeServer> {
        let valid_name = validate_pipe_name(pipe_name)?;
        let sd_guard = owner_descriptor()?;
        let mut sa = SECURITY_ATTRIBUTES {
            nLength: u32::try_from(size_of::<SECURITY_ATTRIBUTES>())
                .map_err(|_| io::Error::other("SECURITY_ATTRIBUTES size overflow"))?,
            lpSecurityDescriptor: sd_guard.as_ptr(),
            bInheritHandle: 0,
        };

        let mut opts = ServerOptions::new();
        opts.pipe_mode(PipeMode::Byte);
        opts.first_pipe_instance(first_instance);
        opts.reject_remote_clients(true);

        // SAFETY: `sa` is initialized on the stack and `sd_guard` keeps `lpSecurityDescriptor`
        // valid throughout the synchronous `CreateNamedPipeW` call inside Tokio.
        unsafe {
            opts.create_with_security_attributes_raw(
                valid_name,
                (&mut sa as *mut SECURITY_ATTRIBUTES).cast(),
            )
        }
    }

    pub(super) fn create_kill_on_close_job_impl() -> io::Result<JobHandle> {
        // SAFETY: Null security attributes and null name create a private anonymous Job Object.
        let raw_job = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        if raw_job.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = HandleGuard(raw_job);

        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let info_len = u32::try_from(size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>())
            .map_err(|_| io::Error::other("JOBOBJECT_EXTENDED_LIMIT_INFORMATION size overflow"))?;

        // SAFETY: `job.0` is an owned Job Object handle and `info` is stack-allocated with `info_len`.
        let ok = unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                info_len,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }

        Ok(JobHandle(job))
    }

    pub(super) fn assign_process_to_job_impl(
        job: &JobHandle,
        process: BorrowedHandle<'_>,
    ) -> io::Result<()> {
        // SAFETY: `job.0.0` is a valid Job Object handle and `process` is a live borrowed process handle.
        let ok = unsafe { AssignProcessToJobObject(job.0.0, process.as_raw_handle() as HANDLE) };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    fn process_handle_is_alive(handle: HANDLE) -> bool {
        // SAFETY: `handle` is an open process handle with `SYNCHRONIZE` and query rights.
        let wait_res = unsafe { WaitForSingleObject(handle, 0) };
        if wait_res == WAIT_OBJECT_0 {
            return false;
        }
        if wait_res == WAIT_TIMEOUT {
            return true;
        }
        let mut exit_code: u32 = 0;
        // SAFETY: `exit_code` is a valid out pointer and `handle` has query rights.
        let ok = unsafe { GetExitCodeProcess(handle, &mut exit_code) };
        ok != 0 && exit_code == STILL_ACTIVE as u32
    }

    pub(super) fn is_process_alive_impl(pid: u32) -> bool {
        if pid == 0 {
            return false;
        }
        // SAFETY: `OpenProcess` takes plain integer flags and PID; null return is checked below.
        let handle = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        if !handle.is_null() {
            let guard = HandleGuard(handle);
            return process_handle_is_alive(guard.0);
        }

        let err = io::Error::last_os_error();
        if err.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) {
            // SAFETY: Retry without `SYNCHRONIZE` for restricted processes.
            let query_handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
            if !query_handle.is_null() {
                let guard = HandleGuard(query_handle);
                let mut exit_code: u32 = 0;
                // SAFETY: `guard.0` has `PROCESS_QUERY_LIMITED_INFORMATION` and `exit_code` is valid.
                let ok = unsafe { GetExitCodeProcess(guard.0, &mut exit_code) };
                return ok != 0 && exit_code == STILL_ACTIVE as u32;
            }
            return io::Error::last_os_error().raw_os_error() == Some(ERROR_ACCESS_DENIED as i32);
        }
        false
    }

    pub(super) fn wait_for_process_exit_impl(pid: u32, timeout: Duration) -> bool {
        if pid == 0 {
            return true;
        }
        // SAFETY: `OpenProcess` with `SYNCHRONIZE` returns null if PID no longer exists.
        let handle = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        if !handle.is_null() {
            let guard = HandleGuard(handle);
            let ms = u32::try_from(timeout.as_millis()).unwrap_or(u32::MAX.saturating_sub(1));
            // SAFETY: `guard.0` is a valid process handle with `SYNCHRONIZE` and bounded `ms`.
            let wait_res = unsafe { WaitForSingleObject(guard.0, ms) };
            if wait_res == WAIT_OBJECT_0 {
                return true;
            }
            if wait_res == WAIT_TIMEOUT {
                return false;
            }
            return !process_handle_is_alive(guard.0);
        }

        if io::Error::last_os_error().raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) {
            let steps = u64::try_from(timeout.as_millis())
                .unwrap_or(40)
                .div_ceil(15)
                .max(1);
            for _ in 0..steps {
                if !is_process_alive_impl(pid) {
                    return true;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            return !is_process_alive_impl(pid);
        }

        // OpenProcess failed with ERROR_INVALID_PARAMETER (or similar): process is gone.
        true
    }

    struct ProcThreadAttrList {
        buf: Vec<usize>,
        initialized: bool,
    }

    impl ProcThreadAttrList {
        fn new_handle_list(handles: &mut [HANDLE]) -> io::Result<Self> {
            let mut size: usize = 0;
            // SAFETY: Size query with null list and `size = 0`; return value is expected to be `FALSE`.
            let probe_ok =
                unsafe { InitializeProcThreadAttributeList(ptr::null_mut(), 1, 0, &mut size) };
            if probe_ok != 0 {
                return Err(io::Error::other(
                    "InitializeProcThreadAttributeList zero-byte probe succeeded unexpectedly",
                ));
            }
            if size == 0 {
                return Err(io::Error::last_os_error());
            }
            let words = size.div_ceil(size_of::<usize>());
            let mut buf = vec![0usize; words];
            let lp_list = buf.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST;
            // SAFETY: `buf` is pointer-aligned and holds at least `size` bytes.
            let init_ok = unsafe { InitializeProcThreadAttributeList(lp_list, 1, 0, &mut size) };
            if init_ok == 0 {
                return Err(io::Error::last_os_error());
            }
            let mut guard = Self {
                buf,
                initialized: true,
            };
            let cb_size = handles.len().saturating_mul(size_of::<HANDLE>());
            // SAFETY: `guard.as_mut_ptr()` was initialized for 1 attribute and `handles` stays valid.
            let upd_ok = unsafe {
                UpdateProcThreadAttribute(
                    guard.as_mut_ptr(),
                    0,
                    PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                    handles.as_mut_ptr().cast(),
                    cb_size,
                    ptr::null_mut(),
                    ptr::null(),
                )
            };
            if upd_ok == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(guard)
        }

        fn as_mut_ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
            self.buf.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST
        }
    }

    impl Drop for ProcThreadAttrList {
        fn drop(&mut self) {
            if self.initialized {
                // SAFETY: `self.buf` contains an initialized attribute list.
                unsafe { DeleteProcThreadAttributeList(self.as_mut_ptr()) };
            }
        }
    }

    pub(super) fn spawn_detached_nul_stdio_impl(exe: &Path, args: &[&str]) -> io::Result<u32> {
        let exe_units: Vec<u16> = exe.as_os_str().encode_wide().collect();
        let mut cmdline_wide = build_windows_command_line_u16(&exe_units, args)?;
        let mut exe_wide = exe_units;
        exe_wide.push(0);

        let nul_in = std::fs::OpenOptions::new().read(true).open("NUL")?;
        let nul_out = std::fs::OpenOptions::new().write(true).open("NUL")?;
        let nul_err = std::fs::OpenOptions::new().write(true).open("NUL")?;
        let mut handles = [
            nul_in.as_raw_handle() as HANDLE,
            nul_out.as_raw_handle() as HANDLE,
            nul_err.as_raw_handle() as HANDLE,
        ];
        for &h in &handles {
            // SAFETY: Each `h` is an owned file handle to `NUL` alive across `CreateProcessW`.
            let ok = unsafe { SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
        }

        let mut attr_list = ProcThreadAttrList::new_handle_list(&mut handles)?;
        let mut si = STARTUPINFOEXW::default();
        si.StartupInfo.cb = u32::try_from(size_of::<STARTUPINFOEXW>())
            .map_err(|_| io::Error::other("STARTUPINFOEXW size overflow"))?;
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = handles[0];
        si.StartupInfo.hStdOutput = handles[1];
        si.StartupInfo.hStdError = handles[2];
        si.lpAttributeList = attr_list.as_mut_ptr();

        let mut pi = PROCESS_INFORMATION::default();
        // SAFETY: `exe_wide` and `cmdline_wide` are NUL-terminated UTF-16, `si` passes
        // `EXTENDED_STARTUPINFO_PRESENT`, and `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` limits inheritance
        // exclusively to the three `NUL` handles so parent pipes cannot leak.
        let created = unsafe {
            CreateProcessW(
                exe_wide.as_ptr(),
                cmdline_wide.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                1,
                DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | EXTENDED_STARTUPINFO_PRESENT,
                ptr::null(),
                ptr::null(),
                &si.StartupInfo,
                &mut pi,
            )
        };
        if created == 0 {
            return Err(io::Error::last_os_error());
        }
        let _proc_guard = HandleGuard(pi.hProcess);
        let _thread_guard = HandleGuard(pi.hThread);
        Ok(pi.dwProcessId)
    }
}

#[cfg(windows)]
pub use win32_acl::{create_private_entry, protect_mcp_record};

/// Creates a Windows Named Pipe instance secured by `D:P(A;;GA;;;<USER_SID>)(A;;GA;;;SY)`
/// with `PipeMode::Byte` and `reject_remote_clients(true)`.
#[cfg(windows)]
pub fn create_owner_only_named_pipe(
    pipe_name: &str,
    first_instance: bool,
) -> io::Result<tokio::net::windows::named_pipe::NamedPipeServer> {
    win32_acl::create_owner_only_named_pipe_impl(pipe_name, first_instance)
}

/// RAII handle for a Windows Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
///
/// Dropping this handle (or abnormal process termination) causes the OS to terminate all
/// processes assigned to the job and their descendants.
#[cfg(windows)]
pub struct JobObject {
    inner: win32_acl::JobHandle,
}

#[cfg(windows)]
impl JobObject {
    /// Creates an anonymous Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
    pub fn new_kill_on_close() -> io::Result<Self> {
        Ok(Self {
            inner: win32_acl::create_kill_on_close_job_impl()?,
        })
    }

    /// Assigns an owned child process handle to this Job Object.
    pub fn assign_process(
        &self,
        process: std::os::windows::io::BorrowedHandle<'_>,
    ) -> io::Result<()> {
        win32_acl::assign_process_to_job_impl(&self.inner, process)
    }

    /// Assigns an owned [`std::process::Child`] to this Job Object.
    pub fn assign_child(&self, child: &std::process::Child) -> io::Result<()> {
        use std::os::windows::io::AsHandle;
        win32_acl::assign_process_to_job_impl(&self.inner, child.as_handle())
    }
}

/// Checks whether a Windows process with `pid` is currently alive via `OpenProcess` +
/// `WaitForSingleObject` / `GetExitCodeProcess`.
#[cfg(windows)]
pub fn is_process_alive(pid: u32) -> bool {
    win32_acl::is_process_alive_impl(pid)
}

/// Waits up to `timeout` for `pid` to terminate, returning `true` once exited or absent.
#[cfg(windows)]
pub fn wait_for_process_exit(pid: u32, timeout: std::time::Duration) -> bool {
    win32_acl::wait_for_process_exit_impl(pid, timeout)
}

/// Spawns `exe` with `args` detached in a new process group, inheriting only fresh
/// `NUL` stdio handles via `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` so caller stdout/stderr
/// pipes close cleanly as soon as the spawning CLI exits.
#[cfg(windows)]
pub fn spawn_detached_nul_stdio(exe: &std::path::Path, args: &[&str]) -> io::Result<u32> {
    win32_acl::spawn_detached_nul_stdio_impl(exe, args)
}

/// Non-Windows no-op stubs with zero `unsafe`.
#[cfg(not(windows))]
mod non_windows {
    use super::validate_pipe_name;
    use std::io;
    use std::time::Duration;

    /// Non-Windows no-op stub returning `ErrorKind::Unsupported` with zero `unsafe`.
    pub fn create_owner_only_named_pipe(pipe_name: &str, _first_instance: bool) -> io::Result<()> {
        let _valid = validate_pipe_name(pipe_name)?;
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "Windows Named Pipes are only supported on Windows",
        ))
    }

    /// Non-Windows no-op stub for [`crate::JobObject`].
    #[derive(Debug, Default)]
    pub struct JobObject;

    impl JobObject {
        /// Non-Windows stub returning `ErrorKind::Unsupported`.
        pub fn new_kill_on_close() -> io::Result<Self> {
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "Windows Job Objects are only supported on Windows",
            ))
        }

        /// Non-Windows stub returning `ErrorKind::Unsupported`.
        pub fn assign_child(&self, _child: &std::process::Child) -> io::Result<()> {
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "Windows Job Objects are only supported on Windows",
            ))
        }
    }

    /// Non-Windows stub; Unix callers use native process checks.
    pub fn is_process_alive(_pid: u32) -> bool {
        false
    }

    /// Non-Windows stub; Unix callers use `std::process::Command`.
    pub fn wait_for_process_exit(_pid: u32, _timeout: Duration) -> bool {
        false
    }

    /// Non-Windows stub returning `ErrorKind::Unsupported`; Unix callers use `std::process::Command`.
    pub fn spawn_detached_nul_stdio(_exe: &std::path::Path, _args: &[&str]) -> io::Result<u32> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "Windows detached NUL spawn is only supported on Windows",
        ))
    }
}

#[cfg(not(windows))]
pub use non_windows::{
    JobObject, create_owner_only_named_pipe, is_process_alive, spawn_detached_nul_stdio,
    wait_for_process_exit,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_protected_owner_only_sddl_for_valid_user_sid() {
        let sddl = build_owner_only_sddl("S-1-5-21-3623811015-3361044348-30300820-1013")
            .expect("valid user SID");
        assert_eq!(
            sddl,
            "D:P(A;;GA;;;S-1-5-21-3623811015-3361044348-30300820-1013)(A;;GA;;;SY)"
        );
        assert!(sddl.starts_with("D:P("));
        assert!(sddl.ends_with("(A;;GA;;;SY)"));
        assert!(!sddl.contains("WD"));
        assert!(!sddl.contains("AU"));
    }

    #[test]
    fn rejects_malformed_or_sddl_injectable_sids() {
        for bad in [
            "",
            "   ",
            "OW",
            "WD",
            "S-1",
            "S-1-",
            "S--1-5",
            "S-1-5-18)(A;;GA;;;WD",
            "S-1-5-18;SY",
            "S-1-5-18\0",
            "S-1-5-18 extra",
        ] {
            assert!(
                build_owner_only_sddl(bad).is_err(),
                "expected SID '{bad}' to be rejected"
            );
        }
    }

    #[test]
    fn validates_pipe_name_and_non_windows_stub_returns_unsupported() {
        assert!(validate_pipe_name("").is_err());
        assert!(validate_pipe_name("   ").is_err());
        assert!(validate_pipe_name("\\\\.\\pipe\\bad\0name").is_err());
        assert_eq!(
            validate_pipe_name(r"\\.\pipe\lody-app-server-1").expect("valid pipe name"),
            r"\\.\pipe\lody-app-server-1"
        );

        #[cfg(not(windows))]
        {
            let err = create_owner_only_named_pipe(r"\\.\pipe\lody-test", true)
                .expect_err("non-Windows returns Unsupported");
            assert_eq!(err.kind(), io::ErrorKind::Unsupported);
        }
    }

    #[test]
    fn builds_windows_command_line_with_command_line_to_argv_quoting() {
        let exe: Vec<u16> = r"C:\Program Files\Lody\lody.exe".encode_utf16().collect();
        let wide = build_windows_command_line_u16(&exe, &["daemon", "run", r#"a "b"\c\"#])
            .expect("quote command line");
        assert_eq!(wide.last().copied(), Some(0));
        let rendered = String::from_utf16(&wide[..wide.len() - 1]).expect("utf16");
        assert_eq!(
            rendered,
            r#""C:\Program Files\Lody\lody.exe" daemon run "a \"b\"\c\\""#
        );
        assert!(build_windows_command_line_u16(&[], &[]).is_err());
        assert!(build_windows_command_line_u16(&exe, &["bad\0arg"]).is_err());
    }
}
