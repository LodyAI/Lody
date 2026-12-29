//! Private frames inside the process's own engine. Both device kinds share these checks.
use super::{FrameScope, Keyring, PrivateError};
use lody_ports::{PrivateFrame, PrivateFrameError};
use loro_e2ee_core::{content::ContentPurpose, protocol::ledger::LedgerView};

fn scope<'a>(frame: &'a PrivateFrame<'_>) -> FrameScope<'a> {
    let purpose = match (frame.resource.starts_with("doc:"), frame.snapshot) {
        (true, true) => ContentPurpose::DocSnapshot,
        (true, false) => ContentPurpose::DocUpdate,
        (false, _) => ContentPurpose::RoostUpdate,
    };
    FrameScope {
        genesis: frame.genesis,
        epoch: frame.epoch,
        resource: frame.resource,
        purpose,
    }
}

fn frame_error(error: PrivateError) -> PrivateFrameError {
    match error {
        PrivateError::MissingKey => PrivateFrameError::MissingKey,
        _ => PrivateFrameError::Rejected,
    }
}

impl Keyring {
    pub fn seal_frame(
        &self,
        view: &LedgerView,
        author: &[u8; 32],
        frame: &PrivateFrame<'_>,
        plaintext: &[u8],
    ) -> Result<Vec<u8>, PrivateFrameError> {
        if !view.content_permissions(author).0 {
            return Err(PrivateFrameError::Rejected);
        }
        self.authorize_author(view, author).map_err(frame_error)?;
        self.seal(scope(frame), frame.epoch_key, plaintext)
            .map_err(frame_error)
    }

    pub fn open_frame(
        &self,
        view: &LedgerView,
        author: &[u8; 32],
        frame: &PrivateFrame<'_>,
        sealed: &[u8],
    ) -> Result<Vec<u8>, PrivateFrameError> {
        // A device admitted after `view` was read is known once the keys load again.
        if view.historical_device(author).is_none() {
            return Err(PrivateFrameError::MissingKey);
        }
        self.authorize_author(view, author).map_err(frame_error)?;
        if frame.snapshot && !view.content_permissions(author).0 {
            return Err(PrivateFrameError::Rejected);
        }
        self.open(scope(frame), frame.epoch_key, sealed)
            .map(|plaintext| plaintext.to_vec())
            .map_err(frame_error)
    }
}
