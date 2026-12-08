use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Manager,
};

use crate::diagnostics;

const OPEN_LABEL: &str = "打开 Cairn";
const QUIT_LABEL: &str = "退出";

pub fn show_main_window(app: &AppHandle) {
    #[cfg(target_os = "linux")]
    linux::show_main_window(app, None);

    #[cfg(not(target_os = "linux"))]
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn setup(app: &mut App) -> tauri::Result<()> {
    #[cfg(target_os = "linux")]
    match linux::setup(app) {
        Ok(()) => return Ok(()),
        Err(err) => {
            diagnostics::app_log(app.handle(), format!("native tray unavailable: {err}"));
        }
    }

    let open = MenuItem::with_id(app, "open", OPEN_LABEL, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", QUIT_LABEL, true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;

    let mut tray = TrayIconBuilder::new()
        .tooltip("Cairn")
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
                show_main_window(tray.app_handle());
            }
        })
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main_window(app),
            "quit" => app.exit(0),
            _ => {}
        });

    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    } else {
        diagnostics::app_log(app.handle(), "default window icon missing for tray");
    }

    tray.build(app)?;
    Ok(())
}

#[cfg(target_os = "linux")]
mod linux {
    use std::{
        env,
        process::{self, Command},
    };

    use gtk::prelude::{GtkWindowExt, WidgetExt};
    use ksni::TrayMethods;
    use serde::Deserialize;

    use super::{App, AppHandle, Manager, OPEN_LABEL, QUIT_LABEL};

    struct LinuxTray {
        app: AppHandle,
        icon: Option<ksni::Icon>,
    }

    impl LinuxTray {
        fn open(&mut self) {
            show_main_window(&self.app, ksni::current_xdg_activation_token());
        }
    }

    impl ksni::Tray for LinuxTray {
        fn id(&self) -> String {
            self.app.config().identifier.clone()
        }

        fn title(&self) -> String {
            "Cairn".into()
        }

        fn icon_pixmap(&self) -> Vec<ksni::Icon> {
            self.icon.iter().cloned().collect()
        }

        fn tool_tip(&self) -> ksni::ToolTip {
            ksni::ToolTip {
                title: self.title(),
                ..Default::default()
            }
        }

        fn activate(&mut self, _x: i32, _y: i32) {
            self.open();
        }

        fn menu(&self) -> Vec<ksni::MenuItem<Self>> {
            vec![
                ksni::menu::StandardItem {
                    label: OPEN_LABEL.into(),
                    activate: Box::new(Self::open),
                    ..Default::default()
                }
                .into(),
                ksni::menu::StandardItem {
                    label: QUIT_LABEL.into(),
                    activate: Box::new(|tray: &mut Self| tray.app.exit(0)),
                    ..Default::default()
                }
                .into(),
            ]
        }
    }

    pub(super) fn show_main_window(app: &AppHandle, token: Option<String>) {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let Some(window) = handle.get_webview_window("main") else {
                return;
            };
            let Ok(window) = window.gtk_window() else {
                return;
            };
            if let Some(token) = token {
                window.set_startup_id(&token);
            } else if window.is_visible() && env::var_os("NIRI_SOCKET").is_some() {
                // Some tray hosts omit the Wayland token for an already mapped window.
                tauri::async_runtime::spawn_blocking(focus_niri_window);
            }
            window.deiconify();
            window.present();
        });
    }

    fn focus_niri_window() {
        #[derive(Deserialize)]
        struct Window {
            id: u64,
            pid: Option<u32>,
            is_focused: bool,
        }

        let Ok(output) = Command::new("niri")
            .args(["msg", "--json", "windows"])
            .output()
        else {
            return;
        };
        let Ok(windows) = serde_json::from_slice::<Vec<Window>>(&output.stdout) else {
            return;
        };
        let window = windows
            .into_iter()
            .find(|window| window.pid == Some(process::id()));
        if let Some(window) = window.filter(|window| !window.is_focused) {
            let _ = Command::new("niri")
                .args(["msg", "action", "focus-window", "--id"])
                .arg(window.id.to_string())
                .output();
        }
    }

    pub(super) fn setup(app: &App) -> Result<(), ksni::Error> {
        let icon = app.default_window_icon().map(|icon| ksni::Icon {
            width: icon.width() as i32,
            height: icon.height() as i32,
            data: icon
                .rgba()
                .chunks_exact(4)
                .flat_map(|pixel| [pixel[3], pixel[0], pixel[1], pixel[2]])
                .collect(),
        });
        let tray = LinuxTray {
            app: app.handle().clone(),
            icon,
        };
        let handle = tauri::async_runtime::block_on(tray.spawn())?;
        app.manage(handle);
        Ok(())
    }
}
