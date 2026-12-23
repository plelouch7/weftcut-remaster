//! Identifies a style package off the caller's thread
//! (`src/main/taste/packages.ts`, which lists the files and settles their
//! order).
#![cfg_attr(test, allow(dead_code))] // Only called through NAPI in production.
use std::io;
use std::path::{Path, PathBuf};

use napi_derive::napi;
use ring::digest::{Context, SHA256};

/// Lowercase hex SHA-256 over `files` in the order given: each one's compact
/// JSON `[path, byte length]`, then its bytes. Paths are relative to `root`,
/// with `/`. Projects pin these hashes, so the bytes fed here never change.
#[napi]
pub async fn hash_package_files(root: String, files: Vec<String>) -> napi::Result<String> {
    tokio::task::spawn_blocking(move || {
        hash(Path::new(&root), &files).map_err(|error| napi::Error::from_reason(error.to_string()))
    })
    .await
    .map_err(|error| napi::Error::from_reason(error.to_string()))?
}

fn hash(root: &Path, files: &[String]) -> io::Result<String> {
    let mut context = Context::new(&SHA256);
    for file in files {
        let path = root.join(file.split('/').collect::<PathBuf>());
        let bytes = std::fs::read(&path).map_err(|error| {
            io::Error::new(error.kind(), format!("{error}, open '{}'", path.display()))
        })?;
        context.update(serde_json::to_string(&(file, bytes.len()))?.as_bytes());
        context.update(&bytes);
    }
    Ok(context
        .finish()
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The value `packageHash` pins for the same package in
    /// `src/main/taste/view.test.ts`.
    #[test]
    fn hashes_each_name_length_and_bytes_in_the_order_given() {
        let dir = tempfile::tempdir().unwrap();
        let files: [(&str, &[u8]); 5] = [
            ("a.txt", b"a"),
            ("B.txt", b"B"),
            ("empty.txt", b""),
            ("parts/été/页 1.bin", &[0, 255, 13, 10]),
            ("STYLE.md", b"---\nname: paper\n---\nprose\n"),
        ];
        std::fs::create_dir_all(dir.path().join("parts/été")).unwrap();
        for (name, bytes) in files {
            std::fs::write(dir.path().join(name), bytes).unwrap();
        }
        let names = files.map(|(name, _)| name.to_string());
        assert_eq!(
            hash(dir.path(), &names).unwrap(),
            "27662594d3b75eb3673222514a37dcaac8d3e6e8cf6d88b41917e997436ed6a5"
        );
        let error = hash(dir.path(), &["gone.txt".into()]).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
        assert!(error.to_string().contains("gone.txt"));
    }
}
