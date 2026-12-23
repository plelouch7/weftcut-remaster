//! Windows, by the host's labels.

use crate::{boot, link::Link};
use serde::Deserialize;
use serde_json::{json, Value};
use std::error::Error;
use tauri::{
    window::{Color, ProgressBarState, ProgressBarStatus},
    AppHandle, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use webview2_com::{
    take_pwstr,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment12, ICoreWebView2File, ICoreWebView2Profile4,
        ICoreWebView2WebMessageReceivedEventArgs, ICoreWebView2WebMessageReceivedEventArgs2,
        ICoreWebView2_13, ICoreWebView2_17, COREWEBVIEW2_PERMISSION_KIND_CAMERA,
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
        COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_WRITE,
    },
    SetPermissionStateCompletedHandler, WebMessageReceivedEventHandler,
};
use windows::{
    core::{w, Interface, Owned, HSTRING, PWSTR},
    Win32::{
        Foundation::{DuplicateHandle, DUPLICATE_SAME_ACCESS, HANDLE},
        System::Threading::{GetCurrentProcess, OpenProcess, PROCESS_DUP_HANDLE},
    },
};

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
struct Share {
    id: u32,
    size: u64,
    host: u32,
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
        "share" => return share(&window, serde_json::from_value(args)?),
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
            // Below 0 removes the bar.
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
    let mut builder =
        WebviewWindowBuilder::new(app, &options.win, WebviewUrl::App(options.page.into()))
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
            .on_navigation(|url| url.host_str() == Some("tauri.localhost"));
    if let Some(profile) = boot::own_profile() {
        builder = builder.data_directory(profile.join("webview"));
    }
    let window = builder.build()?;
    allow_recording(&window)?;
    answer_file_paths(&window)?;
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

/// Makes memory that the page and the host process share (`src/shell/shared.ts`)
/// and returns the host's handle to it.
fn share(window: &WebviewWindow, ask: Share) -> Outcome {
    let (tell, told) = std::sync::mpsc::channel();
    window.with_webview(move |webview| {
        let made = || unsafe {
            let buffer = webview
                .environment()
                .cast::<ICoreWebView2Environment12>()?
                .CreateSharedBuffer(ask.size)?;
            let mut mapping = HANDLE::default();
            buffer.FileMappingHandle(&mut mapping)?;
            let host = Owned::new(OpenProcess(PROCESS_DUP_HANDLE, false, ask.host)?);
            let mut handle = HANDLE::default();
            DuplicateHandle(
                GetCurrentProcess(),
                mapping,
                *host,
                &mut handle,
                0,
                false,
                DUPLICATE_SAME_ACCESS,
            )?;
            webview
                .controller()
                .CoreWebView2()?
                .cast::<ICoreWebView2_17>()?
                .PostSharedBufferToScript(
                    &buffer,
                    COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_WRITE,
                    &HSTRING::from(json!({ "shared": ask.id }).to_string()),
                )?;
            // The page and the host hold it from here.
            buffer.Close()?;
            windows::core::Result::Ok(handle.0 as isize)
        };
        _ = tell.send(made());
    })?;
    Ok(json!(told.recv()??))
}

/// Gives the app's own pages the microphone and the camera.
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

/// Tells the page the paths of the files it was given, which WebView2 keeps from
/// it. The page's end is `pathsForFiles` (`src/shell/preload.ts`).
fn answer_file_paths(window: &WebviewWindow) -> tauri::Result<()> {
    window.with_webview(|webview| {
        let answer = WebMessageReceivedEventHandler::create(Box::new(|core, message| {
            let (Some(core), Some(message)) = (core, message) else {
                return Ok(());
            };
            let mut text = PWSTR::null();
            unsafe { message.TryGetWebMessageAsString(&mut text)? };
            let asked: Value = serde_json::from_str(&take_pwstr(text)).unwrap_or_default();
            if asked["cmd"] != "file_paths" {
                return Ok(());
            }
            // An older WebView2 cannot say; the page still gets its answer.
            let paths = file_paths(&message).unwrap_or_default();
            let reply = json!({ "files": asked["callback"], "paths": paths }).to_string();
            unsafe { core.PostWebMessageAsJson(&HSTRING::from(reply)) }
        }));
        let mut token = 0;
        _ = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|core| core.add_WebMessageReceived(&answer, &mut token))
        };
    })
}

fn file_paths(
    message: &ICoreWebView2WebMessageReceivedEventArgs,
) -> windows::core::Result<Vec<String>> {
    let mut paths = Vec::new();
    unsafe {
        let files = message
            .cast::<ICoreWebView2WebMessageReceivedEventArgs2>()?
            .AdditionalObjects()?;
        let mut count = 0;
        files.Count(&mut count)?;
        for index in 0..count {
            let mut path = PWSTR::null();
            files
                .GetValueAtIndex(index)?
                .cast::<ICoreWebView2File>()?
                .Path(&mut path)?;
            paths.push(take_pwstr(path));
        }
    }
    // A file that only exists in the page has no path.
    paths.retain(|path| !path.is_empty());
    Ok(paths)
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
