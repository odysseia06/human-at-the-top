#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env::consts::EXE_SUFFIX,
    fs::{self, OpenOptions},
    io::{self, BufRead, BufReader, Read, Write},
    path::PathBuf,
    process::{ChildStderr, ChildStdin, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{
    AppHandle, Manager, WindowEvent,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::oneshot;

type Reply = Result<Value, String>;
type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Reply>>>>;

const LOG_LIMIT: u64 = 1024 * 1024;
const STDERR_LIMIT: u64 = 256 * 1024;

fn private_file() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.create(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

/// Records what the worker cannot report about itself: how it exited and what
/// it printed while failing. Logging problems never affect the app.
#[derive(Clone)]
struct ShellLog(Option<PathBuf>);

impl ShellLog {
    fn new(runtime: &std::path::Path) -> Self {
        // Match the worker, which resolves a relative HATT_HOME from its runtime folder.
        let home = match std::env::var_os("HATT_HOME").filter(|home| !home.is_empty()) {
            Some(home) => Some(runtime.join(home)),
            None => std::env::home_dir().map(|home| home.join(".hatt-desk")),
        };
        Self(home.map(|home| home.join("logs")))
    }

    fn record(&self, level: &str, event: &str, fields: Value) {
        let _ = self.append(level, event, fields);
    }

    fn append(&self, level: &str, event: &str, fields: Value) -> io::Result<()> {
        let Some(folder) = &self.0 else {
            return Ok(());
        };
        fs::create_dir_all(folder)?;
        let file = folder.join("desktop.jsonl");
        if fs::metadata(&file).is_ok_and(|info| info.len() > LOG_LIMIT) {
            fs::rename(&file, folder.join("desktop.1.jsonl"))?;
        }
        let time = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |now| now.as_millis() as u64);
        let mut entry = json!({"time": time, "level": level, "event": event});
        if let (Some(entry), Value::Object(fields)) = (entry.as_object_mut(), fields) {
            entry.extend(fields);
        }
        let mut line = entry.to_string();
        line.push('\n');
        private_file()
            .append(true)
            .open(file)?
            .write_all(line.as_bytes())
    }

    /// Keep the start of this run's error output and the previous run's copy.
    fn capture(&self, mut stderr: ChildStderr) {
        let file = self.0.as_ref().and_then(|folder| {
            fs::create_dir_all(folder).ok()?;
            let current = folder.join("worker-stderr.log");
            if fs::metadata(&current).is_ok_and(|info| info.len() > 0) {
                fs::rename(&current, folder.join("worker-stderr.1.log")).ok()?;
            }
            private_file().truncate(true).open(current).ok()
        });
        thread::spawn(move || {
            if let Some(mut file) = file {
                let _ = io::copy(&mut stderr.by_ref().take(STDERR_LIMIT), &mut file);
            }
            // Drain the rest so a noisy worker never blocks on a full pipe.
            let _ = io::copy(&mut stderr, &mut io::sink());
        });
    }
}

struct Worker {
    input: Mutex<ChildStdin>,
    pending: Pending,
    id: AtomicU64,
    stopped: Arc<AtomicBool>,
    quitting: Arc<AtomicBool>,
    log: ShellLog,
}

impl Worker {
    fn start(app: AppHandle) -> std::io::Result<Self> {
        let exe = std::env::current_exe()?;
        let dir = exe.parent().unwrap();
        let runtime = dir.join("runtime");
        let log = ShellLog::new(&runtime);
        let panics = log.clone();
        let report = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let place = info
                .location()
                .map(|at| format!("{}:{}", at.file(), at.line()));
            panics.record("error", "shell.panic", json!({"location": place}));
            report(info);
        }));
        let mut command = Command::new(runtime.join(format!("node{EXE_SUFFIX}")));
        command
            .arg(runtime.join("desk/desktop.js"))
            .current_dir(&runtime)
            .env("HATT_CLI", runtime.join(format!("hatt{EXE_SUFFIX}")))
            .env_remove("NODE_OPTIONS")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if std::env::var_os("HATT_PROJECTS").is_none() {
            let source = dir.join("../..");
            let parent = if source.join("desktop/Cargo.toml").is_file() {
                source.join("..")
            } else {
                dir.join("..")
            };
            command.env("HATT_PROJECTS", parent.canonicalize()?);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let mut child = command.spawn().inspect_err(|error| {
            log.record(
                "error",
                "worker.start-failed",
                json!({"kind": error.kind().to_string()}),
            );
        })?;
        log.record("info", "worker.start", json!({"pid": child.id()}));
        log.capture(child.stderr.take().unwrap());
        let input = Mutex::new(child.stdin.take().unwrap());
        let reader = BufReader::new(child.stdout.take().unwrap());
        let pending = Pending::default();
        let replies = pending.clone();
        let stopped = Arc::new(AtomicBool::new(false));
        let done = stopped.clone();
        let quitting = Arc::new(AtomicBool::new(false));
        let (expected, exits) = (quitting.clone(), log.clone());
        // Keep reading while a tool call waits for a human permission decision.
        thread::spawn(move || {
            for line in reader.lines().map_while(Result::ok) {
                let Ok(mut packet) = serde_json::from_str::<Value>(&line) else {
                    exits.record(
                        "error",
                        "worker.invalid-output",
                        json!({"bytes": line.len()}),
                    );
                    continue;
                };
                if let Some(message) = packet["notice"].as_str() {
                    if app
                        .get_webview_window("main")
                        .is_some_and(|w| !w.is_focused().unwrap_or(false))
                    {
                        let _ = app
                            .notification()
                            .builder()
                            .title("Human at the Top")
                            .body(message)
                            .show();
                    }
                    continue;
                }
                let Some(id) = packet["id"].as_u64() else {
                    continue;
                };
                if let Some(tx) = replies.lock().unwrap().remove(&id) {
                    let _ = tx.send(match packet["error"].as_str() {
                        Some(message) => Err(message.to_owned()),
                        None => Ok(packet["value"].take()),
                    });
                }
            }
            done.store(true, Ordering::Release);
            replies.lock().unwrap().clear();
            let status = child.wait();
            let expected = expected.load(Ordering::Acquire)
                && status.as_ref().is_ok_and(|status| status.success());
            let level = if expected { "info" } else { "error" };
            let mut fields = json!({"expected": expected});
            if let Ok(status) = status {
                fields["code"] = json!(status.code());
                #[cfg(unix)]
                {
                    use std::os::unix::process::ExitStatusExt;
                    fields["signal"] = json!(status.signal());
                }
            }
            exits.record(level, "worker.exit", fields);
        });
        Ok(Self {
            input,
            pending,
            id: AtomicU64::new(1),
            stopped,
            quitting,
            log,
        })
    }

    async fn request(&self, input: Value, quit: bool) -> Reply {
        let id = self.id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        let message = json!({"id":id, "quit":quit, "input":input}).to_string();
        let offline = "The local worker stopped. Quit and restart HATT.";
        {
            let mut pending = self.pending.lock().unwrap();
            if self.stopped.load(Ordering::Acquire) {
                return Err(offline.into());
            }
            pending.insert(id, tx);
        }
        if writeln!(self.input.lock().unwrap(), "{message}").is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err(offline.into());
        }
        rx.await.map_err(|_| offline.to_string())?
    }
}

#[tauri::command]
async fn desk(input: Value, worker: tauri::State<'_, Worker>) -> Reply {
    worker.request(input, false).await
}

fn reveal(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[tauri::command]
async fn quit(app: AppHandle) -> Result<(), String> {
    let worker = app.state::<Worker>();
    // The worker can exit before its reply is handled, so announce the quit first.
    worker.quitting.store(true, Ordering::Release);
    if let Err(error) = worker.request(Value::Null, true).await
        && !worker.stopped.load(Ordering::Acquire)
    {
        worker.quitting.store(false, Ordering::Release);
        return Err(error);
    }
    worker.log.record("info", "shell.quit", json!({}));
    app.exit(0);
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| reveal(app)))
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![desk, quit])
        .setup(|app| {
            app.manage(Worker::start(app.handle().clone())?);
            let open = MenuItem::with_id(app, "open", "Open HATT", true, None::<&str>)?;
            let exit = MenuItem::with_id(app, "quit", "Quit HATT", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &exit])?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Human at the Top")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                    ) {
                        reveal(tray.app_handle());
                    }
                })
                .on_menu_event(|app, event| {
                    if event.id() == "open" {
                        reveal(app);
                    }
                    if event.id() == "quit" {
                        let app = app.clone();
                        tauri::async_runtime::spawn(async move {
                            if quit(app.clone()).await.is_err() {
                                reveal(&app);
                                if let Some(window) = app.get_webview_window("main") {
                                    let _ =
                                        window.eval("window.dispatchEvent(new Event('hatt-busy'))");
                                }
                            }
                        });
                    }
                })
                .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event
                && window.hide().is_ok()
            {
                api.prevent_close();
            }
        })
        .run(tauri::generate_context!())
        .expect("Could not start the desktop");
}
