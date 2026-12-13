#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    process::{ChildStdin, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread,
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

struct Worker {
    input: Mutex<ChildStdin>,
    pending: Pending,
    id: AtomicU64,
    stopped: Arc<AtomicBool>,
}

impl Worker {
    fn start(app: AppHandle) -> std::io::Result<Self> {
        let exe = std::env::current_exe()?;
        let dir = exe.parent().unwrap();
        let runtime = dir.join("runtime");
        let mut command = Command::new(runtime.join("node.exe"));
        command
            .arg(runtime.join("desk/desktop.js"))
            .current_dir(&runtime)
            .env("HATT_CLI", runtime.join("hatt.exe"))
            .env_remove("NODE_OPTIONS")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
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
        let mut child = command.spawn()?;
        let input = Mutex::new(child.stdin.take().unwrap());
        let reader = BufReader::new(child.stdout.take().unwrap());
        let pending = Pending::default();
        let replies = pending.clone();
        let stopped = Arc::new(AtomicBool::new(false));
        let done = stopped.clone();
        // Keep reading while a tool call waits for a human permission decision.
        thread::spawn(move || {
            for line in reader.lines().map_while(Result::ok) {
                let Ok(mut packet) = serde_json::from_str::<Value>(&line) else {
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
            let _ = child.wait();
        });
        Ok(Self {
            input,
            pending,
            id: AtomicU64::new(1),
            stopped,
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
    if let Err(error) = worker.request(Value::Null, true).await
        && !worker.stopped.load(Ordering::Acquire)
    {
        return Err(error);
    }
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
