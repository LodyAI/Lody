#[cfg(windows)]
mod imp {
    use std::collections::VecDeque;
    use std::io;
    use std::time::Duration;
    use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient, NamedPipeServer};

    const STANDBY_PIPE_INSTANCES: usize = 2;
    const PIPE_BUSY_MAX_RETRIES: usize = 80;
    const PIPE_BUSY_RETRY_DELAY: Duration = Duration::from_millis(25);
    const ERROR_PIPE_BUSY_CODE: i32 = 231;
    const ERROR_NO_DATA_CODE: i32 = 232;
    const ERROR_PIPE_NOT_CONNECTED_CODE: i32 = 233;

    fn is_transient_pipe_connect_error(err: &io::Error) -> bool {
        matches!(
            err.kind(),
            io::ErrorKind::BrokenPipe
                | io::ErrorKind::ConnectionAborted
                | io::ErrorKind::ConnectionReset
                | io::ErrorKind::Interrupted
        ) || matches!(
            err.raw_os_error(),
            Some(ERROR_NO_DATA_CODE | ERROR_PIPE_NOT_CONNECTED_CODE)
        )
    }

    pub(crate) fn normalize_pipe_name(raw: &str) -> &str {
        let trimmed = raw.trim();
        trimmed.strip_prefix("pipe://").unwrap_or(trimmed)
    }

    /// Multi-instance Windows Named Pipe acceptor backed by `lody-win-pipe-acl`
    /// owner-only SDDL (`D:P(A;;GA;;;<USER_SID>)(A;;GA;;;SY)`).
    pub(crate) struct NamedPipeListener {
        pipe_name: String,
        current: Option<NamedPipeServer>,
        standby: VecDeque<NamedPipeServer>,
    }

    impl NamedPipeListener {
        pub(crate) fn bind(pipe_name: &str) -> io::Result<Self> {
            let normalized = normalize_pipe_name(pipe_name);
            let first = lody_win_pipe_acl::create_owner_only_named_pipe(normalized, true)?;
            let mut standby = VecDeque::with_capacity(STANDBY_PIPE_INSTANCES);
            for _ in 0..STANDBY_PIPE_INSTANCES {
                match lody_win_pipe_acl::create_owner_only_named_pipe(normalized, false) {
                    Ok(inst) => standby.push_back(inst),
                    Err(err) => {
                        lody_telemetry::tracing::debug!(
                            pipe = normalized,
                            error = %err,
                            "failed to pre-spawn standby named pipe instance"
                        );
                    }
                }
            }
            Ok(Self {
                pipe_name: normalized.to_string(),
                current: Some(first),
                standby,
            })
        }

        fn next_instance(&mut self) -> io::Result<NamedPipeServer> {
            if let Some(ready) = self.standby.pop_front() {
                if let Ok(replenish) =
                    lody_win_pipe_acl::create_owner_only_named_pipe(&self.pipe_name, false)
                {
                    self.standby.push_back(replenish);
                }
                Ok(ready)
            } else {
                lody_win_pipe_acl::create_owner_only_named_pipe(&self.pipe_name, false)
            }
        }

        pub(crate) async fn accept_stream(&mut self) -> io::Result<NamedPipeServer> {
            loop {
                if self.current.is_none() {
                    self.current = Some(self.next_instance()?);
                }
                let connect_res = match self.current.as_ref() {
                    Some(active) => active.connect().await,
                    None => {
                        let next = self.next_instance()?;
                        self.current.insert(next).connect().await
                    }
                };
                match connect_res {
                    Ok(()) => {
                        let next = self.next_instance()?;
                        if let Some(connected) = self.current.replace(next) {
                            return Ok(connected);
                        }
                    }
                    Err(err) if is_transient_pipe_connect_error(&err) => {
                        lody_telemetry::tracing::debug!(
                            pipe = %self.pipe_name,
                            error = %err,
                            "transient named pipe connect error; rotating standby instance"
                        );
                        self.current = Some(self.next_instance()?);
                        tokio::time::sleep(PIPE_BUSY_RETRY_DELAY).await;
                    }
                    Err(err) => return Err(err),
                }
            }
        }
    }

    impl axum::serve::Listener for NamedPipeListener {
        type Io = NamedPipeServer;
        type Addr = ();

        async fn accept(&mut self) -> (Self::Io, Self::Addr) {
            loop {
                match self.accept_stream().await {
                    Ok(stream) => return (stream, ()),
                    Err(err) => {
                        lody_telemetry::tracing::warn!(
                            pipe = %self.pipe_name,
                            error = %err,
                            "named pipe HTTP listener accept error; backing off"
                        );
                        tokio::time::sleep(PIPE_BUSY_RETRY_DELAY).await;
                    }
                }
            }
        }

        fn local_addr(&self) -> io::Result<Self::Addr> {
            Ok(())
        }
    }

    /// Connects a Windows Named Pipe client stream with bounded `ERROR_PIPE_BUSY` retry.
    pub(crate) async fn connect_named_pipe_client(pipe_name: &str) -> io::Result<NamedPipeClient> {
        let normalized = normalize_pipe_name(pipe_name);
        for _ in 0..PIPE_BUSY_MAX_RETRIES {
            match ClientOptions::new().open(normalized) {
                Ok(client) => return Ok(client),
                Err(err) if err.raw_os_error() == Some(ERROR_PIPE_BUSY_CODE) => {
                    tokio::time::sleep(PIPE_BUSY_RETRY_DELAY).await;
                }
                Err(err) => return Err(err),
            }
        }
        Err(io::Error::new(
            io::ErrorKind::TimedOut,
            format!("timed out waiting for busy named pipe {normalized}"),
        ))
    }
}

#[cfg(windows)]
pub(crate) use imp::{NamedPipeListener, connect_named_pipe_client, normalize_pipe_name};
