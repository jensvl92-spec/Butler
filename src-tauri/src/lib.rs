use serde::Serialize;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager,
};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_opener::OpenerExt;

#[cfg(windows)]
use windows_sys::Win32::{
    System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS},
    UI::Input::KeyboardAndMouse::{
        keybd_event, KEYEVENTF_KEYUP, VK_MEDIA_NEXT_TRACK, VK_MEDIA_PLAY_PAUSE,
        VK_MEDIA_PREV_TRACK, VK_MEDIA_STOP, VK_VOLUME_DOWN, VK_VOLUME_MUTE, VK_VOLUME_UP,
    },
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BatteryStatus {
    percent: i32,
    is_charging: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeviceContext {
    battery_percent: i32,
    is_charging: bool,
    audio_route: String,
    ringer_mode: String,
    dnd_active: bool,
    network_type: String,
    nfc_supported: bool,
    nfc_enabled: bool,
    notification_access_granted: bool,
    dnd_access_granted: bool,
    write_settings_granted: bool,
}

#[cfg(windows)]
fn send_vk(vk: u16) {
    unsafe {
        keybd_event(vk as u8, 0, 0, 0);
        keybd_event(vk as u8, 0, KEYEVENTF_KEYUP, 0);
    }
}

#[cfg(not(windows))]
fn send_vk(_vk: u16) {}

fn read_battery() -> BatteryStatus {
    #[cfg(windows)]
    unsafe {
        let mut status: SYSTEM_POWER_STATUS = std::mem::zeroed();
        if GetSystemPowerStatus(&mut status) != 0 {
            let pct = if status.BatteryLifePercent <= 100 {
                status.BatteryLifePercent as i32
            } else {
                100
            };
            let charging = status.ACLineStatus == 1;
            return BatteryStatus {
                percent: pct,
                is_charging: charging,
            };
        }
    }
    BatteryStatus {
        percent: 100,
        is_charging: true,
    }
}

#[tauri::command]
fn butler_media_control(command: String) -> Result<serde_json::Value, String> {
    let cmd = command.trim().to_lowercase();
    #[cfg(windows)]
    {
        let vk = match cmd.as_str() {
            "next" | "volgende" | "skip" => VK_MEDIA_NEXT_TRACK,
            "previous" | "prev" | "vorige" => VK_MEDIA_PREV_TRACK,
            "stop" => VK_MEDIA_STOP,
            _ => VK_MEDIA_PLAY_PAUSE,
        };
        send_vk(vk);
    }
    Ok(serde_json::json!({ "success": true, "command": cmd, "platform": "windows" }))
}

#[tauri::command]
fn butler_volume_control(direction: String, percent: Option<i32>) -> Result<serde_json::Value, String> {
    let dir = direction.trim().to_lowercase();
    #[cfg(windows)]
    {
        if dir == "mute" || dir == "stil" || percent == Some(0) {
            send_vk(VK_VOLUME_MUTE);
        } else if dir == "up" || dir == "hoger" || dir == "harder" {
            for _ in 0..4 {
                send_vk(VK_VOLUME_UP);
            }
        } else if dir == "down" || dir == "lager" || dir == "zachter" {
            for _ in 0..4 {
                send_vk(VK_VOLUME_DOWN);
            }
        } else if let Some(target_pct) = percent {
            let clamped = target_pct.clamp(0, 100);
            // Reset to 0 then step up in 2% Win32 increments
            for _ in 0..50 {
                send_vk(VK_VOLUME_DOWN);
            }
            let steps = (clamped + 1) / 2;
            for _ in 0..steps {
                send_vk(VK_VOLUME_UP);
            }
        }
    }
    Ok(serde_json::json!({
        "success": true,
        "direction": dir,
        "percent": percent.unwrap_or(-1),
        "platform": "windows"
    }))
}

#[tauri::command]
fn butler_battery_status() -> BatteryStatus {
    read_battery()
}

#[tauri::command]
fn butler_device_context() -> DeviceContext {
    let bat = read_battery();
    DeviceContext {
        battery_percent: bat.percent,
        is_charging: bat.is_charging,
        audio_route: "speaker".to_string(),
        ringer_mode: "normal".to_string(),
        dnd_active: false,
        network_type: "wifi".to_string(),
        nfc_supported: false,
        nfc_enabled: false,
        notification_access_granted: false,
        dnd_access_granted: false,
        write_settings_granted: false,
    }
}

fn sanitize_url_encode(input: &str) -> String {
    input
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            b' ' => "%20".to_string(),
            _ => format!("%{:02X}", b),
        })
        .collect()
}

#[tauri::command]
fn butler_open_app(
    app_handle: AppHandle,
    app: String,
    query: String,
    video_id: String,
) -> Result<serde_json::Value, String> {
    let clean_app = app.trim().to_lowercase();
    let clean_query = query.trim();
    let clean_vid = video_id.trim();

    let target: String = match clean_app.as_str() {
        "youtube" => {
            if !clean_vid.is_empty() {
                format!("https://www.youtube.com/watch?v={}", sanitize_url_encode(clean_vid))
            } else if !clean_query.is_empty() {
                format!("https://www.youtube.com/results?search_query={}", sanitize_url_encode(clean_query))
            } else {
                "https://www.youtube.com".to_string()
            }
        }
        "spotify" => {
            if !clean_query.is_empty() {
                format!("spotify:search:{}", sanitize_url_encode(clean_query))
            } else {
                "spotify:".to_string()
            }
        }
        "whatsapp" => "whatsapp:".to_string(),
        "settings" | "instellingen" => "ms-settings:".to_string(),
        "wifi" | "wi-fi" => "ms-settings:network-wifi".to_string(),
        "bluetooth" => "ms-settings:bluetooth".to_string(),
        "calculator" | "rekenmachine" => "calc.exe".to_string(),
        "notepad" | "kladblok" => "notepad.exe".to_string(),
        "explorer" | "verkenner" => "explorer.exe".to_string(),
        "edge" => "msedge.exe".to_string(),
        "chrome" => "chrome.exe".to_string(),
        "gmail" | "mail" => "https://mail.google.com".to_string(),
        "calendar" | "agenda" => "https://calendar.google.com".to_string(),
        "docs" | "google docs" => "https://docs.google.com".to_string(),
        "sheets" | "google sheets" => "https://sheets.google.com".to_string(),
        "maps" | "google maps" => {
            if !clean_query.is_empty() {
                format!("https://www.google.com/maps/dir/?api=1&destination={}", sanitize_url_encode(clean_query))
            } else {
                "https://www.google.com/maps".to_string()
            }
        }
        "waze" => {
            if !clean_query.is_empty() {
                format!("https://waze.com/ul?q={}&navigate=yes", sanitize_url_encode(clean_query))
            } else {
                "https://www.waze.com/live-map".to_string()
            }
        }
        other => {
            // Strict whitelist of safe characters to prevent shell metacharacter injection
            let safe: String = other
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-' || *c == '_')
                .collect();
            if safe.is_empty() {
                return Err(format!("Ongeldige app-naam: '{}'", app));
            }
            safe
        }
    };

    let is_uri = target.contains("://")
        || target.starts_with("spotify:")
        || target.starts_with("whatsapp:")
        || target.starts_with("ms-settings:");

    if is_uri {
        app_handle
            .opener()
            .open_url(&target, None::<&str>)
            .map_err(|e| format!("Kon '{}' niet openen: {}", app, e))?;
    } else if app_handle.opener().open_path(&target, None::<&str>).is_err() {
        std::process::Command::new(&target)
            .spawn()
            .map_err(|e| format!("Kon '{}' niet starten: {}", app, e))?;
    }

    Ok(serde_json::json!({
        "opened": true,
        "app": clean_app,
        "target": target,
        "platform": "windows"
    }))
}

fn focus_main_window(app: &AppHandle, trigger_voice: bool) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
    if trigger_voice {
        let _ = app.emit("butler-voice-trigger", ());
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            focus_main_window(app, false);
            for arg in argv {
                if arg.starts_with("butler://") {
                    let _ = app.emit("butler-deep-link", arg);
                }
            }
        }))
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            butler_media_control,
            butler_volume_control,
            butler_battery_status,
            butler_device_context,
            butler_open_app
        ])
        .setup(|app| {
            // 1. Register `butler://` URL scheme for Windows OAuth & voice deep-links
            #[cfg(desktop)]
            {
                let _ = app.deep_link().register_all();
                let handle_dl = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    focus_main_window(&handle_dl, false);
                    for url in event.urls() {
                        let _ = handle_dl.emit("butler-deep-link", url.to_string());
                    }
                });
            }

            // 2. Register global hotkey Ctrl+Shift+Space -> bring Butler to front & start voice!
            let voice_shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Space);
            let handle_sc = app.handle().clone();
            let _ = app.global_shortcut().on_shortcut(voice_shortcut, move |_app, _sc, ev| {
                if ev.state == ShortcutState::Pressed {
                    focus_main_window(&handle_sc, true);
                }
            });

            // 3. System Tray Icon with Quick Voice & Show/Quit Menu
            let voice_item = MenuItem::with_id(app, "voice", "🎙️ Spreek met Butler (Ctrl+Shift+Space)", true, None::<&str>)?;
            let show_item = MenuItem::with_id(app, "show", "🪟 Open Butler", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "❌ Afsluiten", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&voice_item, &show_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Butler — AI Personal Assistant")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "voice" => focus_main_window(app, true),
                    "show" => focus_main_window(app, false),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        focus_main_window(tray.app_handle(), false);
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _ = tray_builder.build(app);

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Butler Desktop");
}
