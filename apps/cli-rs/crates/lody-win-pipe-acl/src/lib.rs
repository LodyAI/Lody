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

#[cfg(windows)]
#[allow(unsafe_code)]
mod win32_acl {
    use super::{build_owner_only_sddl, validate_pipe_name};
    use core::ffi::c_void;
    use std::io;
    use std::mem::size_of;
    use std::ptr;
    use tokio::net::windows::named_pipe::{NamedPipeServer, PipeMode, ServerOptions};
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_INSUFFICIENT_BUFFER, HANDLE, HLOCAL, INVALID_HANDLE_VALUE, LocalFree,
    };
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::{
        GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
        TokenUser,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    struct HandleGuard(HANDLE);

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

    pub fn create_owner_only_named_pipe_impl(
        pipe_name: &str,
        first_instance: bool,
    ) -> io::Result<NamedPipeServer> {
        let valid_name = validate_pipe_name(pipe_name)?;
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
        let sd_guard = LocalFreeGuard(sd_ptr);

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
}

/// Creates a Windows Named Pipe instance secured by `D:P(A;;GA;;;<USER_SID>)(A;;GA;;;SY)`
/// with `PipeMode::Byte` and `reject_remote_clients(true)`.
#[cfg(windows)]
pub fn create_owner_only_named_pipe(
    pipe_name: &str,
    first_instance: bool,
) -> io::Result<tokio::net::windows::named_pipe::NamedPipeServer> {
    win32_acl::create_owner_only_named_pipe_impl(pipe_name, first_instance)
}

/// Non-Windows no-op stub returning `ErrorKind::Unsupported` with zero `unsafe`.
#[cfg(not(windows))]
pub fn create_owner_only_named_pipe(pipe_name: &str, _first_instance: bool) -> io::Result<()> {
    let _valid = validate_pipe_name(pipe_name)?;
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "Windows Named Pipes are only supported on Windows",
    ))
}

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
}
