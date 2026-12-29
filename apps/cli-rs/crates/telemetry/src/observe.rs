use std::fmt::Display;

pub trait ResultObserveExt<T, E> {
    fn warn_on_err(self, op: &'static str) -> Option<T>;
    fn debug_on_err(self, op: &'static str) -> Option<T>;
    fn log_warn_if_err(self, op: &'static str);
    fn log_debug_if_err(self, op: &'static str);
    fn log_trace_if_err(self, op: &'static str);
}

impl<T, E: Display> ResultObserveExt<T, E> for Result<T, E> {
    fn warn_on_err(self, op: &'static str) -> Option<T> {
        match self {
            Ok(value) => Some(value),
            Err(err) => {
                tracing::warn!(op = op, error = %err, "operation failed");
                None
            }
        }
    }

    fn debug_on_err(self, op: &'static str) -> Option<T> {
        match self {
            Ok(value) => Some(value),
            Err(err) => {
                tracing::debug!(op = op, error = %err, "operation failed");
                None
            }
        }
    }

    fn log_warn_if_err(self, op: &'static str) {
        if let Err(err) = self {
            tracing::warn!(op = op, error = %err, "operation failed");
        }
    }

    fn log_debug_if_err(self, op: &'static str) {
        if let Err(err) = self {
            tracing::debug!(op = op, error = %err, "operation failed");
        }
    }

    fn log_trace_if_err(self, op: &'static str) {
        if let Err(err) = self {
            tracing::trace!(op = op, error = %err, "operation failed");
        }
    }
}

pub trait ResultOpaqueObserveExt {
    fn log_warn_opaque(self, op: &'static str);
    fn log_debug_opaque(self, op: &'static str);
    fn log_trace_opaque(self, op: &'static str);
}

impl<T, E> ResultOpaqueObserveExt for Result<T, E> {
    fn log_warn_opaque(self, op: &'static str) {
        if self.is_err() {
            tracing::warn!(op = op, "operation failed");
        }
    }

    fn log_debug_opaque(self, op: &'static str) {
        if self.is_err() {
            tracing::debug!(op = op, "operation failed");
        }
    }

    fn log_trace_opaque(self, op: &'static str) {
        if self.is_err() {
            tracing::trace!(op = op, "operation failed");
        }
    }
}
