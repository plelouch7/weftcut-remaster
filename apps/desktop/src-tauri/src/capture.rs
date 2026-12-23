//! Hidden windows that render a Motif and hand back its pictures, or draw an
//! imported SVG (`svgRaster.ts`). The host
//! drives the page through DevTools commands and checks what each picture
//! shows (`motif/captureHost.ts`); this module owns the window and the pixels.

use crate::boot::UserData;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{error::Error, path::PathBuf, sync::mpsc, time::Duration};
use tauri::{
    AppHandle, Manager, PhysicalSize, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use webview2_com::{
    take_pwstr, CallDevToolsProtocolMethodCompletedHandler,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Controller3, COREWEBVIEW2_PERMISSION_STATE_DENY,
    },
    NavigationStartingEventHandler, PermissionRequestedEventHandler,
};
use windows::core::{Interface, HSTRING, PWSTR};

type Outcome = Result<Value, Box<dyn Error>>;

/// Longer than any deadline the host sets, so its own message is the one seen.
const COMMAND_LIMIT: Duration = Duration::from_secs(120);

/// A Motif is untrusted. Its pages carry a policy that names their own origin
/// alone; these rules hold in the browser process if a page escapes that
/// policy. The rest keeps a window nobody sees rendering at full pace.
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion \
    --host-resolver-rules=\"MAP * ~NOTFOUND , EXCLUDE *.localhost\" --no-proxy-server \
    --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows \
    --disable-checker-imaging";

#[derive(Deserialize)]
struct Create {
    win: String,
    url: String,
    width: f64,
    height: f64,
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
        "command" => command(
            &window,
            args["method"].as_str().ok_or("no method")?,
            &args["params"],
        ),
        "size" => {
            let side = |name: &str| args[name].as_f64().ok_or("no size");
            window.set_size(PhysicalSize::new(side("width")?, side("height")?))?;
            Ok(Value::Null)
        }
        "picture" => picture(&window),
        "destroy" => {
            _ = std::fs::remove_file(picture_file(label));
            window.destroy()?;
            Ok(Value::Null)
        }
        _ => Err(format!("unknown capture action {action}").into()),
    }
}

fn create(app: &AppHandle, options: Create) -> Outcome {
    let url: Url = options.url.parse()?;
    let origin = url.origin();
    let own_pages = format!("{}/", origin.ascii_serialization());
    // A new webview starts on this page and reports no load of it.
    let blank = url.as_str() == "about:blank";
    let (loaded, wait) = mpsc::channel();
    let window = WebviewWindowBuilder::new(app, &options.win, WebviewUrl::External(url))
        .title("WeftCut Motif")
        .inner_size(options.width, options.height)
        .decorations(false)
        .transparent(true)
        .visible(false)
        .focused(false)
        .skip_taskbar(true)
        // A browser of its own: the arguments are per browser, and nothing a
        // Motif stores stays on disk or meets the editor's page.
        .data_directory(app.state::<UserData>().0.join("Motif capture"))
        .incognito(true)
        .additional_browser_args(BROWSER_ARGS)
        .on_navigation(move |to| to.origin() == origin)
        .on_download(|_, _| false)
        .on_page_load(move |_, page| {
            if page.event() == tauri::webview::PageLoadEvent::Finished {
                _ = loaded.send(());
            }
        })
        .build()?;
    window.set_size(PhysicalSize::new(options.width, options.height))?;
    window.with_webview(move |webview| {
        // LANDMINE: one page pixel is one picture pixel. At the monitor's scale
        // the emulated 1:1 is a hair off, and the frame marker's pixels blend.
        _ = webview
            .controller()
            .cast::<ICoreWebView2Controller3>()
            .and_then(|controller| unsafe {
                controller.SetShouldDetectMonitorScaleChanges(false)?;
                controller.SetRasterizationScale(1.0)
            });
        let deny = PermissionRequestedEventHandler::create(Box::new(|_, request| match request {
            Some(request) => unsafe { request.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY) },
            None => Ok(()),
        }));
        // `on_navigation` sees the window's own page; this, the frames in it.
        let stay = NavigationStartingEventHandler::create(Box::new(move |_, navigation| {
            let Some(navigation) = navigation else {
                return Ok(());
            };
            let mut to = PWSTR::null();
            unsafe {
                navigation.Uri(&mut to)?;
                navigation.SetCancel(!take_pwstr(to).starts_with(&own_pages))
            }
        }));
        let (mut permissions, mut frames) = (0, 0);
        _ = unsafe {
            webview.controller().CoreWebView2().and_then(|core| {
                core.add_PermissionRequested(&deny, &mut permissions)?;
                core.add_FrameNavigationStarting(&stay, &mut frames)
            })
        };
    })?;
    if !blank && wait.recv_timeout(COMMAND_LIMIT).is_err() {
        window.destroy()?;
        return Err("the capture window did not load".into());
    }
    Ok(Value::Null)
}

/// Runs one DevTools command in the window and returns its result.
fn command(window: &WebviewWindow, method: &str, params: &Value) -> Outcome {
    let (send, receive) = mpsc::channel::<Result<String, String>>();
    let (method, params) = (HSTRING::from(method), HSTRING::from(params.to_string()));
    window.with_webview(move |webview| {
        let failed = send.clone();
        let done =
            CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |status, result| {
                _ = send.send(match status {
                    Ok(()) => Ok(result),
                    Err(error) => Err(format!("{error} {result}")),
                });
                Ok(())
            }));
        let called = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|core| core.CallDevToolsProtocolMethod(&method, &params, &done))
        };
        if let Err(error) = called {
            _ = failed.send(Err(error.to_string()));
        }
    })?;
    Ok(serde_json::from_str(
        &receive.recv_timeout(COMMAND_LIMIT)??,
    )?)
}

/// Draws the page now and writes it as premultiplied BGRA, what the Motif
/// frame store holds. A file, because the link to the host is text.
fn picture(window: &WebviewWindow) -> Outcome {
    let shot = command(
        window,
        "Page.captureScreenshot",
        &json!({ "format": "png", "optimizeForSpeed": true }),
    )?;
    let png = base64::Engine::decode(
        &base64::prelude::BASE64_STANDARD,
        shot["data"].as_str().ok_or("no picture")?,
    )?;
    let (width, height, pixels) = decode(&png)?;
    let file = picture_file(window.label());
    std::fs::write(&file, pixels)?;
    Ok(json!({ "width": width, "height": height, "file": file }))
}

fn picture_file(label: &str) -> PathBuf {
    std::env::temp_dir().join(format!("weftcut-{}-{label}.bgra", std::process::id()))
}

fn decode(png: &[u8]) -> Result<(u32, u32, Vec<u8>), Box<dyn Error>> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(png));
    decoder.set_transformations(
        png::Transformations::normalize_to_color8() | png::Transformations::ALPHA,
    );
    let mut reader = decoder.read_info()?;
    let mut pixels = vec![
        0;
        reader
            .output_buffer_size()
            .ok_or("the picture is too large")?
    ];
    let info = reader.next_frame(&mut pixels)?;
    if info.color_type != png::ColorType::Rgba {
        return Err(format!("unexpected picture format {:?}", info.color_type).into());
    }
    pixels.truncate(info.buffer_size());
    for pixel in pixels.chunks_exact_mut(4) {
        let [r, g, b, a] = [pixel[0], pixel[1], pixel[2], pixel[3]];
        let over = |channel: u8| ((u16::from(channel) * u16::from(a) + 127) / 255) as u8;
        pixel.copy_from_slice(&[over(b), over(g), over(r), a]);
    }
    Ok((info.width, info.height, pixels))
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_picture_becomes_premultiplied_bgra() {
        let mut png = Vec::new();
        let mut encoder = png::Encoder::new(&mut png, 2, 1);
        encoder.set_color(png::ColorType::Rgba);
        encoder
            .write_header()
            .unwrap()
            .write_image_data(&[255, 0, 0, 255, 200, 100, 50, 0])
            .unwrap();
        let (width, height, pixels) = super::decode(&png).unwrap();
        assert_eq!((width, height), (2, 1));
        assert_eq!(pixels, [0, 0, 255, 255, 0, 0, 0, 0]);
    }
}
