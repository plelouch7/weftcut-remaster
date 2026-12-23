#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! The WeftCut desktop shell: windows, dialogs and the system, in Rust. The
//! editor's page runs in the system webview. Project logic still runs in the
//! host process (`link.rs`) until it is ported.

mod boot;
mod capture;
mod commands;
mod link;
mod media;
mod pixels;
mod screen;
mod system;
mod windows;

use serde_json::json;
use std::hash::{DefaultHasher, Hash, Hasher};
use tauri::{Manager, RunEvent};

fn main() {
    let mut context = tauri::generate_context!();
    // One app per profile (ADR 0163): the lock goes by the identifier.
    if let Some(profile) = boot::own_profile() {
        let mut hash = DefaultHasher::new();
        profile.hash(&mut hash);
        context.config_mut().identifier += &format!(".{:x}", hash.finish());
    }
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
            // Without it the editor's window only opens later.
            _ = windows::prepare(app.handle());
            Ok(())
        })
        .build(context)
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
