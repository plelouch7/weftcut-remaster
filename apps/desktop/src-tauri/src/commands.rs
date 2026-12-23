//! What the host may ask of the shell.

use crate::{capture, screen, system, windows};
use rfd::{FileDialog, MessageButtons, MessageDialog, MessageDialogResult, MessageLevel};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{error::Error, path::Path, process::Command};
use tauri::{AppHandle, Manager};

type Outcome = Result<Value, Box<dyn Error>>;

pub fn run(app: &AppHandle, cmd: &str, args: Value) -> Outcome {
    if let Some(action) = cmd.strip_prefix("window.") {
        return windows::run(app, action, args);
    }
    if let Some(action) = cmd.strip_prefix("capture.") {
        return capture::run(app, action, args);
    }
    if let Some(action) = cmd.strip_prefix("screen.") {
        return screen::run(app, action, args);
    }
    let target = || args["target"].as_str().ok_or("no target");
    match cmd {
        "dialog.message" => message(app, serde_json::from_value(args)?),
        "dialog.open" => Ok(open(app, serde_json::from_value(args)?)),
        "dialog.save" => {
            let ask: Files = serde_json::from_value(args)?;
            Ok(json!(dialog(app, &ask, true).save_file()))
        }
        "shell.open" => Ok(json!(open::that_detached(target()?)?)),
        "shell.trash" => Ok(json!(trash::delete(target()?)?)),
        "shell.reveal" => reveal(target()?),
        "notify" => system::notify(
            app,
            args["title"].as_str().unwrap_or_default(),
            args["body"].as_str().unwrap_or_default(),
        ),
        // The host exits next, and the shell with it.
        "exit" => Ok(Value::Null),
        "relaunch" => {
            Command::new(std::env::current_exe()?).spawn()?;
            Ok(Value::Null)
        }
        _ => Err(format!("unknown request {cmd}").into()),
    }
}

#[derive(Deserialize)]
struct Filter {
    name: String,
    extensions: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Files {
    win: Option<String>,
    title: Option<String>,
    default_path: Option<String>,
    #[serde(default)]
    filters: Vec<Filter>,
    #[serde(default)]
    directory: bool,
    #[serde(default)]
    multiple: bool,
}

fn dialog(app: &AppHandle, ask: &Files, saving: bool) -> FileDialog {
    let mut dialog = FileDialog::new();
    if let Some(title) = &ask.title {
        dialog = dialog.set_title(title);
    }
    if let Some(path) = ask.default_path.as_deref().map(Path::new) {
        // Main gives a folder, a file, or a bare name to save under.
        if path.is_dir() {
            dialog = dialog.set_directory(path);
        } else {
            if let Some(folder) = path.parent().filter(|folder| folder.is_dir()) {
                dialog = dialog.set_directory(folder);
            }
            if let Some(name) = path.file_name().filter(|_| saving) {
                dialog = dialog.set_file_name(name.to_string_lossy());
            }
        }
    }
    for filter in &ask.filters {
        dialog = dialog.add_filter(&filter.name, &filter.extensions);
    }
    match ask
        .win
        .as_deref()
        .and_then(|label| app.get_webview_window(label))
    {
        Some(window) => dialog.set_parent(&window),
        None => dialog,
    }
}

/// The paths picked; none when cancelled.
fn open(app: &AppHandle, ask: Files) -> Value {
    let dialog = dialog(app, &ask, false);
    json!(match (ask.directory, ask.multiple) {
        (true, true) => dialog.pick_folders().unwrap_or_default(),
        (true, false) => dialog.pick_folder().into_iter().collect(),
        (false, true) => dialog.pick_files().unwrap_or_default(),
        (false, false) => dialog.pick_file().into_iter().collect(),
    })
}

#[derive(Deserialize)]
struct Message {
    win: Option<String>,
    r#type: Option<String>,
    title: Option<String>,
    message: String,
    detail: Option<String>,
    buttons: Vec<String>,
}

/// The index of the button pressed, or null when the box was dismissed.
fn message(app: &AppHandle, ask: Message) -> Outcome {
    let label = |index: usize| ask.buttons[index].clone();
    let buttons = match ask.buttons.len() {
        1 => MessageButtons::OkCustom(label(0)),
        2 => MessageButtons::OkCancelCustom(label(0), label(1)),
        3 => MessageButtons::YesNoCancelCustom(label(0), label(1), label(2)),
        count => return Err(format!("a message box has 1 to 3 buttons, not {count}").into()),
    };
    let text = match &ask.detail {
        Some(detail) => format!("{}\n\n{detail}", ask.message),
        None => ask.message.clone(),
    };
    let mut dialog = MessageDialog::new()
        .set_title(ask.title.as_deref().unwrap_or("WeftCut"))
        .set_description(text)
        .set_buttons(buttons)
        .set_level(match ask.r#type.as_deref() {
            Some("error") => MessageLevel::Error,
            Some("warning") => MessageLevel::Warning,
            _ => MessageLevel::Info,
        });
    if let Some(window) = ask
        .win
        .as_deref()
        .and_then(|label| app.get_webview_window(label))
    {
        dialog = dialog.set_parent(&window);
    }
    Ok(json!(match dialog.show() {
        MessageDialogResult::Custom(pressed) =>
            ask.buttons.iter().position(|label| *label == pressed),
        MessageDialogResult::Ok | MessageDialogResult::Yes => Some(0),
        MessageDialogResult::No => Some(1),
        MessageDialogResult::Cancel => None,
    }))
}

fn reveal(target: &str) -> Outcome {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Explorer parses its own command line: the quotes go around the path
        // alone, and a path cannot hold one.
        Command::new("explorer.exe")
            .raw_arg(format!("/select,\"{target}\""))
            .spawn()?;
    }
    #[cfg(not(windows))]
    open::that_detached(Path::new(target).parent().unwrap_or(Path::new(target)))?;
    Ok(Value::Null)
}
