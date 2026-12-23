//! Hidden windows that render a Motif and hand back its pictures, or draw an
//! imported SVG (`svgRaster.ts`). The host
//! drives the page through DevTools commands and checks what each picture
//! shows (`motif/captureHost.ts`); this module owns the window and the pixels.

use crate::{boot::UserData, link::Link, pixels, screen::Gpu};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    cell::{OnceCell, RefCell},
    collections::HashMap,
    error::Error,
    sync::{mpsc, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Manager, Url};
use webview2_com::{
    take_pwstr, CallDevToolsProtocolMethodCompletedHandler, CoreWebView2EnvironmentOptions,
    CreateCoreWebView2CompositionControllerCompletedHandler,
    CreateCoreWebView2EnvironmentCompletedHandler, DownloadStartingEventHandler,
    Microsoft::Web::WebView2::Win32::{
        CreateCoreWebView2EnvironmentWithOptions, ICoreWebView2, ICoreWebView2Controller3,
        ICoreWebView2Environment10, ICoreWebView2EnvironmentOptions, ICoreWebView2_4,
        COREWEBVIEW2_BOUNDS_MODE_USE_RAW_PIXELS, COREWEBVIEW2_COLOR,
        COREWEBVIEW2_PERMISSION_STATE_DENY,
    },
    NavigationCompletedEventHandler, NavigationStartingEventHandler,
    NewWindowRequestedEventHandler, PermissionRequestedEventHandler,
};
use windows::{
    core::{w, Interface, Ref, HSTRING, PWSTR},
    Foundation::TypedEventHandler,
    Graphics::{
        Capture::{
            Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem,
            GraphicsCaptureSession,
        },
        DirectX::DirectXPixelFormat,
        SizeInt32,
    },
    System::{DispatcherQueue, DispatcherQueueController},
    Win32::{
        Foundation::{HWND, RECT},
        Graphics::{Direct3D11::*, Dxgi::Common::*},
        System::WinRT::{
            CreateDispatcherQueueController, Direct3D11::IDirect3DDxgiInterfaceAccess,
            DispatcherQueueOptions, DQTAT_COM_NONE, DQTYPE_THREAD_CURRENT,
        },
        UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, WINDOW_EX_STYLE, WS_POPUP},
    },
    UI::Composition::{Compositor, ContainerVisual},
};
use windows_numerics::Vector2;

type Outcome = Result<Value, Box<dyn Error>>;
type Failure = Box<dyn Error>;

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

/// A page that is drawn but on no screen: WebView2 draws it into `visual`, and
/// Windows hands over each new picture of that.
struct Host {
    hwnd: HWND,
    controller: ICoreWebView2Controller3,
    core: ICoreWebView2,
    visual: ContainerVisual,
    /// Absent from a page of data, whose pictures nobody asks for, and where
    /// Windows gives none: `picture` is what is left then.
    camera: Option<Camera>,
}

impl Drop for Host {
    fn drop(&mut self) {
        unsafe {
            _ = self.controller.Close();
            _ = DestroyWindow(self.hwnd);
        }
    }
}

thread_local! {
    /// By the host's label. They belong to the thread the webviews run on.
    static HOSTS: RefCell<HashMap<String, Host>> = RefCell::default();
    static COMPOSITOR: OnceCell<(Compositor, Option<DispatcherQueueController>)> = const { OnceCell::new() };
}

pub fn run(app: &AppHandle, action: &str, args: Value) -> Outcome {
    if action == "create" {
        return create(app, serde_json::from_value(args)?);
    }
    let label = args["win"].as_str().ok_or("no window named")?.to_owned();
    match action {
        "command" => command(
            app,
            label,
            args["method"].as_str().ok_or("no method")?,
            &args["params"],
        ),
        "size" => {
            let side = |name: &str| args[name].as_f64().ok_or("no size");
            let (width, height) = (side("width")?, side("height")?);
            on_ui(app, move || {
                with_host(&label, |host| host.resize(width, height))
            })?;
            Ok(Value::Null)
        }
        "picture" => picture(app, label),
        "destroy" => {
            on_ui(app, move || {
                let host = HOSTS.with_borrow_mut(|hosts| hosts.remove(&label));
                // Not under the borrow: closing a page can run other events.
                drop(host);
                Ok(())
            })?;
            Ok(Value::Null)
        }
        _ => Err(format!("unknown capture action {action}").into()),
    }
}

/// Runs `work` on the webviews' thread and waits for what it returns.
fn on_ui<T: Send + 'static>(
    app: &AppHandle,
    work: impl FnOnce() -> Result<T, Failure> + Send + 'static,
) -> Result<T, Failure> {
    let (send, receive) = mpsc::channel();
    app.run_on_main_thread(move || {
        _ = send.send(work().map_err(|error| error.to_string()));
    })?;
    Ok(receive.recv_timeout(COMMAND_LIMIT)??)
}

fn with_host<T>(label: &str, work: impl FnOnce(&Host) -> Result<T, Failure>) -> Result<T, Failure> {
    HOSTS.with_borrow(|hosts| work(hosts.get(label).ok_or(format!("no window {label}"))?))
}

fn create(app: &AppHandle, options: Create) -> Outcome {
    let url: Url = options.url.parse()?;
    let data = HSTRING::from(app.state::<UserData>().0.join("Motif capture").as_os_str());
    let (send, receive) = mpsc::channel::<Result<(), String>>();
    let ui = app.clone();
    app.run_on_main_thread(move || {
        let failed = send.clone();
        let made = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(
            move |status, environment| {
                let failed = send.clone();
                let started = status
                    .and_then(|()| environment.ok_or_else(windows::core::Error::empty)?.cast())
                    .and_then(|environment| start(ui, &environment, options, url, send));
                if let Err(error) = started {
                    _ = failed.send(Err(error.to_string()));
                }
                Ok(())
            },
        ));
        let arguments = CoreWebView2EnvironmentOptions::default();
        let asked = unsafe {
            arguments.set_additional_browser_arguments(BROWSER_ARGS.into());
            let arguments: ICoreWebView2EnvironmentOptions = arguments.into();
            // A browser of its own: the arguments are per browser, and nothing a
            // Motif stores meets the editor's page.
            CreateCoreWebView2EnvironmentWithOptions(None, &data, &arguments, &made)
        };
        if let Err(error) = asked {
            _ = failed.send(Err(error.to_string()));
        }
    })?;
    receive
        .recv_timeout(COMMAND_LIMIT)
        .map_err(|_| "the capture window did not load")??;
    Ok(Value::Null)
}

/// Makes the page in a new environment. `ready` hears once it has loaded.
fn start(
    app: AppHandle,
    environment: &ICoreWebView2Environment10,
    options: Create,
    url: Url,
    ready: mpsc::Sender<Result<(), String>>,
) -> windows::core::Result<()> {
    let hwnd = unsafe {
        // Never shown. WebView2 wants a window to belong to.
        CreateWindowExW(
            WINDOW_EX_STYLE(0),
            w!("STATIC"),
            w!("WeftCut Motif"),
            WS_POPUP,
            0,
            0,
            1,
            1,
            None,
            None,
            None,
            None,
        )?
    };
    let made = CreateCoreWebView2CompositionControllerCompletedHandler::create(Box::new(
        move |status, controller| {
            let opened = status.and_then(|()| {
                let controller = controller.ok_or_else(windows::core::Error::empty)?;
                let visual = compositor()?.CreateContainerVisual()?;
                visual.SetIsVisible(true)?;
                unsafe { controller.SetRootVisualTarget(&visual)? };
                let controller: ICoreWebView2Controller3 = controller.cast()?;
                let core = unsafe { controller.CoreWebView2()? };
                Ok(Host {
                    hwnd,
                    controller,
                    core,
                    visual,
                    camera: None,
                })
            });
            let opened = opened.map_err(Failure::from).and_then(|mut host| {
                host.open(&app, &options, &url, &ready)?;
                HOSTS.with_borrow_mut(|hosts| hosts.insert(options.win.clone(), host));
                Ok(())
            });
            if let Err(error) = opened {
                _ = ready.send(Err(error.to_string()));
            }
            Ok(())
        },
    ));
    unsafe {
        let private = environment.CreateCoreWebView2ControllerOptions()?;
        private.SetIsInPrivateModeEnabled(true)?;
        environment.CreateCoreWebView2CompositionControllerWithOptions(hwnd, &private, &made)
    }
}

/// The thread's compositor. It needs a dispatcher queue, which Tauri makes none of.
fn compositor() -> windows::core::Result<Compositor> {
    COMPOSITOR.with(|cell| {
        if let Some((compositor, _)) = cell.get() {
            return Ok(compositor.clone());
        }
        let queue = match DispatcherQueue::GetForCurrentThread() {
            Ok(_) => None,
            Err(_) => Some(unsafe {
                CreateDispatcherQueueController(DispatcherQueueOptions {
                    dwSize: size_of::<DispatcherQueueOptions>() as u32,
                    threadType: DQTYPE_THREAD_CURRENT,
                    apartmentType: DQTAT_COM_NONE,
                })?
            }),
        };
        let compositor = Compositor::new()?;
        _ = cell.set((compositor.clone(), queue));
        Ok(compositor)
    })
}

impl Host {
    fn open(
        &mut self,
        app: &AppHandle,
        options: &Create,
        url: &Url,
        ready: &mpsc::Sender<Result<(), String>>,
    ) -> Result<(), Failure> {
        // A page of data starts empty, and goes nowhere from there.
        let blank = url.as_str() == "about:blank";
        let own_pages = format!("{}/", url.origin().ascii_serialization());
        unsafe {
            // LANDMINE: one page pixel is one picture pixel. At the monitor's scale
            // the emulated 1:1 is a hair off, and the frame marker's pixels blend.
            self.controller.SetShouldDetectMonitorScaleChanges(false)?;
            self.controller
                .SetBoundsMode(COREWEBVIEW2_BOUNDS_MODE_USE_RAW_PIXELS)?;
            self.controller.SetRasterizationScale(1.0)?;
            self.controller
                .SetDefaultBackgroundColor(COREWEBVIEW2_COLOR::default())?;
            self.controller.SetIsVisible(true)?;
            // Nothing a Motif opens reaches the screen or the disk.
            self.core
                .Settings()?
                .SetAreDefaultScriptDialogsEnabled(false)?;
            let mut token = 0;
            self.core.add_PermissionRequested(
                &PermissionRequestedEventHandler::create(Box::new(|_, request| match request {
                    Some(request) => request.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY),
                    None => Ok(()),
                })),
                &mut token,
            )?;
            self.core.add_NewWindowRequested(
                &NewWindowRequestedEventHandler::create(Box::new(|_, request| match request {
                    Some(request) => request.SetHandled(true),
                    None => Ok(()),
                })),
                &mut token,
            )?;
            self.core.cast::<ICoreWebView2_4>()?.add_DownloadStarting(
                &DownloadStartingEventHandler::create(Box::new(|_, download| match download {
                    Some(download) => download.SetCancel(true),
                    None => Ok(()),
                })),
                &mut token,
            )?;
            // The window's own page, and the frames in it.
            let stay = NavigationStartingEventHandler::create(Box::new(move |_, navigation| {
                let Some(navigation) = navigation else {
                    return Ok(());
                };
                let mut to = PWSTR::null();
                navigation.Uri(&mut to)?;
                navigation.SetCancel(!take_pwstr(to).starts_with(&own_pages))
            }));
            self.core.add_NavigationStarting(&stay, &mut token)?;
            self.core.add_FrameNavigationStarting(&stay, &mut token)?;
        }
        self.resize(options.width, options.height)?;
        if blank {
            _ = ready.send(Ok(()));
            return Ok(());
        }
        match Camera::start(app.clone(), options.win.clone(), &self.visual) {
            Ok(camera) => self.camera = Some(camera),
            Err(error) => eprintln!("[capture] no pictures from the compositor: {error}"),
        }
        let ready = ready.clone();
        unsafe {
            self.core.add_NavigationCompleted(
                &NavigationCompletedEventHandler::create(Box::new(move |_, _| {
                    _ = ready.send(Ok(()));
                    Ok(())
                })),
                &mut 0,
            )?;
            self.core.Navigate(&HSTRING::from(url.as_str()))?;
        }
        Ok(())
    }

    fn resize(&self, width: f64, height: f64) -> Result<(), Failure> {
        let size = SizeInt32 {
            Width: (width.round() as i32).max(1),
            Height: (height.round() as i32).max(1),
        };
        unsafe {
            self.controller.SetBounds(RECT {
                right: size.Width,
                bottom: size.Height,
                ..Default::default()
            })?;
        }
        self.visual.SetSize(Vector2 {
            X: size.Width as f32,
            Y: size.Height as f32,
        })?;
        if let Some(camera) = &self.camera {
            camera
                .pool
                .Recreate(&camera.gpu.winrt, FORMAT, POOL, size)?;
        }
        Ok(())
    }
}

const FORMAT: DirectXPixelFormat = DirectXPixelFormat::B8G8R8A8UIntNormalized;
/// One picture being read and the next one drawn.
const POOL: i32 = 2;

/// Sends the host every new picture of a visual, as premultiplied BGRA, what
/// the Motif frame store holds.
struct Camera {
    gpu: Gpu,
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
}

impl Drop for Camera {
    fn drop(&mut self) {
        _ = self.session.Close();
        _ = self.pool.Close();
    }
}

impl Camera {
    fn start(app: AppHandle, label: String, visual: &ContainerVisual) -> Result<Self, Failure> {
        let gpu = Gpu::new()?;
        let item = GraphicsCaptureItem::CreateFromVisual(visual)?;
        let pool =
            Direct3D11CaptureFramePool::CreateFreeThreaded(&gpu.winrt, FORMAT, POOL, item.Size()?)?;
        let reader = Mutex::new(Reader {
            device: gpu.device.clone(),
            context: gpu.context.clone(),
            copy: None,
        });
        pool.FrameArrived(&TypedEventHandler::new(
            move |pool: Ref<Direct3D11CaptureFramePool>, _| {
                // One at a time, so the host gets the pictures in their order.
                let Ok(mut reader) = reader.lock() else {
                    return Ok(());
                };
                let Ok(frame) = pool.ok()?.TryGetNextFrame() else {
                    return Ok(());
                };
                if let Err(error) = reader.send(&app, &label, &frame) {
                    eprintln!("[capture] a picture was lost: {error}");
                }
                frame.Close()
            },
        ))?;
        let session = pool.CreateCaptureSession(&item)?;
        session.StartCapture()?;
        Ok(Self { gpu, pool, session })
    }
}

struct Reader {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    /// Where the processor can read a picture, of the last one's size.
    copy: Option<(ID3D11Texture2D, u32, u32)>,
}

impl Reader {
    fn send(
        &mut self,
        app: &AppHandle,
        label: &str,
        frame: &Direct3D11CaptureFrame,
    ) -> Result<(), Failure> {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        let texture: ID3D11Texture2D = unsafe {
            let texture = frame.Surface()?.cast::<IDirect3DDxgiInterfaceAccess>()?;
            let texture: ID3D11Texture2D = texture.GetInterface()?;
            texture.GetDesc(&mut desc);
            texture
        };
        let (width, height) = (desc.Width, desc.Height);
        // Around a change of size the two differ: that picture is cut or padded.
        let drawn = frame.ContentSize()?;
        if (drawn.Width as u32, drawn.Height as u32) != (width, height) {
            return Ok(());
        }
        let copy = match &self.copy {
            Some((copy, w, h)) if (*w, *h) == (width, height) => copy.clone(),
            _ => {
                let mut copy = None;
                let desc = D3D11_TEXTURE2D_DESC {
                    Width: width,
                    Height: height,
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    Usage: D3D11_USAGE_STAGING,
                    CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                    ..Default::default()
                };
                unsafe { self.device.CreateTexture2D(&desc, None, Some(&mut copy))? };
                let copy: ID3D11Texture2D = copy.ok_or("no texture")?;
                self.copy = Some((copy.clone(), width, height));
                copy
            }
        };
        let row = width as usize * 4;
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        // SAFETY: the mapped picture holds `height` rows, `RowPitch` apart.
        let sent = unsafe {
            self.context.CopyResource(&copy, &texture);
            self.context
                .Map(&copy, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
            let sent = pixels::hand_over(app, width, height, |out| {
                for (y, line) in out.chunks_exact_mut(row).enumerate() {
                    line.copy_from_slice(std::slice::from_raw_parts(
                        mapped.pData.cast::<u8>().add(y * mapped.RowPitch as usize),
                        row,
                    ));
                }
            });
            self.context.Unmap(&copy, 0);
            sent?
        };
        paint(app, label, sent);
        Ok(())
    }
}

/// Tells the host about a picture of window `label`.
fn paint(app: &AppHandle, label: &str, mut picture: Value) {
    picture["event"] = json!("paint");
    picture["win"] = json!(label);
    if let Some(link) = app.try_state::<Link>() {
        link.event(picture);
    }
}

/// Runs one DevTools command in the window and returns its result.
fn command(app: &AppHandle, label: String, method: &str, params: &Value) -> Outcome {
    let (send, receive) = mpsc::channel::<Result<String, String>>();
    let (method, params) = (HSTRING::from(method), HSTRING::from(params.to_string()));
    on_ui(app, move || {
        let done =
            CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |status, result| {
                _ = send.send(match status {
                    Ok(()) => Ok(result),
                    Err(error) => Err(format!("{error} {result}")),
                });
                Ok(())
            }));
        let core = with_host(&label, |host| Ok(host.core.clone()))?;
        unsafe { core.CallDevToolsProtocolMethod(&method, &params, &done)? };
        Ok(())
    })?;
    Ok(serde_json::from_str(
        &receive.recv_timeout(COMMAND_LIMIT)??,
    )?)
}

/// Draws the page now and sends the picture. Three times as slow as the
/// camera, and for when it is silent: Windows composes nothing while no
/// display is on.
fn picture(app: &AppHandle, label: String) -> Outcome {
    let shot = command(
        app,
        label.clone(),
        "Page.captureScreenshot",
        &json!({ "format": "png", "optimizeForSpeed": true }),
    )?;
    let png = base64::Engine::decode(
        &base64::prelude::BASE64_STANDARD,
        shot["data"].as_str().ok_or("no picture")?,
    )?;
    let (width, height, bgra) = decode(&png)?;
    let sent = pixels::hand_over(app, width, height, |out| out.copy_from_slice(&bgra))?;
    paint(app, &label, sent);
    Ok(Value::Null)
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
