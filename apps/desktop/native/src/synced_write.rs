//! Writes a text file through to the device off the caller's thread. The
//! autosave (`src/main/state/autosave.ts`) is the caller; it renames the file
//! into place itself.
#![cfg_attr(test, allow(dead_code))] // Only called through NAPI in production.
use std::io::{self, ErrorKind, Write};

use napi_derive::napi;

#[napi(object)]
pub struct WriteFault {
    /// The errno name Node would give, null for a failure it has no name for here.
    pub code: Option<String>,
    pub message: String,
}

/// Creates or truncates `path`. Null once the bytes are on the device.
#[napi]
pub async fn write_synced(path: String, text: String) -> napi::Result<Option<WriteFault>> {
    tokio::task::spawn_blocking(move || {
        write(&path, &text).err().map(|error| WriteFault {
            code: errno(&error).map(Into::into),
            message: format!("{error}, write '{path}'"),
        })
    })
    .await
    .map_err(|error| napi::Error::from_reason(error.to_string()))
}

fn write(path: &str, text: &str) -> io::Result<()> {
    let mut file = std::fs::File::create(path)?;
    file.write_all(text.as_bytes())?;
    file.sync_all()
}

pub(crate) fn errno(error: &io::Error) -> Option<&'static str> {
    // A sharing or lock violation has no `ErrorKind` of its own. A refused
    // access is EPERM to Node on Windows, which the save status tells apart.
    if cfg!(windows) && matches!(error.raw_os_error(), Some(32 | 33)) {
        return Some("EBUSY");
    }
    Some(match error.kind() {
        ErrorKind::StorageFull | ErrorKind::QuotaExceeded => "ENOSPC",
        ErrorKind::PermissionDenied if cfg!(windows) => "EPERM",
        ErrorKind::PermissionDenied => "EACCES",
        ErrorKind::ReadOnlyFilesystem => "EROFS",
        ErrorKind::NotFound => "ENOENT",
        ErrorKind::ResourceBusy => "EBUSY",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_longer_contents_and_names_a_missing_folder() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("project.tmp");
        std::fs::write(&file, "something longer").unwrap();
        write(file.to_str().unwrap(), "é").unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "é");
        let missing = dir.path().join("gone").join("project.tmp");
        let error = write(missing.to_str().unwrap(), "x").unwrap_err();
        assert_eq!(errno(&error), Some("ENOENT"));
    }

    #[cfg(windows)]
    #[test]
    fn a_file_another_program_holds_is_busy() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("project.tmp");
        let _held = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .share_mode(0)
            .open(&file)
            .unwrap();
        let error = write(file.to_str().unwrap(), "x").unwrap_err();
        assert_eq!(errno(&error), Some("EBUSY"));
    }
}
