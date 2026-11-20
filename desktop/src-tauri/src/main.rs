#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod supervisor;

use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};

use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::NewWindowResponse;
use tauri::webview::cookie::{Cookie, SameSite};
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_opener::OpenerExt;

#[derive(Default)]
pub struct Status(pub Mutex<String>);

#[tauri::command]
fn startup_status(window: tauri::WebviewWindow, status: tauri::State<'_, Status>) -> String {
    if let Ok(url) = window.url() {
        supervisor::remember_splash(url);
    }
    status.0.lock().map(|s| s.clone()).unwrap_or_default()
}

static OPENED: AtomicU32 = AtomicU32::new(0);

fn on_brain(url: &Url) -> bool {
    let under = url
        .host_str()
        .unwrap_or_default()
        .strip_suffix("worldquantbrain.com");
    url.scheme() == "https" && under.is_some_and(|rest| rest.is_empty() || rest.ends_with('.'))
}

const BRAIN_WINDOW: &str = "brain";

fn brain_domain(domain: &str) -> bool {
    Url::parse(&format!("https://{}/", domain.trim_start_matches('.')))
        .is_ok_and(|url| on_brain(&url))
}

#[tauri::command]
async fn open_brain(
    app: AppHandle,
    url: String,
    cookies: Vec<serde_json::Value>,
) -> Result<(), String> {
    let url = Url::parse(&url).map_err(|error| format!("{url} is no address: {error}"))?;
    if !on_brain(&url) {
        return Err(format!("{url} is not BRAIN's"));
    }
    let window = match app.get_webview_window(BRAIN_WINDOW) {
        Some(window) => window,
        None => {
            let handle = app.clone();
            let outside = app.clone();
            WebviewWindowBuilder::new(
                &app,
                BRAIN_WINDOW,
                WebviewUrl::External("about:blank".parse().expect("a valid URL")),
            )
            .title("BRAIN")
            .inner_size(1360.0, 880.0)
            .min_inner_size(800.0, 600.0)
            .center()
            .on_document_title_changed(|window, title| {
                let _ = window.set_title(&title);
            })
            .on_navigation(move |to| {
                let stays = on_brain(to) || to.as_str() == "about:blank";
                if !stays && matches!(to.scheme(), "https" | "http") {
                    let _ = outside.opener().open_url(to.as_str(), None::<&str>);
                }
                stays
            })
            .on_new_window(move |to, _| {
                if on_brain(&to) {
                    if let Some(window) = handle.get_webview_window(BRAIN_WINDOW) {
                        let _ = window.navigate(to);
                    }
                } else if matches!(to.scheme(), "https" | "http") {
                    let _ = handle.opener().open_url(to.as_str(), None::<&str>);
                }
                NewWindowResponse::Deny
            })
            .build()
            .map_err(|error| format!("the BRAIN window could not open: {error}"))?
        }
    };
    for cookie in &cookies {
        let field = |key: &str| {
            cookie
                .get(key)
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_owned()
        };
        let (name, value, domain, path) = (
            field("name"),
            field("value"),
            field("domain"),
            field("path"),
        );
        if name.is_empty() || value.is_empty() || !brain_domain(&domain) {
            continue;
        }
        let cookie = Cookie::build((name, value))
            .domain(domain)
            .path(if path.is_empty() {
                "/".to_owned()
            } else {
                path
            })
            .secure(true)
            .http_only(true)
            .same_site(SameSite::None)
            .build();
        window
            .set_cookie(cookie)
            .map_err(|error| format!("BRAIN's session could not be handed over: {error}"))?;
    }
    window
        .navigate(url)
        .map_err(|error| format!("BRAIN could not be opened: {error}"))?;
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    Ok(())
}

fn main_window(app: &AppHandle) -> tauri::Result<()> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .cloned()
        .expect("tauri.conf.json defines the main window");
    let handle = app.clone();
    WebviewWindowBuilder::from_config(app, &config)?
        .on_new_window(move |url, features| {
            if !on_brain(&url) {
                return NewWindowResponse::Deny;
            }
            let label = format!("brain-{}", OPENED.fetch_add(1, Ordering::Relaxed));
            let built = WebviewWindowBuilder::new(
                &handle,
                label,
                WebviewUrl::External("about:blank".parse().expect("a valid URL")),
            )
            .window_features(features)
            .on_document_title_changed(|window, title| {
                let _ = window.set_title(&title);
            })
            .title("BRAIN")
            .build();
            match built {
                Ok(window) => NewWindowResponse::Create { window },
                Err(error) => {
                    supervisor::note(&format!("could not open {url}: {error}"));
                    NewWindowResponse::Deny
                }
            }
        })
        .build()?;
    Ok(())
}

pub fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open Alpha Harness", true, None::<&str>)?;
    let login = CheckMenuItem::with_id(
        app,
        "login",
        "Start at Login",
        true,
        app.autolaunch().is_enabled().unwrap_or(false),
        None::<&str>,
    )?;
    let logs = MenuItem::with_id(app, "logs", "Open Log Folder", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Alpha Harness", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&open, &login, &logs, &separator, &quit])?;

    let toggled = login.clone();
    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip(format!("Alpha Harness {}", supervisor::BUILD_VERSION))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "open" => show(app),
            "login" => {
                let autostart = app.autolaunch();
                let on = autostart.is_enabled().unwrap_or(false);
                let done = if on {
                    autostart.disable()
                } else {
                    autostart.enable()
                };
                let _ = toggled.set_checked(autostart.is_enabled().unwrap_or(on));
                if let Err(error) = done {
                    supervisor::note(&format!("could not change start at login: {error}"));
                }
            }
            "logs" => {
                let folder = supervisor::home().to_string_lossy().into_owned();
                if let Err(error) = app.opener().open_path(folder, None::<&str>) {
                    supervisor::note(&format!("could not open the log folder: {error}"));
                }
            }
            "quit" => supervisor::quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(Status::default())
        .invoke_handler(tauri::generate_handler![startup_status, open_brain])
        .setup(|app| {
            main_window(app.handle())?;
            tray(app.handle())?;
            supervisor::spawn(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event
                && window.label() == "main"
            {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("Alpha Harness could not open its window");

    app.run(|app, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show(app),
        RunEvent::ExitRequested {
            api, code: None, ..
        } => {
            api.prevent_exit();
            supervisor::quit(app);
        }
        _ => {
            let _ = app;
        }
    });
}
