use serde::Serialize;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, WindowEvent,
};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_opener::OpenerExt;

#[cfg(windows)]
use windows_sys::Win32::{
    System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS},
    UI::{
        Input::KeyboardAndMouse::{
            keybd_event, KEYEVENTF_KEYUP, VK_MEDIA_NEXT_TRACK, VK_MEDIA_PLAY_PAUSE,
            VK_MEDIA_PREV_TRACK, VK_MEDIA_STOP, VK_VOLUME_DOWN, VK_VOLUME_MUTE, VK_VOLUME_UP,
        },
        Shell::ShellExecuteW,
        WindowsAndMessaging::SW_SHOWNORMAL,
    },
};

#[cfg(windows)]
use windows::Win32::{
    Foundation::BOOL,
    Media::Audio::{
        eConsole, eRender, Endpoints::IAudioEndpointVolume, IMMDeviceEnumerator, MMDeviceEnumerator,
    },
    System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    },
};

static LAST_DEEP_LINK: Mutex<Option<(String, Instant)>> = Mutex::new(None);

/// Emits a `butler-deep-link` event to the WebView at most once per unique URL within 4 seconds.
/// Prevents duplicate PKCE OAuth code exchange when both `single_instance` and `deep_link::on_open_url`
/// fire for the same Windows `butler://` callback.
fn emit_deep_link_dedup(app: &AppHandle, raw_url: &str) {
    let url = raw_url.trim();
    if url.is_empty() {
        return;
    }
    if let Ok(mut guard) = LAST_DEEP_LINK.lock() {
        if let Some((ref prev_url, prev_time)) = *guard {
            if prev_url == url && prev_time.elapsed() < Duration::from_secs(4) {
                return;
            }
        }
        *guard = Some((url.to_string(), Instant::now()));
    }
    let _ = app.emit("butler-deep-link", url.to_string());
}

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

/// Launches an executable name, Registry `App Paths` binary (e.g. `chrome.exe`, `msedge.exe`),
/// absolute file path, or URI scheme (`spotify:`, `whatsapp:`, `ms-settings:`) via Win32 `ShellExecuteW`.
#[cfg(windows)]
fn shell_execute_open(target: &str) -> Result<(), String> {
    let verb: Vec<u16> = "open\0".encode_utf16().collect();
    let file: Vec<u16> = target.encode_utf16().chain(std::iter::once(0)).collect();
    let res = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    let code = res as isize;
    if code > 32 {
        Ok(())
    } else {
        Err(format!("ShellExecuteW foutcode {} voor '{}'", code, target))
    }
}

/// Controls the Windows master audio endpoint directly via Core Audio (`IAudioEndpointVolume`):
/// - Idempotent mute/unmute (never accidentally unmutes on repeated "mute" or "0%")
/// - Exact scalar volume percentage without `keybd_event` storms or OSD flicker
/// - Smooth ±10% step up/down with automatic unmute on volume increase
#[cfg(windows)]
fn control_windows_core_audio(dir: &str, percent: Option<i32>) -> Result<(i32, bool), String> {
    unsafe {
        let init_hr = CoInitializeEx(None, COINIT_MULTITHREADED);
        let should_uninit = init_hr.is_ok();

        let result: Result<(i32, bool), String> = (|| {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                    .map_err(|e| format!("MMDeviceEnumerator: {}", e))?;
            let device = enumerator
                .GetDefaultAudioEndpoint(eRender, eConsole)
                .map_err(|e| format!("GetDefaultAudioEndpoint: {}", e))?;
            let endpoint: IAudioEndpointVolume = device
                .Activate(CLSCTX_ALL, None)
                .map_err(|e| format!("Activate IAudioEndpointVolume: {}", e))?;

            if dir == "mute" || dir == "stil" || dir == "dempen" {
                endpoint
                    .SetMute(BOOL::from(true), std::ptr::null())
                    .map_err(|e| format!("SetMute(true): {}", e))?;
            } else if dir == "unmute" || dir == "aan" || dir == "geluid aan" {
                endpoint
                    .SetMute(BOOL::from(false), std::ptr::null())
                    .map_err(|e| format!("SetMute(false): {}", e))?;
            } else if let Some(target_pct) = percent {
                let clamped = target_pct.clamp(0, 100);
                let scalar = (clamped as f32) / 100.0;
                endpoint
                    .SetMasterVolumeLevelScalar(scalar, std::ptr::null())
                    .map_err(|e| format!("SetMasterVolumeLevelScalar: {}", e))?;
                endpoint
                    .SetMute(BOOL::from(clamped == 0), std::ptr::null())
                    .map_err(|e| format!("SetMute: {}", e))?;
            } else if dir == "up" || dir == "hoger" || dir == "harder" {
                let cur = endpoint.GetMasterVolumeLevelScalar().unwrap_or(0.5);
                let next = (cur + 0.10).clamp(0.0, 1.0);
                endpoint
                    .SetMute(BOOL::from(false), std::ptr::null())
                    .map_err(|e| format!("SetMute(false): {}", e))?;
                endpoint
                    .SetMasterVolumeLevelScalar(next, std::ptr::null())
                    .map_err(|e| format!("SetMasterVolumeLevelScalar: {}", e))?;
            } else if dir == "down" || dir == "lager" || dir == "zachter" {
                let cur = endpoint.GetMasterVolumeLevelScalar().unwrap_or(0.5);
                let next = (cur - 0.10).clamp(0.0, 1.0);
                endpoint
                    .SetMasterVolumeLevelScalar(next, std::ptr::null())
                    .map_err(|e| format!("SetMasterVolumeLevelScalar: {}", e))?;
            }

            let final_pct = (endpoint.GetMasterVolumeLevelScalar().unwrap_or(0.0) * 100.0).round() as i32;
            let final_muted = endpoint.GetMute().map(|b| b.as_bool()).unwrap_or(false);
            Ok((final_pct, final_muted))
        })();

        if should_uninit {
            CoUninitialize();
        }
        result
    }
}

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
        match control_windows_core_audio(&dir, percent) {
            Ok((final_pct, final_muted)) => {
                return Ok(serde_json::json!({
                    "success": true,
                    "direction": dir,
                    "percent": final_pct,
                    "muted": final_muted,
                    "engine": "core_audio",
                    "platform": "windows"
                }));
            }
            Err(_) => {
                // Safe fallback if Core Audio endpoint is unavailable
                if dir == "mute" || dir == "stil" || dir == "dempen" || percent == Some(0) {
                    send_vk(VK_VOLUME_MUTE);
                } else if dir == "up" || dir == "hoger" || dir == "harder" {
                    for _ in 0..4 {
                        send_vk(VK_VOLUME_UP);
                    }
                } else if dir == "down" || dir == "lager" || dir == "zachter" {
                    for _ in 0..4 {
                        send_vk(VK_VOLUME_DOWN);
                    }
                }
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

/// Saves Butler debug logs natively to the user's Downloads (or Desktop / App Log) folder
/// so log export works reliably in Tauri WebView2 without relying on `<a download>` blobs.
#[tauri::command]
fn butler_save_logs(
    app_handle: AppHandle,
    filename: String,
    content: String,
) -> Result<serde_json::Value, String> {
    let safe_name: String = filename
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-' || *c == '_')
        .collect();
    let final_name = if safe_name.is_empty() {
        "butler_debug_logs.txt".to_string()
    } else if safe_name.ends_with(".txt") || safe_name.ends_with(".log") {
        safe_name
    } else {
        format!("{}.txt", safe_name)
    };

    let target_dir = app_handle
        .path()
        .download_dir()
        .or_else(|_| app_handle.path().desktop_dir())
        .or_else(|_| app_handle.path().app_log_dir())
        .map_err(|e| format!("Kon doelmap voor logs niet bepalen: {}", e))?;

    std::fs::create_dir_all(&target_dir)
        .map_err(|e| format!("Kon doelmap niet aanmaken: {}", e))?;

    let full_path = target_dir.join(&final_name);
    std::fs::write(&full_path, content.as_bytes())
        .map_err(|e| format!("Kon logbestand niet schrijven: {}", e))?;

    let path_str = full_path.to_string_lossy().to_string();
    // Open the saved log file or folder politely so the user sees it immediately
    let _ = app_handle.opener().reveal_item_in_dir(&full_path);

    Ok(serde_json::json!({
        "saved": true,
        "path": path_str,
        "filename": final_name
    }))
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
        "edge" | "microsoft edge" => "msedge.exe".to_string(),
        "chrome" | "google chrome" => "chrome.exe".to_string(),
        "firefox" => "firefox.exe".to_string(),
        "word" | "microsoft word" => "winword.exe".to_string(),
        "excel" | "microsoft excel" => "excel.exe".to_string(),
        "powerpoint" => "powerpnt.exe".to_string(),
        "outlook" => "outlook.exe".to_string(),
        "teams" | "microsoft teams" => "msteams:".to_string(),
        "vscode" | "vs code" | "code" => "code".to_string(),
        "terminal" | "powershell" => "wt.exe".to_string(),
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
        || target.starts_with("msteams:")
        || target.starts_with("ms-settings:");

    if is_uri {
        app_handle
            .opener()
            .open_url(&target, None::<&str>)
            .map_err(|e| format!("Kon '{}' niet openen: {}", app, e))?;
    } else {
        #[cfg(windows)]
        {
            // ShellExecuteW natively resolves Windows Registry App Paths (chrome.exe, msedge.exe,
            // winword.exe, excel.exe, etc.), System32 tools, and PATH executables with no cmd flash!
            let exe_target = if target.ends_with(".exe") {
                target.clone()
            } else {
                format!("{}.exe", target)
            };
            if shell_execute_open(&target).is_err()
                && (exe_target == target || shell_execute_open(&exe_target).is_err())
                && app_handle.opener().open_path(&target, None::<&str>).is_err()
            {
                std::process::Command::new(&target)
                    .spawn()
                    .map_err(|e| format!("Kon '{}' niet starten: {}", app, e))?;
            }
        }
        #[cfg(not(windows))]
        {
            if app_handle.opener().open_path(&target, None::<&str>).is_err() {
                std::process::Command::new(&target)
                    .spawn()
                    .map_err(|e| format!("Kon '{}' niet starten: {}", app, e))?;
            }
        }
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
                    emit_deep_link_dedup(app, &arg);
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
            butler_open_app,
            butler_save_logs
        ])
        .on_window_event(|window, event| {
            // Keep Butler running in the Windows System Tray when the user clicks X
            // so Ctrl+Shift+Space and tray voice remain active. Tray "Afsluiten" calls app.exit(0).
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .setup(|app| {
            // 1. Register `butler://` URL scheme for Windows OAuth & voice deep-links
            #[cfg(desktop)]
            {
                let _ = app.deep_link().register_all();
                let handle_dl = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    focus_main_window(&handle_dl, false);
                    for url in event.urls() {
                        emit_deep_link_dedup(&handle_dl, url.as_str());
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
