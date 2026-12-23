//! The host process: started here, spoken to over its standard streams. A
//! request is a line that begins with `MARK`; every other line is its log.
//! The host's end is `apps/desktop/src/shell/shell.ts`.

use crate::{boot::Boot, commands};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    error::Error,
    fs::File,
    io::{BufRead, BufReader, Write},
    os::windows::io::{AsHandle, OwnedHandle},
    process::{ChildStdin, Command, Stdio},
    sync::Mutex,
};
use tauri::{AppHandle, Manager};

const MARK: char = '\x1e';

#[derive(Deserialize)]
struct Request {
    id: u64,
    cmd: String,
    args: Value,
}

pub struct Link {
    /// The host process, to give it handles (`pixels.rs`).
    pub host: OwnedHandle,
    stdin: Mutex<ChildStdin>,
}

impl Link {
    pub fn start(app: AppHandle, boot: &Boot) -> Result<Self, Box<dyn Error>> {
        let host = boot.resources.join("host");
        let mut log = File::create(boot.user_data().join("host.log"))?;
        // The addons load before the host's own code runs, and the engines it
        // starts inherit this, so the Visual C++ runtime is found from here.
        let mut path = boot.resources.join("vcruntime").into_os_string();
        if let Some(inherited) = std::env::var_os("PATH") {
            path.push(";");
            path.push(inherited);
        }
        let mut command = Command::new(boot.resources.join("node.exe"));
        // The E2E suite reaches the host through Node's inspector, whose address
        // Node writes to the log.
        #[cfg(debug_assertions)]
        if std::env::var_os("WEFTCUT_E2E").is_some() {
            command.arg("--inspect=127.0.0.1:0");
        }
        command
            .arg(host.join("index.js"))
            .env("WEFTCUT_SHELL_BOOT", serde_json::to_string(boot)?)
            .env("PATH", path)
            // Node keeps its scripts compiled here from one start to the next.
            .env("NODE_COMPILE_CACHE", boot.user_data().join("code-cache"))
            .env_remove("NODE_OPTIONS")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(log.try_clone()?);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command.spawn()?;
        let host = child.as_handle().try_clone_to_owned()?;
        let stdin = child.stdin.take().ok_or("the host has no stdin")?;
        let stdout = child.stdout.take().ok_or("the host has no stdout")?;
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).split(b'\n').map_while(Result::ok) {
                let line = String::from_utf8_lossy(&line);
                match line.strip_prefix(MARK).map(serde_json::from_str::<Request>) {
                    Some(Ok(request)) => {
                        let app = app.clone();
                        // Its own thread: a dialog waits for the user.
                        std::thread::spawn(move || answer(&app, request));
                    }
                    Some(Err(error)) => _ = writeln!(log, "[shell] unreadable request: {error}"),
                    None => _ = writeln!(log, "{}", line.trim_end()),
                }
            }
            let code = child
                .wait()
                .ok()
                .and_then(|status| status.code())
                .unwrap_or(1);
            _ = writeln!(log, "[shell] host ended with code {code}");
            app.exit(code);
        });
        Ok(Self {
            host,
            stdin: Mutex::new(stdin),
        })
    }

    /// Tells the host about `event`. A host that is gone is noticed by the
    /// reader above, so a failed write needs no answer here.
    pub fn event(&self, event: Value) {
        if let Ok(mut stdin) = self.stdin.lock() {
            _ = writeln!(stdin, "{event}").and_then(|()| stdin.flush());
        }
    }
}

fn answer(app: &AppHandle, request: Request) {
    let reply = match commands::run(app, &request.cmd, request.args) {
        Ok(value) => json!({ "reply": request.id, "ok": value }),
        Err(error) => json!({ "reply": request.id, "error": error.to_string() }),
    };
    if let Some(link) = app.try_state::<Link>() {
        link.event(reply);
    }
}
