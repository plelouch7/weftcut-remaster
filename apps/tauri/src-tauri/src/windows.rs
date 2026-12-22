//! Windows, by the host's labels.

use crate::link::Link;
use serde::Deserialize;
use serde_json::{json, Value};
use std::error::Error;
use tauri::{
    window::{Color, ProgressBarState, ProgressBarStatus},
    AppHandle, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use webview2_com::{
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Profile4, ICoreWebView2_13, COREWEBVIEW2_PERMISSION_KIND_CAMERA,
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    },
    SetPermissionStateCompletedHandler,
};
use windows::core::{w, Interface};

type Outcome = Result<Value, Box<dyn Error>>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Create {
    win: String,
    page: String,
    script: String,
    title: String,
    frame: bool,
    resizable: bool,
    show: bool,
    fullscreen: bool,
    maximized: bool,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    min_width: f64,
    min_height: f64,
    focusable: bool,
    skip_taskbar: bool,
    always_on_top: bool,
    content_protected: bool,
}

#[derive(Deserialize)]
struct Bounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Deserialize)]
struct Progress {
    progress: f64,
    mode: String,
}

pub fn run(app: &AppHandle, action: &str, args: Value) -> Outcome {
    if action == "create" {
        return create(app, serde_json::from_value(args)?);
    }
    let label = args["win"].as_str().ok_or("no window named")?;
    let window = app
        .get_webview_window(label)
        .ok_or_else(|| format!("no window {label}"))?;
    match action {
        "show" => window.show()?,
        "hide" => window.hide()?,
        "focus" => window.set_focus()?,
        "center" => window.center()?,
        "maximize" => window.maximize()?,
        "unmaximize" => window.unmaximize()?,
        "minimize" => window.minimize()?,
        "restore" => window.unminimize()?,
        "drag" => window.start_dragging()?,
        "reload" => window.reload()?,
        "devtools" => {
            #[cfg(debug_assertions)]
            window.open_devtools();
        }
        "destroy" => {
            window.destroy()?;
            return Ok(Value::Null);
        }
        "title" => window.set_title(args["title"].as_str().unwrap_or_default())?,
        "fullscreen" => window.set_fullscreen(args["on"].as_bool().unwrap_or_default())?,
        "minimum" => window.set_min_size(Some(LogicalSize::new(
            args["width"].as_f64().unwrap_or(0.0),
            args["height"].as_f64().unwrap_or(0.0),
        )))?,
        "bounds" => {
            let bounds: Bounds = serde_json::from_value(args)?;
            window.set_position(LogicalPosition::new(bounds.x, bounds.y))?;
            window.set_size(LogicalSize::new(bounds.width, bounds.height))?;
        }
        "progress" => {
            let Progress { progress, mode } = serde_json::from_value(args)?;
            // Electron's convention: below 0 removes the bar.
            let status = match mode.as_str() {
                _ if progress < 0.0 => ProgressBarStatus::None,
                "error" => ProgressBarStatus::Error,
                "paused" => ProgressBarStatus::Paused,
                "indeterminate" => ProgressBarStatus::Indeterminate,
                _ => ProgressBarStatus::Normal,
            };
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            let percent = (progress.clamp(0.0, 1.0) * 100.0).round() as u64;
            window.set_progress_bar(ProgressBarState {
                status: Some(status),
                progress: Some(percent),
            })?;
        }
        _ => return Err(format!("unknown window action {action}").into()),
    }
    // Showing or hiding raises no window event of its own.
    report(&window);
    Ok(Value::Null)
}

fn create(app: &AppHandle, options: Create) -> Outcome {
    let window = WebviewWindowBuilder::new(app, &options.win, WebviewUrl::App(options.page.into()))
        .title(&options.title)
        .position(options.x, options.y)
        .inner_size(options.width, options.height)
        .min_inner_size(options.min_width, options.min_height)
        .decorations(options.frame)
        .resizable(options.resizable)
        .visible(options.show)
        .fullscreen(options.fullscreen)
        .maximized(options.maximized)
        .focusable(options.focusable)
        .skip_taskbar(options.skip_taskbar)
        .always_on_top(options.always_on_top)
        .content_protected(options.content_protected)
        .background_color(Color(10, 10, 10, 255))
        // Tauri's own file-drop target would swallow the page's drags, which
        // the timeline and the panels are built on.
        .disable_drag_drop_handler()
        .initialization_script(&options.script)
        // The page is the app; nothing may take its window elsewhere.
        .on_navigation(|url| url.host_str() == Some("tauri.localhost"))
        .build()?;
    allow_recording(&window)?;
    let seen = window.clone();
    window.on_window_event(move |event| {
        let app = seen.app_handle();
        let tell = |event: &str| {
            if let Some(link) = app.try_state::<Link>() {
                link.event(json!({ "event": event, "win": seen.label() }));
            }
        };
        match event {
            WindowEvent::CloseRequested { api, .. } => {
                // The host asks about unsaved work first, then destroys it.
                api.prevent_close();
                tell("close-requested");
            }
            WindowEvent::Destroyed => tell("destroyed"),
            WindowEvent::Resized(_)
            | WindowEvent::Moved(_)
            | WindowEvent::Focused(_)
            | WindowEvent::ScaleFactorChanged { .. } => report(&seen),
            _ => {}
        }
    });
    report(&window);
    Ok(Value::Null)
}

/// Gives the app's own pages the microphone and the camera, as Electron does.
/// Granted ahead of any request, because the recording dialog lists the devices
/// without asking, and WebView2 leaves their ids out until then. Pages of
/// another origin, a Motif among them, get nothing.
fn allow_recording(window: &WebviewWindow) -> tauri::Result<()> {
    window.with_webview(|webview| {
        let allow = || unsafe {
            let profile: ICoreWebView2Profile4 = webview
                .controller()
                .CoreWebView2()?
                .cast::<ICoreWebView2_13>()?
                .Profile()?
                .cast()?;
            for kind in [
                COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
                COREWEBVIEW2_PERMISSION_KIND_CAMERA,
            ] {
                profile.SetPermissionState(
                    kind,
                    w!("http://tauri.localhost"),
                    COREWEBVIEW2_PERMISSION_STATE_ALLOW,
                    &SetPermissionStateCompletedHandler::create(Box::new(|_| Ok(()))),
                )?;
            }
            windows::core::Result::Ok(())
        };
        // An older WebView2 has no such call; only recording is lost there.
        _ = allow();
    })
}

/// Sends the host the window's whole state. A window going away has none.
fn report(window: &WebviewWindow) {
    let state = || -> tauri::Result<Value> {
        let scale = window.scale_factor()?;
        let at = window.outer_position()?.to_logical::<f64>(scale);
        let size = window.inner_size()?.to_logical::<f64>(scale);
        Ok(json!({
            "x": at.x.round(), "y": at.y.round(), "width": size.width.round(), "height": size.height.round(),
            "maximized": window.is_maximized()?, "minimized": window.is_minimized()?, "fullscreen": window.is_fullscreen()?,
            "focused": window.is_focused()?, "visible": window.is_visible()?,
        }))
    };
    if let (Ok(state), Some(link)) = (state(), window.app_handle().try_state::<Link>()) {
        link.event(json!({ "event": "state", "win": window.label(), "state": state }));
    }
}
