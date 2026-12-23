//! Windows notifications.

use serde_json::Value;
use std::error::Error;
use tauri::AppHandle;
use windows::{
    core::HSTRING,
    Data::Xml::Dom::XmlDocument,
    UI::Notifications::{ToastNotification, ToastNotificationManager},
};

/// Shown under the app's name once it is installed: the installer gives its
/// Start menu shortcut this identifier, and Windows takes the name from there.
pub fn notify(app: &AppHandle, title: &str, body: &str) -> Result<Value, Box<dyn Error>> {
    let text = XmlDocument::new()?;
    text.LoadXml(&HSTRING::from(
        "<toast><visual><binding template='ToastGeneric'><text/><text/></binding></visual></toast>",
    ))?;
    let lines = text.GetElementsByTagName(&HSTRING::from("text"))?;
    for (at, line) in [title, body].into_iter().enumerate() {
        lines.Item(at as u32)?.SetInnerText(&HSTRING::from(line))?;
    }
    // A run on a profile of its own has a longer one (main.rs).
    let identifier = app
        .config()
        .identifier
        .split('.')
        .take(3)
        .collect::<Vec<_>>()
        .join(".");
    ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(identifier))?
        .Show(&ToastNotification::CreateToastNotification(&text)?)?;
    Ok(Value::Null)
}
