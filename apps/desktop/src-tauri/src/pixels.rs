//! Pictures for the host process, in memory it maps: the link to it is text.

use crate::link::Link;
use serde_json::{json, Value};
use std::{error::Error, os::windows::io::AsRawHandle};
use tauri::{AppHandle, Manager};
use windows::{
    core::Owned,
    Win32::{
        Foundation::{DuplicateHandle, DUPLICATE_SAME_ACCESS, HANDLE, INVALID_HANDLE_VALUE},
        System::{
            Memory::{
                CreateFileMappingW, MapViewOfFile, UnmapViewOfFile, FILE_MAP_WRITE, PAGE_READWRITE,
            },
            Threading::GetCurrentProcess,
        },
    },
};

/// Has `fill` write `width` by `height` BGRA pixels, rows from the top, and
/// returns what the host needs to read them (`picture`, main.ts). The host
/// must take every picture: until then its handle keeps the memory.
pub fn hand_over(
    app: &AppHandle,
    width: u32,
    height: u32,
    fill: impl FnOnce(&mut [u8]),
) -> Result<Value, Box<dyn Error>> {
    let size = width
        .checked_mul(height)
        .and_then(|pixels| pixels.checked_mul(4))
        .filter(|size| *size > 0)
        .ok_or("no picture of that size")?;
    // SAFETY: the view holds `size` bytes, and nothing else has it yet.
    let mapping = unsafe {
        let mapping = Owned::new(CreateFileMappingW(
            INVALID_HANDLE_VALUE,
            None,
            PAGE_READWRITE,
            0,
            size,
            None,
        )?);
        let view = MapViewOfFile(*mapping, FILE_MAP_WRITE, 0, 0, size as usize);
        if view.Value.is_null() {
            return Err(windows::core::Error::from_thread().into());
        }
        fill(std::slice::from_raw_parts_mut(
            view.Value.cast(),
            size as usize,
        ));
        UnmapViewOfFile(view)?;
        mapping
    };
    let handle = give(app, *mapping)?;
    Ok(json!({ "width": width, "height": height, "handle": handle }))
}

/// Gives the host its own handle to `mapping`, and returns its number there.
pub fn give(app: &AppHandle, mapping: HANDLE) -> Result<isize, Box<dyn Error>> {
    let link = app.try_state::<Link>().ok_or("no host yet")?;
    let mut handle = HANDLE::default();
    unsafe {
        DuplicateHandle(
            GetCurrentProcess(),
            mapping,
            HANDLE(link.host.as_raw_handle()),
            &mut handle,
            0,
            false,
            DUPLICATE_SAME_ACCESS,
        )?;
    }
    Ok(handle.0 as isize)
}
