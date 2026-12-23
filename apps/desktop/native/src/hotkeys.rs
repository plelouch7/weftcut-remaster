//! Keys that work while any application is in front.
#![cfg_attr(test, allow(dead_code))] // Only called through NAPI in production.
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use std::{
    collections::HashMap,
    sync::{mpsc, LazyLock, Mutex},
};
use windows::Win32::{
    Foundation::{LPARAM, WPARAM},
    System::Threading::GetCurrentThreadId,
    UI::{
        Input::KeyboardAndMouse::*,
        WindowsAndMessaging::{GetMessageW, PostThreadMessageW, MSG, WM_HOTKEY, WM_QUIT},
    },
};

/// The thread that holds each shortcut: Windows sends a key to the thread that
/// asked for it.
static HELD: LazyLock<Mutex<HashMap<String, u32>>> = LazyLock::new(Mutex::default);

/// False when another application holds the keys, or they name none.
#[napi(ts_args_type = "accelerator: string, pressed: () => void")]
pub fn hold_shortcut(
    accelerator: String,
    pressed: ThreadsafeFunction<(), (), (), napi::Status, false>,
) -> bool {
    let (Some((modifiers, key)), Ok(mut held)) = (keys(&accelerator), HELD.lock()) else {
        return false;
    };
    if held.contains_key(&accelerator) {
        return false;
    }
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || unsafe {
        let taken = RegisterHotKey(None, 1, modifiers | MOD_NOREPEAT, u32::from(key.0)).is_ok();
        _ = send.send(taken.then(|| GetCurrentThreadId()));
        if !taken {
            return;
        }
        let mut message = MSG::default();
        // Ends on WM_QUIT, or on -1 for an error.
        while GetMessageW(&mut message, None, 0, 0).0 > 0 {
            if message.message == WM_HOTKEY {
                pressed.call((), ThreadsafeFunctionCallMode::NonBlocking);
            }
        }
        _ = UnregisterHotKey(None, 1);
    });
    let thread = receive.recv().ok().flatten();
    if let Some(thread) = thread {
        held.insert(accelerator, thread);
    }
    thread.is_some()
}

#[napi]
pub fn release_shortcut(accelerator: String) {
    let thread = HELD
        .lock()
        .ok()
        .and_then(|mut held| held.remove(&accelerator));
    if let Some(thread) = thread {
        _ = unsafe { PostThreadMessageW(thread, WM_QUIT, WPARAM(0), LPARAM(0)) };
    }
}

/// The spellings `toAccelerator` gives (`src/shared/chords.ts`).
fn keys(accelerator: &str) -> Option<(HOT_KEY_MODIFIERS, VIRTUAL_KEY)> {
    // The key itself may be a plus.
    let (names, key) = match accelerator.strip_suffix("++") {
        Some(names) => (names, "+"),
        None => accelerator.rsplit_once('+').unwrap_or(("", accelerator)),
    };
    let mut modifiers = HOT_KEY_MODIFIERS(0);
    for name in names.split('+').filter(|name| !name.is_empty()) {
        modifiers |= match name {
            "CommandOrControl" | "Control" | "Ctrl" => MOD_CONTROL,
            "Alt" => MOD_ALT,
            "Shift" => MOD_SHIFT,
            "Super" | "Command" | "Meta" => MOD_WIN,
            _ => return None,
        };
    }
    let function = key
        .strip_prefix('F')
        .and_then(|number| number.parse::<u16>().ok())
        .filter(|number| (1..=24).contains(number));
    let code = match key {
        "Space" => VK_SPACE,
        "Tab" => VK_TAB,
        "Enter" | "Return" => VK_RETURN,
        "Escape" | "Esc" => VK_ESCAPE,
        "Backspace" => VK_BACK,
        "Delete" => VK_DELETE,
        "Insert" => VK_INSERT,
        "Up" => VK_UP,
        "Down" => VK_DOWN,
        "Left" => VK_LEFT,
        "Right" => VK_RIGHT,
        "Home" => VK_HOME,
        "End" => VK_END,
        "PageUp" => VK_PRIOR,
        "PageDown" => VK_NEXT,
        "Plus" => VK_OEM_PLUS,
        _ => match function {
            Some(number) => VIRTUAL_KEY(VK_F1.0 + number - 1),
            // Where the character sits on the user's own keyboard.
            None => {
                let [unit] = key.encode_utf16().collect::<Vec<_>>()[..] else {
                    return None;
                };
                let found = unsafe { VkKeyScanW(unit) };
                if found == -1 {
                    return None;
                }
                VIRTUAL_KEY(found as u16 & 0xff)
            }
        },
    };
    Some((modifiers, code))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_accelerator_names_its_keys() {
        assert_eq!(
            keys("CommandOrControl+Alt+R"),
            Some((MOD_CONTROL | MOD_ALT, VK_R))
        );
        assert_eq!(keys("Shift+F9"), Some((MOD_SHIFT, VK_F9)));
        assert_eq!(keys("Super+PageUp"), Some((MOD_WIN, VK_PRIOR)));
        assert_eq!(keys("Hyper+R"), None);
        assert_eq!(keys("Control+Nothing"), None);
    }
}
