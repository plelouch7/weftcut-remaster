//! Motif packages as ZIP archives (ADR 0079, ADR 0171): what an archive may
//! hold, and its bytes. The files on either side, and what an import earns,
//! are main's (`src/main/motif/archive.ts`, `motifTools.ts`).
#![cfg_attr(test, allow(dead_code))] // Only called through NAPI in production.
use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Read, Write};

use chrono::{Datelike, Local, Timelike};
use flate2::read::DeflateDecoder;
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, DateTime, ZipWriter};

use crate::state::project_path::ProjectRelPath;

/// The archive entry beside the Motif folder that names its lineage
/// (ADR 0171): outside the package, so it reserves no package path.
const LINEAGE_ENTRY: &str = "weftcut-lineage.json";
/// Bounds both the archive and the package it expands to.
const MAX_BYTES: usize = 256 * 1024 * 1024;
const MAX_ENTRIES: usize = 10_000;
const PAGE: &str = "index.html";
const INVALID: &str = "invalid zip data";

#[napi(object)]
pub struct MotifZipFile {
    pub path: String,
    pub bytes: Buffer,
}

#[napi(object, use_nullable = true)]
pub struct MotifZipPackage {
    pub files: Vec<MotifZipFile>,
    /// What the archive claims, never a reason to trust it; null when it
    /// claims none.
    pub lineage: Option<String>,
}

type Files<B> = Vec<(String, B)>;

/// One named folder, with the lineage entry beside it.
#[napi]
pub async fn encode_motif_zip(
    id: String,
    files: Vec<MotifZipFile>,
    lineage: String,
) -> napi::Result<Buffer> {
    off_thread(move || {
        let files: Files<Buffer> = files.into_iter().map(|f| (f.path, f.bytes)).collect();
        encode(&id, &files, &lineage).map(Into::into)
    })
    .await
}

/// Takes `index.html` at the archive's root or in exactly one folder, which
/// may have the lineage entry beside it. Entries become bytes only: no
/// attribute of one reaches the disk.
#[napi]
pub async fn decode_motif_zip(bytes: Buffer) -> napi::Result<MotifZipPackage> {
    off_thread(move || {
        let (files, lineage) = decode(&bytes)?;
        let files = files
            .into_iter()
            .map(|(path, bytes)| MotifZipFile {
                path,
                bytes: bytes.into(),
            })
            .collect();
        Ok(MotifZipPackage { files, lineage })
    })
    .await
}

async fn off_thread<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> napi::Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| napi::Error::from_reason(error.to_string()))?
        .map_err(napi::Error::from_reason)
}

fn is_portable(path: &str) -> bool {
    path.parse::<ProjectRelPath>().is_ok()
}

/// A lowercase UUID string; twin of `isLineageUid` in `src/main/motif/lineage.ts`.
fn is_lineage(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

/// Refuses paths that would be ambiguous on a case-insensitive file system.
#[derive(Default)]
struct Paths {
    entries: HashSet<String>,
    nodes: HashMap<String, (String, bool)>,
}

impl Paths {
    fn check(&mut self, name: &str, directory: bool) -> Result<(), String> {
        if !is_portable(name) {
            return Err(format!("Invalid Motif ZIP path: {name}"));
        }
        if !self.entries.insert(name.to_lowercase()) {
            return Err(format!("Duplicate Motif ZIP path: {name}"));
        }
        let ends = name.match_indices('/').map(|(at, _)| at);
        for end in ends.chain([name.len()]) {
            let prefix = &name[..end];
            let node = (prefix.to_owned(), end < name.len() || directory);
            let held = self
                .nodes
                .entry(prefix.to_lowercase())
                .or_insert_with(|| node.clone());
            if *held != node {
                return Err(format!("Conflicting Motif ZIP path: {name}"));
            }
        }
        Ok(())
    }
}

fn encode<B: AsRef<[u8]>>(id: &str, files: &Files<B>, lineage: &str) -> Result<Vec<u8>, String> {
    const OVER: &str = "Motif package exceeds ZIP limits (256 MiB / 10000 files)";
    if id.contains('/') || !is_portable(id) || id.to_lowercase() == LINEAGE_ENTRY {
        return Err("Invalid Motif folder name".into());
    }
    if !is_lineage(lineage) {
        return Err(format!("Invalid Motif lineage: {lineage}"));
    }
    let claim = format!("{{\"lineage\":\"{lineage}\"}}");
    let mut paths = Paths::default();
    let mut total = 0;
    for (count, (path, bytes)) in files.iter().enumerate() {
        paths.check(path, false)?;
        total += bytes.as_ref().len();
        if count >= MAX_ENTRIES || total > MAX_BYTES {
            return Err(OVER.into());
        }
    }
    if !files.iter().any(|(path, _)| path == PAGE) {
        return Err("A Motif package must contain index.html".into());
    }
    // What exports must import: the entry's bytes count toward the expanded size.
    if total + claim.len() > MAX_BYTES {
        return Err(OVER.into());
    }
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .compression_level(Some(6))
        .last_modified_time(now());
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let mut add = |name: String, bytes: &[u8]| -> Result<(), String> {
        zip.start_file(name, options).map_err(|e| e.to_string())?;
        zip.write_all(bytes).map_err(|e| e.to_string())
    };
    for (path, bytes) in files {
        add(format!("{id}/{path}"), bytes.as_ref())?;
    }
    add(LINEAGE_ENTRY.into(), claim.as_bytes())?;
    let bytes = zip.finish().map_err(|e| e.to_string())?.into_inner();
    if bytes.len() > MAX_BYTES {
        return Err("Motif ZIP exceeds 256 MiB".into());
    }
    Ok(bytes)
}

/// The local time, as ZIP dates are read.
fn now() -> DateTime {
    let at = Local::now();
    u16::try_from(at.year())
        .ok()
        .and_then(|year| {
            let [month, day, hour, minute, second] =
                [at.month(), at.day(), at.hour(), at.minute(), at.second()].map(|part| part as u8);
            DateTime::from_date_and_time(year, month, day, hour, minute, second).ok()
        })
        .unwrap_or_default()
}

fn decode(zip: &[u8]) -> Result<(Files<Vec<u8>>, Option<String>), String> {
    if zip.len() < 22 || zip.len() > MAX_BYTES {
        return Err("Invalid Motif ZIP size (maximum 256 MiB)".into());
    }
    let mut paths = Paths::default();
    let (mut total, mut count) = (0u64, 0);
    let mut files = Vec::new();
    let mut directory = Directory::find(zip).ok_or(INVALID)?;
    while directory.left > 0 {
        let entry = directory.next().ok_or(INVALID)?;
        // The lineage entry rides beside a package that may hold the most files.
        if entry.name != LINEAGE_ENTRY {
            count += 1;
            if count > MAX_ENTRIES {
                return Err("Motif ZIP has too many entries".into());
            }
        }
        let folder = entry.name.strip_suffix('/');
        paths.check(folder.unwrap_or(&entry.name), folder.is_some())?;
        // Before any of its bytes are inflated.
        total = total.saturating_add(entry.size.max(entry.data.len() as u64));
        if total > MAX_BYTES as u64 {
            return Err("Motif ZIP exceeds 256 MiB expanded size".into());
        }
        if folder.is_none() {
            let bytes = entry.read()?;
            files.push((entry.name, bytes));
        }
    }
    let holds = |files: &Files<Vec<u8>>, name: &str| files.iter().any(|(path, _)| path == name);
    if holds(&files, PAGE) {
        // At the root of a root-style package the lineage entry's name is one
        // of its files.
        return Ok((files, None));
    }
    let lineage = files
        .iter()
        .position(|(path, _)| path == LINEAGE_ENTRY)
        .map(|at| files.remove(at).1)
        .and_then(|bytes| lineage_of(&bytes));
    let root = files
        .first()
        .and_then(|(path, _)| path.split_once('/'))
        .map(|(root, _)| format!("{root}/"))
        .filter(|root| holds(&files, &format!("{root}{PAGE}")))
        .filter(|root| files.iter().all(|(path, _)| path.starts_with(root)))
        .ok_or("A Motif ZIP must contain index.html at its root or in one Motif folder")?;
    for (path, _) in &mut files {
        path.drain(..root.len());
    }
    Ok((files, lineage))
}

fn lineage_of(bytes: &[u8]) -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(bytes).ok()?;
    let lineage = value.get("lineage")?.as_str()?;
    is_lineage(lineage).then(|| lineage.to_owned())
}

struct Entry<'a> {
    name: String,
    method: u16,
    /// The expanded size the archive states.
    size: u64,
    data: &'a [u8],
}

impl Entry<'_> {
    fn read(&self) -> Result<Vec<u8>, String> {
        let bytes = match self.method {
            0 => self.data.to_vec(),
            8 if self.data.is_empty() => Vec::new(),
            8 => {
                let mut out = Vec::with_capacity(self.size as usize);
                // One byte more than stated, so an entry that lies is seen.
                DeflateDecoder::new(self.data)
                    .take(self.size + 1)
                    .read_to_end(&mut out)
                    .map_err(|_| INVALID)?;
                out
            }
            other => return Err(format!("unknown compression type {other}")),
        };
        if bytes.len() as u64 != self.size {
            return Err(format!("Invalid Motif ZIP entry: {}", self.name));
        }
        Ok(bytes)
    }
}

/// The central directory, one record at a time.
///
/// LANDMINE: not `zip::ZipArchive`, which keeps only the last of two entries
/// of one name: `Paths` would never see the duplicate it must refuse.
struct Directory<'a> {
    zip: &'a [u8],
    at: usize,
    left: u64,
}

impl<'a> Directory<'a> {
    fn find(zip: &'a [u8]) -> Option<Self> {
        // The end record is last but for a comment of at most 65535 bytes.
        let last = zip.len().checked_sub(22)?;
        let end = (last.saturating_sub(65_536)..=last)
            .rev()
            .find(|&at| u32_at(zip, at) == Some(0x0605_4b50))?;
        let mut left = u64::from(u16_at(zip, end + 8)?);
        let mut start = u64::from(u32_at(zip, end + 16)?);
        if let Some(locator) = end.checked_sub(20) {
            if u32_at(zip, locator) == Some(0x0706_4b50) {
                let record = usize::try_from(u64_at(zip, locator + 8)?).ok()?;
                if u32_at(zip, record) == Some(0x0606_4b50) {
                    left = u64_at(zip, record.checked_add(32)?)?;
                    start = u64_at(zip, record.checked_add(48)?)?;
                }
            }
        }
        let at = usize::try_from(start).ok()?;
        Some(Self { zip, at, left })
    }

    fn next(&mut self) -> Option<Entry<'a>> {
        let (zip, at) = (self.zip, self.at);
        let record = zip.get(at..)?;
        let name_end = 46 + usize::from(u16_at(record, 28)?);
        let extra_end = name_end + usize::from(u16_at(record, 30)?);
        let end = extra_end + usize::from(u16_at(record, 32)?);
        if end > record.len() {
            return None;
        }
        let name = &record[46..name_end];
        // Without the UTF-8 flag a name is read as Latin-1, as it always was
        // here: a different reading would give the package other paths.
        let name = if u16_at(record, 8)? & 2048 != 0 {
            String::from_utf8_lossy(name).into_owned()
        } else {
            name.iter().map(|&byte| char::from(byte)).collect()
        };
        let [mut packed, mut size, mut offset] = [
            u32_at(record, 20)?,
            u32_at(record, 24)?,
            u32_at(record, 42)?,
        ]
        .map(u64::from);
        if let Some(mut wide) = zip64_extra(&record[name_end..extra_end]) {
            for field in [&mut size, &mut packed, &mut offset] {
                if *field == u64::from(u32::MAX) {
                    *field = u64_at(wide, 0)?;
                    wide = &wide[8..];
                }
            }
        }
        let method = u16_at(record, 10)?;
        let local = zip.get(usize::try_from(offset).ok()?..)?;
        let data = 30 + usize::from(u16_at(local, 26)?) + usize::from(u16_at(local, 28)?);
        let data = local.get(data..)?.get(..usize::try_from(packed).ok()?)?;
        // DEFLATE expands no byte further than this.
        if method == 8 && size > packed * 1032 {
            return None;
        }
        self.at = at + end;
        self.left -= 1;
        Some(Entry {
            name,
            method,
            size,
            data,
        })
    }
}

/// The body of an entry's ZIP64 field.
fn zip64_extra(mut extra: &[u8]) -> Option<&[u8]> {
    loop {
        let body = extra.get(4..)?.get(..usize::from(u16_at(extra, 2)?))?;
        if u16_at(extra, 0)? == 1 {
            return Some(body);
        }
        extra = &extra[4 + body.len()..];
    }
}

fn at<const N: usize>(bytes: &[u8], at: usize) -> Option<[u8; N]> {
    bytes.get(at..)?.get(..N)?.try_into().ok()
}
fn u16_at(bytes: &[u8], offset: usize) -> Option<u16> {
    at(bytes, offset).map(u16::from_le_bytes)
}
fn u32_at(bytes: &[u8], offset: usize) -> Option<u32> {
    at(bytes, offset).map(u32::from_le_bytes)
}
fn u64_at(bytes: &[u8], offset: usize) -> Option<u64> {
    at(bytes, offset).map(u64::from_le_bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    const LINEAGE: &str = "3f9a2c1d-0b4e-4c5a-9d7e-2a6b8c0d1e2f";
    const HTML: &[u8] = b"<html>scene</html>";
    const MODEL: &[u8] = &[0, 255, 1, 128];

    /// An archive as any tool may write it: names unchecked, repeated or not
    /// UTF-8, every entry stored.
    fn stored(entries: &[(&[u8], &[u8])]) -> Vec<u8> {
        let (mut zip, mut directory) = (Vec::new(), Vec::new());
        for (name, bytes) in entries {
            let offset = zip.len() as u32;
            let mut fields = vec![20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
            for size in [bytes.len() as u32; 2] {
                fields.extend(size.to_le_bytes());
            }
            fields.extend((name.len() as u16).to_le_bytes());
            fields.extend([0, 0]);
            zip.extend(0x0403_4b50u32.to_le_bytes());
            zip.extend(&fields);
            zip.extend(*name);
            zip.extend(*bytes);
            directory.extend(0x0201_4b50u32.to_le_bytes());
            directory.extend([20, 0]);
            directory.extend(&fields);
            directory.extend([0; 10]);
            directory.extend(offset.to_le_bytes());
            directory.extend(*name);
        }
        let (start, count) = (zip.len() as u32, (entries.len() as u16).to_le_bytes());
        zip.extend(&directory);
        zip.extend(0x0605_4b50u32.to_le_bytes());
        zip.extend([0; 4]);
        zip.extend(count);
        zip.extend(count);
        zip.extend((directory.len() as u32).to_le_bytes());
        zip.extend(start.to_le_bytes());
        zip.extend([0; 2]);
        zip
    }

    fn package(files: &[(&str, &[u8])]) -> Files<Vec<u8>> {
        files
            .iter()
            .map(|(path, bytes)| (path.to_string(), bytes.to_vec()))
            .collect()
    }

    fn refusal(entries: &[(&[u8], &[u8])]) -> String {
        decode(&stored(entries)).unwrap_err()
    }

    #[test]
    fn an_export_is_one_folder_with_its_lineage_beside_it_and_imports_back() {
        let files = package(&[
            ("index.html", HTML),
            ("assets/model.glb", MODEL),
            ("assets/é 片.txt", b""),
            // No package path is private.
            ("target", b"a package file"),
        ]);
        let zip = encode("scene", &files, LINEAGE).unwrap();
        let archive = zip::ZipArchive::new(Cursor::new(&zip)).unwrap();
        let mut names: Vec<_> = archive.file_names().map(|name| name.unwrap()).collect();
        names.sort_unstable();
        assert_eq!(
            names,
            [
                "scene/assets/model.glb",
                "scene/assets/é 片.txt",
                "scene/index.html",
                "scene/target",
                LINEAGE_ENTRY,
            ]
        );
        assert_eq!(decode(&zip).unwrap(), (files, Some(LINEAGE.into())));
    }

    /// `zipSync({ 'scene/index.html': 'aaaaaaaaaaaaaaaa', 'weftcut-lineage.json': … })`
    /// of the JavaScript encoder earlier releases exported with.
    #[test]
    fn an_archive_an_earlier_release_exported_still_imports() {
        let hex = include_str!("../tests/fixtures/motif-zip/fflate-export.hex");
        let zip: Vec<u8> = hex
            .trim()
            .as_bytes()
            .chunks(2)
            .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect();
        assert_eq!(
            decode(&zip).unwrap(),
            (
                package(&[("index.html", b"aaaaaaaaaaaaaaaa"), ("a/é.txt", b"x")]),
                Some(LINEAGE.into())
            )
        );
    }

    #[test]
    fn root_files_and_folder_entries_of_other_tools_import_and_claim_no_lineage() {
        let expected = package(&[("index.html", HTML), ("assets/model.glb", MODEL)]);
        let zip = stored(&[
            (b"index.html", HTML),
            (b"assets/", b""),
            (b"assets/model.glb", MODEL),
        ]);
        assert_eq!(decode(&zip).unwrap(), (expected, None));
        let zip = stored(&[(b"scene/", b""), (b"scene/index.html", HTML)]);
        assert_eq!(
            decode(&zip).unwrap(),
            (package(&[("index.html", HTML)]), None)
        );
        // No UTF-8 flag: Latin-1.
        let zip = stored(&[(b"index.html", HTML), (b"\xe9.txt", b"x")]);
        assert_eq!(decode(&zip).unwrap().0[1].0, "é.txt");
    }

    #[test]
    fn the_lineage_entry_counts_only_beside_a_folder_and_only_with_a_valid_uid() {
        let claim = format!("{{\"lineage\":\"{LINEAGE}\"}}");
        let zip = stored(&[
            (b"index.html", HTML),
            (LINEAGE_ENTRY.as_bytes(), claim.as_bytes()),
        ]);
        let (files, lineage) = decode(&zip).unwrap();
        assert_eq!((files.len(), lineage), (2, None));
        for bad in [
            "{\"lineage\":\"not-a-uid\"}".to_owned(),
            claim.to_uppercase().replace("LINEAGE", "lineage"),
            "not json".to_owned(),
        ] {
            let zip = stored(&[
                (b"scene/index.html", HTML),
                (LINEAGE_ENTRY.as_bytes(), bad.as_bytes()),
            ]);
            assert_eq!(
                decode(&zip).unwrap(),
                (package(&[("index.html", HTML)]), None)
            );
        }
    }

    #[test]
    fn a_package_of_the_most_files_imports_back_and_one_more_is_refused() {
        let mut files = package(&[("index.html", HTML)]);
        files.extend((1..MAX_ENTRIES).map(|n| (format!("f/{n}.txt"), b"x".to_vec())));
        let zip = encode("scene", &files, LINEAGE).unwrap();
        assert_eq!(decode(&zip).unwrap().0.len(), MAX_ENTRIES);
        files.push(("one-more".into(), Vec::new()));
        assert!(encode("scene", &files, LINEAGE)
            .unwrap_err()
            .contains("ZIP limits"));
        let names: Vec<_> = files.iter().map(|(path, _)| path.as_bytes()).collect();
        let entries: Vec<_> = names.iter().map(|name| (*name, &b""[..])).collect();
        assert!(refusal(&entries).contains("too many entries"));
    }

    #[test]
    fn an_export_needs_a_lineage_a_page_and_a_folder_name() {
        let files = package(&[("index.html", HTML)]);
        fn refused(id: &str, files: &Files<Vec<u8>>, lineage: &str) -> String {
            encode(id, files, lineage).unwrap_err()
        }
        assert!(refused("scene", &files, "not-a-uid").contains("lineage"));
        for id in [LINEAGE_ENTRY, "a/b", "..", ""] {
            assert!(refused(id, &files, LINEAGE).contains("folder name"));
        }
        assert!(refused("scene", &package(&[("a.js", b"")]), LINEAGE).contains("index.html"));
        assert!(refused("scene", &package(&[("../a", b"")]), LINEAGE).contains("path"));
    }

    #[test]
    fn unsafe_paths_are_refused() {
        for name in [
            "../escape",
            "/absolute",
            "C:/escape",
            "assets\\escape",
            "asset:stream",
            "NUL.txt",
            "name.",
            "dir/../bad",
        ] {
            let error = refusal(&[(b"index.html", HTML), (name.as_bytes(), MODEL)]);
            assert_eq!(error, format!("Invalid Motif ZIP path: {name}"));
        }
    }

    #[test]
    fn repeated_names_aliases_and_file_folder_collisions_are_refused() {
        let page: (&[u8], &[u8]) = (b"index.html", HTML);
        for (entries, kind) in [
            (vec![page, page], "Duplicate"),
            (vec![page, (b"INDEX.html", HTML)], "Duplicate"),
            (
                vec![page, (b"assets", MODEL), (b"assets/a", MODEL)],
                "Conflicting",
            ),
            (
                vec![page, (b"Assets/a", MODEL), (b"assets/b", MODEL)],
                "Conflicting",
            ),
        ] {
            assert!(refusal(&entries).starts_with(kind));
        }
    }

    #[test]
    fn a_missing_or_ambiguous_root_is_refused() {
        for entries in [
            &[][..],
            &[(&b"scene.js"[..], MODEL)],
            &[(b"one/index.html", HTML), (b"two/index.html", HTML)],
            &[(b"scene/index.html", HTML), (b"outside.js", MODEL)],
        ] {
            assert!(refusal(entries).contains("must contain index.html"));
        }
    }

    #[test]
    fn damaged_archives_and_sizes_that_lie_are_refused() {
        assert_eq!(decode(&[b'n'; 64]).unwrap_err(), INVALID);
        assert!(decode(&[0; 21]).unwrap_err().contains("ZIP size"));
        let good = encode("s", &package(&[("index.html", &[b'a'; 100])]), LINEAGE).unwrap();
        let central = good
            .windows(4)
            .position(|bytes| bytes == b"PK\x01\x02")
            .unwrap();
        let stating = |size: u32| {
            let mut zip = good.clone();
            zip[central + 24..][..4].copy_from_slice(&size.to_le_bytes());
            decode(&zip).unwrap_err()
        };
        assert!(stating(99).contains("Invalid Motif ZIP entry"));
        assert!(stating(101).contains("Invalid Motif ZIP entry"));
        assert_eq!(stating(300 * 1024 * 1024), INVALID);
        let mut zip = stored(&[(b"index.html", HTML)]);
        let central = zip.len() - 22 - 46 - 10;
        zip[central + 24..][..4].copy_from_slice(&(300u32 << 20).to_le_bytes());
        assert!(decode(&zip).unwrap_err().contains("expanded size"));
        // Cut anywhere, it is refused and never read past its end.
        for end in 0..good.len() {
            assert!(decode(&good[..end]).is_err());
        }
    }

    #[test]
    fn zip64_sizes_are_read() {
        let mut zip = stored(&[(b"index.html", HTML)]);
        let central = zip.len() - 22 - 46 - 10;
        zip[central + 20..][..8].fill(0xff);
        zip[central + 30..][..2].copy_from_slice(&20u16.to_le_bytes());
        let mut extra = vec![1, 0, 16, 0];
        extra.extend((HTML.len() as u64).to_le_bytes());
        extra.extend((HTML.len() as u64).to_le_bytes());
        let end = zip.len() - 22;
        zip.splice(end..end, extra);
        assert_eq!(
            decode(&zip).unwrap(),
            (package(&[("index.html", HTML)]), None)
        );
    }
}
