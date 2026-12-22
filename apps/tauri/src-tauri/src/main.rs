#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! The WeftCut desktop shell: windows, dialogs and the system, in Rust. The
//! editor's page runs in the system webview. Project logic still runs in the
//! host process (`link.rs`) until it is ported.

mod boot;
mod capture;
mod commands;
mod link;
mod windows;

use serde_json::json;
use tauri::{Manager, RunEvent};

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            if let Some(link) = app.try_state::<link::Link>() {
                link.event(json!({ "event": "second-instance", "argv": argv, "cwd": cwd }));
            }
        }))
        .setup(|app| {
            let boot = boot::Boot::read(app)?;
            app.manage(boot::UserData(boot.user_data().clone()));
            app.manage(link::Link::start(app.handle().clone(), &boot)?);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the WeftCut shell could not start");
    app.run(|_app, event| {
        // The host decides when the app ends: it still saves after the last
        // window has closed. Only its own exit carries a code.
        if let RunEvent::ExitRequested {
            code: None, api, ..
        } = event
        {
            api.prevent_exit();
        }
    });
}
