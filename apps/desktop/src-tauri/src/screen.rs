//! Screen and window capture with the system's sound, for the recorder and the
//! color picker. WebView2 shows its own source picker for `getDisplayMedia` and
//! gives an app no way to answer it, so the pictures and the sound are captured
//! here and the page makes tracks of them (`src/shell/display-media.ts`).

use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::HashMap,
    error::Error,
    mem::ManuallyDrop,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicI32, Ordering},
        mpsc, Arc, LazyLock, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, WebviewWindow};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Environment12, ICoreWebView2SharedBuffer, ICoreWebView2_17,
    COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_WRITE,
};
use windows::{
    core::{factory, implement, Interface, BOOL, HSTRING},
    Foundation::TypedEventHandler,
    Graphics::{
        Capture::{Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem},
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
        SizeInt32,
    },
    Win32::{
        Foundation::{HMODULE, HWND, LPARAM, POINT, RECT},
        Graphics::{
            Direct3D::D3D_DRIVER_TYPE_HARDWARE,
            Direct3D11::*,
            Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED},
            Dxgi::{Common::*, IDXGIDevice},
            Gdi::*,
        },
        Media::Audio::*,
        System::{
            Com::{
                CoInitializeEx,
                StructuredStorage::{
                    PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0,
                },
                BLOB, COINIT_MULTITHREADED,
            },
            Performance::{QueryPerformanceCounter, QueryPerformanceFrequency},
            Variant::VT_BLOB,
            WinRT::{
                Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess},
                Graphics::Capture::IGraphicsCaptureItemInterop,
            },
        },
        UI::WindowsAndMessaging::*,
    },
};

type Outcome = Result<Value, Box<dyn Error>>;
type Failure = Box<dyn Error + Send + Sync>;

/// Raised to end a capture, by its window and the page's number for it.
static CAPTURES: LazyLock<Mutex<HashMap<(String, u64), Arc<AtomicBool>>>> =
    LazyLock::new(Mutex::default);

pub fn run(app: &AppHandle, action: &str, args: Value) -> Outcome {
    match action {
        "sources" => {
            let displays = crate::boot::displays(app)?;
            Ok(json!({ "displays": displays, "windows": windows() }))
        }
        "shot" => shot(app, args["display"].as_u64().ok_or("no display")?),
        "cursor" => {
            let mut at = POINT::default();
            unsafe { GetCursorPos(&mut at)? };
            Ok(json!({ "x": at.x, "y": at.y }))
        }
        "start" => start(app, serde_json::from_value(args)?),
        "stop" => {
            let win = args["win"].as_str().ok_or("no window named")?;
            let capture = args["capture"].as_u64();
            CAPTURES
                .lock()
                .map_err(|_| "captures are lost")?
                .retain(|(of, id), stop| {
                    let ends = of == win && capture.is_none_or(|one| one == *id);
                    stop.fetch_or(ends, Ordering::Relaxed);
                    !ends
                });
            Ok(Value::Null)
        }
        _ => Err(format!("unknown screen action {action}").into()),
    }
}

// --- Sources -----------------------------------------------------------------

/// The windows a user would name: on screen, titled, and not the shell's own.
fn windows() -> Vec<Value> {
    unsafe extern "system" fn each(window: HWND, found: LPARAM) -> BOOL {
        let found = unsafe { &mut *(found.0 as *mut Vec<Value>) };
        let mut cloaked = 0u32;
        let mut class = [0u16; 64];
        let mut title = [0u16; 512];
        unsafe {
            _ = DwmGetWindowAttribute(window, DWMWA_CLOAKED, (&raw mut cloaked).cast(), 4);
            let length = GetClassNameW(window, &mut class) as usize;
            let class = String::from_utf16_lossy(&class[..length]);
            let length = GetWindowTextW(window, &mut title) as usize;
            let title = String::from_utf16_lossy(&title[..length]);
            let tool = GetWindowLongPtrW(window, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW.0 != 0;
            if IsWindowVisible(window).as_bool()
                && !IsIconic(window).as_bool()
                && cloaked == 0
                && !tool
                && !title.trim().is_empty()
                && !["Progman", "Button"].contains(&class.as_str())
            {
                found.push(json!({ "id": window.0 as isize, "name": title }));
            }
        }
        true.into()
    }
    let mut found: Vec<Value> = Vec::new();
    _ = unsafe { EnumWindows(Some(each), LPARAM(&raw mut found as isize)) };
    found
}

/// The display's rectangle in physical pixels.
fn display_rect(app: &AppHandle, display: u64) -> Result<RECT, Box<dyn Error>> {
    let monitors = app.available_monitors()?;
    let monitor = monitors
        .get(usize::try_from(display)?)
        .ok_or("the display is gone")?;
    let (at, size) = (monitor.position(), monitor.size());
    Ok(RECT {
        left: at.x,
        top: at.y,
        right: at.x + i32::try_from(size.width)?,
        bottom: at.y + i32::try_from(size.height)?,
    })
}

/// What the display shows now, as BGRA in a file: the link to the host is text.
fn shot(app: &AppHandle, display: u64) -> Outcome {
    let rect = display_rect(app, display)?;
    let (width, height) = (rect.right - rect.left, rect.bottom - rect.top);
    let mut pixels = vec![0u8; usize::try_from(width * height * 4)?];
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            // Rows from the top.
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            ..Default::default()
        },
        ..Default::default()
    };
    let copied = unsafe {
        let screen = GetDC(None);
        let memory = CreateCompatibleDC(Some(screen));
        let bitmap = CreateCompatibleBitmap(screen, width, height);
        let before = SelectObject(memory, bitmap.into());
        let drawn = BitBlt(
            memory,
            0,
            0,
            width,
            height,
            Some(screen),
            rect.left,
            rect.top,
            SRCCOPY,
        );
        SelectObject(memory, before);
        let rows = GetDIBits(
            memory,
            bitmap,
            0,
            height as u32,
            Some(pixels.as_mut_ptr().cast()),
            &raw const info as *mut _,
            DIB_RGB_COLORS,
        );
        _ = DeleteObject(bitmap.into());
        _ = DeleteDC(memory);
        ReleaseDC(None, screen);
        drawn.is_ok() && rows == height
    };
    if !copied {
        return Err("the display could not be read".into());
    }
    // GDI leaves the fourth byte at 0.
    pixels.chunks_exact_mut(4).for_each(|pixel| pixel[3] = 255);
    let file: PathBuf = std::env::temp_dir().join(format!(
        "weftcut-{}-display{display}.bgra",
        std::process::id()
    ));
    std::fs::write(&file, pixels)?;
    Ok(json!({ "width": width, "height": height, "file": file }))
}

// --- Capture -----------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Start {
    win: String,
    /// The page's number for it, unique in that window.
    capture: u64,
    /// `screen:<display>:0` or `window:<handle>:0`.
    source: String,
    max_height: Option<u32>,
    fps: f64,
    audio: bool,
}

/// Answers once the capture runs. It ends on `stop`, with its source, or with
/// the window that shows it.
fn start(app: &AppHandle, ask: Start) -> Outcome {
    let window = app
        .get_webview_window(&ask.win)
        .ok_or("the window is gone")?;
    let mut parts = ask.source.split(':');
    let (kind, id) = (parts.next(), parts.next().ok_or("no source")?);
    let mut shown = None;
    let item = unsafe {
        let interop = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
        if kind == Some("screen") {
            let rect = display_rect(app, id.parse()?)?;
            let inside = POINT {
                x: rect.left,
                y: rect.top,
            };
            interop.CreateForMonitor(MonitorFromPoint(inside, MONITOR_DEFAULTTONEAREST))
        } else {
            shown = Some(id.parse::<isize>()?);
            interop.CreateForWindow(HWND(id.parse::<isize>()? as *mut _))
        }
    };
    let item: GraphicsCaptureItem = item?;
    let stop = Arc::new(AtomicBool::new(false));
    CAPTURES
        .lock()
        .map_err(|_| "captures are lost")?
        .insert((ask.win.clone(), ask.capture), stop.clone());
    let page = Page {
        window,
        capture: ask.capture,
        stop,
    };
    let started = page.run("sound", ask.audio, sound).and_then(|()| {
        let interval = Duration::from_secs_f64(1.0 / ask.fps.clamp(1.0, 240.0));
        page.run("picture", true, move |page, ready| {
            pictures(page, &item, shown, ask.max_height, interval, ready)
        })
    });
    if let Err(error) = started {
        page.stop.store(true, Ordering::Relaxed);
        return Err(error.into());
    }
    Ok(Value::Null)
}

/// The page a capture goes to.
#[derive(Clone)]
struct Page {
    window: WebviewWindow,
    capture: u64,
    stop: Arc<AtomicBool>,
}

impl Page {
    /// Runs `work` on a thread of its own and waits until it says it is ready.
    /// The end of either thread ends the capture.
    fn run(
        &self,
        what: &'static str,
        wanted: bool,
        work: impl FnOnce(&Self, &dyn Fn()) -> Result<(), Failure> + Send + 'static,
    ) -> Result<(), String> {
        if !wanted {
            return Ok(());
        }
        let (send, receive) = mpsc::channel::<Result<(), String>>();
        let page = self.clone();
        std::thread::spawn(move || {
            _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            let result = work(&page, &|| _ = send.send(Ok(())));
            page.stop.store(true, Ordering::Relaxed);
            if let Err(error) = &result {
                _ = send.send(Err(format!("{what}: {error}")));
            }
            page.post(json!({ "ended": what }));
        });
        receive
            .recv_timeout(Duration::from_secs(10))
            .unwrap_or_else(|_| Err(format!("{what}: no answer")))
    }

    fn live(&self) -> bool {
        let app = self.window.app_handle();
        !self.stop.load(Ordering::Relaxed) && app.get_webview_window(self.window.label()).is_some()
    }

    fn post(&self, mut message: Value) {
        message["capture"] = self.capture.into();
        let message = HSTRING::from(message.to_string());
        _ = self.window.with_webview(move |webview| {
            _ = unsafe {
                webview
                    .controller()
                    .CoreWebView2()
                    .and_then(|core| core.PostWebMessageAsJson(&message))
            };
        });
    }
}

/// Milliseconds on the clock the page's `performance.now()` runs on, from
/// another zero.
fn now_ms() -> f64 {
    let (mut count, mut frequency) = (0, 0);
    unsafe {
        _ = QueryPerformanceCounter(&mut count);
        _ = QueryPerformanceFrequency(&mut frequency);
    }
    count as f64 * 1000.0 / frequency as f64
}

// --- Pictures ----------------------------------------------------------------

/// Pictures on their way to the page. A slot is the shell's while its flag is 0
/// and the page's while it is 1; the flags lead the buffer.
const SLOTS: usize = 3;
const FLAGS: usize = 64;

thread_local! {
    /// The buffers belong to the thread the webviews run on.
    static BUFFERS: RefCell<HashMap<(String, u64), ICoreWebView2SharedBuffer>> = RefCell::default();
}

/// Memory the page reads too.
struct Shared {
    page: Page,
    memory: *mut u8,
    size: usize,
}

impl Shared {
    fn new(page: &Page, size: usize) -> Result<Self, Failure> {
        let (send, receive) = mpsc::channel();
        let key = (page.window.label().to_owned(), page.capture);
        let about = HSTRING::from(json!({ "capture": page.capture, "size": size }).to_string());
        page.window.with_webview(move |webview| {
            let made = || unsafe {
                let buffer = webview
                    .environment()
                    .cast::<ICoreWebView2Environment12>()?
                    .CreateSharedBuffer((FLAGS + SLOTS * size) as u64)?;
                let mut memory = std::ptr::null_mut();
                buffer.Buffer(&mut memory)?;
                webview
                    .controller()
                    .CoreWebView2()?
                    .cast::<ICoreWebView2_17>()?
                    .PostSharedBufferToScript(
                        &buffer,
                        COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_WRITE,
                        &about,
                    )?;
                BUFFERS.with_borrow_mut(|buffers| buffers.insert(key, buffer));
                windows::core::Result::Ok(memory as usize)
            };
            _ = send.send(made());
        })?;
        let memory = receive.recv_timeout(Duration::from_secs(5))??;
        Ok(Self {
            page: page.clone(),
            memory: memory as *mut u8,
            size,
        })
    }

    fn flag(&self, slot: usize) -> &AtomicI32 {
        // SAFETY: the flags lead the buffer, aligned, and live as long as it does.
        unsafe { &*self.memory.cast::<AtomicI32>().add(slot) }
    }

    fn free(&self) -> Option<usize> {
        (0..SLOTS).find(|slot| self.flag(*slot).load(Ordering::Acquire) == 0)
    }

    fn slot(&mut self, slot: usize) -> &mut [u8] {
        // SAFETY: inside the buffer, and the page leaves a free slot alone.
        unsafe {
            std::slice::from_raw_parts_mut(self.memory.add(FLAGS + slot * self.size), self.size)
        }
    }
}

impl Drop for Shared {
    fn drop(&mut self) {
        let (key, memory) = (
            (self.page.window.label().to_owned(), self.page.capture),
            self.memory as usize,
        );
        _ = self.page.window.app_handle().run_on_main_thread(move || {
            BUFFERS.with_borrow_mut(|buffers| {
                // Its successor for another size may be there already.
                let mut held = std::ptr::null_mut();
                let mine = buffers.get(&key).is_some_and(|buffer| {
                    unsafe { buffer.Buffer(&mut held) }.is_ok() && held as usize == memory
                });
                if mine {
                    buffers.remove(&key);
                }
            });
        });
    }
}

fn pictures(
    page: &Page,
    item: &GraphicsCaptureItem,
    shown: Option<isize>,
    max_height: Option<u32>,
    interval: Duration,
    ready: &dyn Fn(),
) -> Result<(), Failure> {
    let gpu = Gpu::new()?;
    let mut size = item.Size()?;
    const FORMAT: DirectXPixelFormat = DirectXPixelFormat::B8G8R8A8UIntNormalized;
    // One the system draws, one waiting here, one spare.
    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(&gpu.winrt, FORMAT, 3, size)?;
    let (send, receive) = mpsc::channel();
    pool.FrameArrived(&TypedEventHandler::new(move |_, _| {
        _ = send.send(());
        Ok(())
    }))?;
    let session = pool.CreateCaptureSession(item)?;
    // The yellow frame around the source; an older Windows always draws it.
    _ = session.SetIsBorderRequired(false);
    session.StartCapture()?;
    ready();

    let mut converter: Option<Converter> = None;
    let mut waiting: Option<Direct3D11CaptureFrame> = None;
    let mut due = Instant::now();
    // LANDMINE: the item's own `Closed` event does not come on this thread when
    // the window closes; asking Windows about the window does tell.
    let gone =
        || shown.is_some_and(|window| !unsafe { IsWindow(Some(HWND(window as *mut _))) }.as_bool());
    while page.live() && !gone() {
        // The source sends a picture only when it changes, so the newest one is
        // kept until it can go: it may be the last for a long time.
        let wait = if waiting.is_some() {
            Duration::from_millis(2)
        } else {
            Duration::from_millis(100)
        };
        _ = receive.recv_timeout(wait);
        while let Ok(frame) = pool.TryGetNextFrame() {
            waiting = Some(frame);
        }
        let Some(frame) = waiting.take_if(|_| Instant::now() >= due) else {
            continue;
        };
        let content = frame.ContentSize()?;
        if content.Width < 2 || content.Height < 2 {
            continue;
        }
        if converter.as_ref().is_none_or(|made| made.from != content) {
            converter = Some(Converter::new(&gpu, page, content, max_height)?);
        }
        if let Some(converter) = converter.as_mut() {
            if converter.send(&gpu, page, &frame)? {
                due = Instant::now() + interval.mul_f64(0.9);
            } else {
                waiting = Some(frame);
            }
        }
        if content != size {
            size = content;
            waiting = None;
            pool.Recreate(&gpu.winrt, FORMAT, 3, size)?;
        }
    }
    session.Close()?;
    pool.Close()?;
    Ok(())
}

struct Gpu {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    winrt: IDirect3DDevice,
}

impl Gpu {
    fn new() -> windows::core::Result<Self> {
        let (mut device, mut context) = (None, None);
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )?;
        }
        let device: ID3D11Device = device.expect("a device was made");
        let context: ID3D11DeviceContext = context.expect("and its context");
        // The capture draws into the pool from its own thread.
        _ = unsafe {
            context
                .cast::<ID3D11Multithread>()?
                .SetMultithreadProtected(true)
        };
        let winrt =
            unsafe { CreateDirect3D11DeviceFromDXGIDevice(&device.cast::<IDXGIDevice>()?)? }
                .cast()?;
        Ok(Self {
            device,
            context,
            winrt,
        })
    }
}

/// Scales a picture and makes it NV12 on the GPU, then copies it to the page.
/// ponytail: needs a GPU with a video processor, which every one but a virtual
/// machine's has; without it a capture fails to start.
struct Converter {
    from: SizeInt32,
    width: u32,
    height: u32,
    video: ID3D11VideoContext,
    device: ID3D11VideoDevice,
    ways: ID3D11VideoProcessorEnumerator,
    processor: ID3D11VideoProcessor,
    drawn: ID3D11Texture2D,
    view: ID3D11VideoProcessorOutputView,
    readable: ID3D11Texture2D,
    shared: Shared,
}

/// 4:2:0 needs even sides.
fn fitted(width: u32, height: u32, max_height: Option<u32>) -> (u32, u32) {
    let scale = max_height.map_or(1.0, |max| (f64::from(max) / f64::from(height)).min(1.0));
    let side = |length: u32| (((f64::from(length) * scale).round() as u32) & !1).max(2);
    (side(width), side(height))
}

impl Converter {
    fn new(
        gpu: &Gpu,
        page: &Page,
        from: SizeInt32,
        max_height: Option<u32>,
    ) -> Result<Self, Failure> {
        let (in_width, in_height) = (from.Width as u32, from.Height as u32);
        let (width, height) = fitted(in_width, in_height, max_height);
        let texture = |usage, bind: u32, cpu: u32| -> windows::core::Result<ID3D11Texture2D> {
            let mut made = None;
            let desc = D3D11_TEXTURE2D_DESC {
                Width: width,
                Height: height,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_NV12,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: usage,
                BindFlags: bind,
                CPUAccessFlags: cpu,
                MiscFlags: 0,
            };
            unsafe { gpu.device.CreateTexture2D(&desc, None, Some(&mut made))? };
            Ok(made.expect("a texture was made"))
        };
        let drawn = texture(D3D11_USAGE_DEFAULT, D3D11_BIND_RENDER_TARGET.0 as u32, 0)?;
        let readable = texture(D3D11_USAGE_STAGING, 0, D3D11_CPU_ACCESS_READ.0 as u32)?;
        let device: ID3D11VideoDevice = gpu.device.cast()?;
        let video: ID3D11VideoContext = gpu.context.cast()?;
        let rate = DXGI_RATIONAL {
            Numerator: 60,
            Denominator: 1,
        };
        let mut view = None;
        let (ways, processor) = unsafe {
            let ways =
                device.CreateVideoProcessorEnumerator(&D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
                    InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                    InputFrameRate: rate,
                    InputWidth: in_width,
                    InputHeight: in_height,
                    OutputFrameRate: rate,
                    OutputWidth: width,
                    OutputHeight: height,
                    Usage: D3D11_VIDEO_USAGE_PLAYBACK_NORMAL,
                })?;
            let processor = device.CreateVideoProcessor(&ways, 0)?;
            let target = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                ..Default::default()
            };
            device.CreateVideoProcessorOutputView(&drawn, &ways, &target, Some(&mut view))?;
            // What the page tags the frames as.
            let color: ID3D11VideoContext1 = video.cast()?;
            color.VideoProcessorSetStreamColorSpace1(
                &processor,
                0,
                DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
            );
            color.VideoProcessorSetOutputColorSpace1(
                &processor,
                DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709,
            );
            video.VideoProcessorSetStreamAutoProcessingMode(&processor, 0, false);
            // The pool's textures can be larger than what the source fills.
            let part = RECT {
                left: 0,
                top: 0,
                right: from.Width,
                bottom: from.Height,
            };
            video.VideoProcessorSetStreamSourceRect(&processor, 0, true, Some(&part));
            (ways, processor)
        };
        let shared = Shared::new(page, (width * height * 3 / 2) as usize)?;
        Ok(Self {
            from,
            width,
            height,
            video,
            device,
            ways,
            processor,
            drawn,
            readable,
            shared,
            view: view.expect("a view was made"),
        })
    }

    /// False while the page holds every slot.
    fn send(
        &mut self,
        gpu: &Gpu,
        page: &Page,
        frame: &Direct3D11CaptureFrame,
    ) -> Result<bool, Failure> {
        let Some(slot) = self.shared.free() else {
            return Ok(false);
        };
        let (width, height) = (self.width as usize, self.height as usize);
        unsafe {
            let picture: ID3D11Texture2D = frame
                .Surface()?
                .cast::<IDirect3DDxgiInterfaceAccess>()?
                .GetInterface()?;
            let mut input = None;
            let desc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
                ..Default::default()
            };
            self.device.CreateVideoProcessorInputView(
                &picture,
                &self.ways,
                &desc,
                Some(&mut input),
            )?;
            let mut stream = D3D11_VIDEO_PROCESSOR_STREAM {
                Enable: true.into(),
                pInputSurface: ManuallyDrop::new(input),
                ..Default::default()
            };
            let drawn = self.video.VideoProcessorBlt(
                &self.processor,
                &self.view,
                0,
                std::slice::from_ref(&stream),
            );
            ManuallyDrop::drop(&mut stream.pInputSurface);
            drawn?;
            gpu.context.CopyResource(&self.readable, &self.drawn);
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            gpu.context
                .Map(&self.readable, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
            let pitch = mapped.RowPitch as usize;
            // The colors follow the brightness, half as many rows of the same length.
            for (row, out) in self.shared.slot(slot).chunks_exact_mut(width).enumerate() {
                let from = mapped.pData.cast::<u8>().add(row * pitch);
                out.copy_from_slice(std::slice::from_raw_parts(from, width));
            }
            gpu.context.Unmap(&self.readable, 0);
        }
        self.shared.flag(slot).store(1, Ordering::Release);
        page.post(json!({ "slot": slot, "width": width, "height": height }));
        Ok(true)
    }
}

// --- Sound -------------------------------------------------------------------

const RATE: u32 = 48_000;
const CHANNELS: u16 = 2;

#[implement(IActivateAudioInterfaceCompletionHandler)]
struct Activated(mpsc::Sender<()>);
impl IActivateAudioInterfaceCompletionHandler_Impl for Activated_Impl {
    fn ActivateCompleted(
        &self,
        _: windows::core::Ref<IActivateAudioInterfaceAsyncOperation>,
    ) -> windows::core::Result<()> {
        _ = self.0.send(());
        Ok(())
    }
}

/// What the computer plays, without this app's own sound.
fn sound_client() -> Result<IAudioClient, Failure> {
    let mut wanted = AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        ..Default::default()
    };
    wanted.Anonymous.ProcessLoopbackParams = AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
        TargetProcessId: std::process::id(),
        ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
    };
    // Never dropped: its blob is on this stack, not the system's to free.
    let wanted = ManuallyDrop::new(PROPVARIANT {
        Anonymous: PROPVARIANT_0 {
            Anonymous: ManuallyDrop::new(PROPVARIANT_0_0 {
                vt: VT_BLOB,
                Anonymous: PROPVARIANT_0_0_0 {
                    blob: BLOB {
                        cbSize: size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
                        pBlobData: (&raw mut wanted).cast(),
                    },
                },
                ..Default::default()
            }),
        },
    });
    let (send, receive) = mpsc::channel();
    let done: IActivateAudioInterfaceCompletionHandler = Activated(send).into();
    unsafe {
        let asked = ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            &IAudioClient::IID,
            Some(&raw const *wanted),
            &done,
        )?;
        receive.recv_timeout(Duration::from_secs(5))?;
        let (mut result, mut client) = (windows::core::HRESULT(0), None);
        asked.GetActivateResult(&mut result, &mut client)?;
        result.ok()?;
        Ok(client.ok_or("no audio client")?.cast()?)
    }
}

fn sound(page: &Page, ready: &dyn Fn()) -> Result<(), Failure> {
    const FLOAT: u16 = 3;
    let frame = CHANNELS * 4;
    let format = WAVEFORMATEX {
        wFormatTag: FLOAT,
        nChannels: CHANNELS,
        nSamplesPerSec: RATE,
        nAvgBytesPerSec: RATE * u32::from(frame),
        nBlockAlign: frame,
        wBitsPerSample: 32,
        cbSize: 0,
    };
    let client = sound_client()?;
    let capture: IAudioCaptureClient = unsafe {
        // In 100 ns: a fifth of a second.
        client.Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_LOOPBACK,
            2_000_000,
            0,
            &format,
            None,
        )?;
        let capture = client.GetService()?;
        client.Start()?;
        capture
    };
    ready();
    while page.live() {
        std::thread::sleep(Duration::from_millis(10));
        while unsafe { capture.GetNextPacketSize()? } > 0 {
            let (mut data, mut frames, mut flags, mut at) = (std::ptr::null_mut(), 0, 0, 0);
            let samples = unsafe {
                capture.GetBuffer(&mut data, &mut frames, &mut flags, None, Some(&mut at))?;
                let bytes = frames as usize * usize::from(frame);
                let samples = if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 {
                    vec![0; bytes]
                } else {
                    std::slice::from_raw_parts(data, bytes).to_vec()
                };
                capture.ReleaseBuffer(frames)?;
                samples
            };
            let now = now_ms();
            // Its time is in 100 ns, or 0 where Windows gives none.
            let at = if at == 0 {
                now - f64::from(frames) * 1000.0 / f64::from(RATE)
            } else {
                at as f64 / 10_000.0
            };
            page.post(json!({
                "sound": base64::Engine::encode(&base64::prelude::BASE64_STANDARD, samples),
                "rate": RATE, "channels": CHANNELS, "age": now - at, "now": now,
            }));
        }
    }
    unsafe { client.Stop()? };
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_picture_keeps_its_shape_and_even_sides() {
        assert_eq!(super::fitted(1920, 1080, None), (1920, 1080));
        assert_eq!(super::fitted(1921, 1081, None), (1920, 1080));
        assert_eq!(super::fitted(1920, 1080, Some(720)), (1280, 720));
        // Never enlarged.
        assert_eq!(super::fitted(640, 360, Some(720)), (640, 360));
        assert_eq!(super::fitted(1, 1, Some(720)), (2, 2));
    }
}
