//! A page's shared memory, as the host process sees it. The shell makes it and
//! duplicates its handle into this process (`src-tauri/src/windows.rs`).
#![cfg_attr(test, allow(dead_code))] // Only called through NAPI in production.
use napi::bindgen_prelude::{BufferSlice, Env};
use napi_derive::napi;
use windows::Win32::{
    Foundation::{CloseHandle, HANDLE},
    System::Memory::{
        MapViewOfFile, UnmapViewOfFile, FILE_MAP_READ, FILE_MAP_WRITE, MEMORY_MAPPED_VIEW_ADDRESS,
    },
};

/// Maps `size` bytes of the file mapping `handle`, and closes the handle. The
/// memory stays mapped as long as the buffer lives, and counts as the buffer's
/// when the garbage collector decides to run.
#[napi]
pub fn map_shared_memory(env: &Env, handle: i64, size: u32) -> napi::Result<BufferSlice<'_>> {
    let view =
        map(handle, size as usize).map_err(|error| napi::Error::from_reason(error.to_string()))?;
    // SAFETY: the view holds `size` bytes until the finalizer unmaps it. The
    // page writes only where it has told this process nothing yet (shared.ts).
    let buffer = unsafe {
        BufferSlice::from_external(
            env,
            view.Value.cast(),
            size as usize,
            view,
            move |env, view| {
                _ = UnmapViewOfFile(view);
                _ = env.adjust_external_memory(-i64::from(size));
            },
        )?
    };
    env.adjust_external_memory(i64::from(size))?;
    Ok(buffer)
}

fn map(handle: i64, size: usize) -> windows::core::Result<MEMORY_MAPPED_VIEW_ADDRESS> {
    let handle = HANDLE(handle as isize as *mut _);
    // SAFETY: the handle is this process's own; a wrong one is refused.
    unsafe {
        let view = MapViewOfFile(handle, FILE_MAP_READ | FILE_MAP_WRITE, 0, 0, size);
        let failed = windows::core::Error::from_thread();
        _ = CloseHandle(handle);
        if view.Value.is_null() {
            return Err(failed);
        }
        Ok(view)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::{
        Foundation::INVALID_HANDLE_VALUE,
        System::Memory::{CreateFileMappingW, PAGE_READWRITE},
    };

    #[test]
    fn two_views_of_one_mapping_hold_the_same_bytes() {
        let mapping = unsafe {
            CreateFileMappingW(INVALID_HANDLE_VALUE, None, PAGE_READWRITE, 0, 4096, None).unwrap()
        };
        unsafe {
            let first = MapViewOfFile(mapping, FILE_MAP_WRITE, 0, 0, 4096);
            let second = map(mapping.0 as isize as i64, 4096).unwrap();
            first.Value.cast::<u8>().add(4095).write(7);
            assert_eq!(second.Value.cast::<u8>().add(4095).read(), 7);
            UnmapViewOfFile(first).unwrap();
            UnmapViewOfFile(second).unwrap();
        }
    }

    #[test]
    fn a_handle_that_names_no_mapping_is_refused() {
        assert!(map(0, 4096).is_err());
    }
}
