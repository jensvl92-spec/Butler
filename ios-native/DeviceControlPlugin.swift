import Foundation
import UIKit
import AVFoundation
import Capacitor

@objc(DeviceControlPlugin)
public class DeviceControlPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "DeviceControlPlugin"
    public let jsName = "DeviceControlPlugin"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setFlashlight", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getBatteryStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setScreenBrightness", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readClipboard", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "writeClipboard", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setKeepScreenOn", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openUri", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openApp", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "dialNumber", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sendSms", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getDeviceContext", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "isFirebaseInitialized", returnType: CAPPluginReturnPromise)
    ]

    private func openURLOnMain(_ url: URL, completion: @escaping (Bool) -> Void) {
        DispatchQueue.main.async {
            if UIApplication.shared.canOpenURL(url) {
                UIApplication.shared.open(url, options: [:]) { ok in
                    completion(ok)
                }
            } else {
                UIApplication.shared.open(url, options: [:]) { ok in
                    completion(ok)
                }
            }
        }
    }

    @objc func setFlashlight(_ call: CAPPluginCall) {
        let mode = (call.getString("mode") ?? "toggle").lowercased()
        guard let device = AVCaptureDevice.default(for: .video), device.hasTorch else {
            call.reject("Geen zaklamp beschikbaar op dit toestel.")
            return
        }
        do {
            try device.lockForConfiguration()
            let targetOn: Bool
            switch mode {
            case "on", "true", "aan":
                targetOn = true
            case "off", "false", "uit":
                targetOn = false
            default:
                targetOn = device.torchMode != .on
            }
            if targetOn {
                try device.setTorchModeOn(level: AVCaptureDevice.maxAvailableTorchLevel)
            } else {
                device.torchMode = .off
            }
            device.unlockForConfiguration()
            call.resolve([
                "enabled": targetOn,
                "message": targetOn ? "Zaklamp staat aan." : "Zaklamp staat uit."
            ])
        } catch {
            call.reject("Kon zaklamp niet schakelen: \(error.localizedDescription)")
        }
    }

    @objc func getBatteryStatus(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            UIDevice.current.isBatteryMonitoringEnabled = true
            let lvl = UIDevice.current.batteryLevel
            let pct = lvl >= 0 ? Int(round(lvl * 100.0)) : -1
            let state = UIDevice.current.batteryState
            let charging = state == .charging || state == .full
            call.resolve([
                "percent": pct,
                "isCharging": charging
            ])
        }
    }

    @objc func setScreenBrightness(_ call: CAPPluginCall) {
        let percent = call.getInt("percent") ?? 50
        let clamped = max(1, min(100, percent))
        DispatchQueue.main.async {
            UIScreen.main.brightness = CGFloat(clamped) / 100.0
            call.resolve([
                "success": true,
                "auto": false,
                "percent": clamped
            ])
        }
    }

    @objc func readClipboard(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let text = UIPasteboard.general.string ?? ""
            call.resolve([
                "hasText": !text.isEmpty,
                "text": String(text.prefix(8000))
            ])
        }
    }

    @objc func writeClipboard(_ call: CAPPluginCall) {
        let text = call.getString("text") ?? ""
        if text.isEmpty {
            call.reject("Geen tekst opgegeven voor het klembord.")
            return
        }
        DispatchQueue.main.async {
            UIPasteboard.general.string = text
            call.resolve([
                "success": true,
                "length": text.count
            ])
        }
    }

    @objc func setKeepScreenOn(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled") ?? false
        DispatchQueue.main.async {
            UIApplication.shared.isIdleTimerDisabled = enabled
            call.resolve(["enabled": enabled])
        }
    }

    @objc func openUri(_ call: CAPPluginCall) {
        let rawUri = (call.getString("uri") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: rawUri), !rawUri.isEmpty else {
            call.reject("Ongeldige URI opgegeven.")
            return
        }
        openURLOnMain(url) { ok in
            if ok {
                call.resolve(["opened": true, "uri": rawUri])
            } else {
                call.reject("Kon URI niet openen: \(rawUri)")
            }
        }
    }

    @objc func openApp(_ call: CAPPluginCall) {
        let appName = (call.getString("app") ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let query = (call.getString("query") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let videoId = (call.getString("videoId") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let encodedQuery = query.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ""

        var urlStr: String?
        switch appName {
        case "waze":
            urlStr = query.isEmpty ? "waze://" : "waze://?q=\(encodedQuery)&navigate=yes"
        case "maps", "google maps":
            urlStr = query.isEmpty ? "comgooglemaps://" : "comgooglemaps://?daddr=\(encodedQuery)&directionsmode=driving"
        case "apple maps", "kaarten":
            urlStr = query.isEmpty ? "maps://" : "maps://?daddr=\(encodedQuery)"
        case "whatsapp":
            urlStr = "whatsapp://"
        case "spotify":
            urlStr = query.isEmpty ? "spotify://" : "spotify:search:\(encodedQuery)"
        case "youtube":
            if !videoId.isEmpty {
                urlStr = "youtube://www.youtube.com/watch?v=\(videoId)"
            } else if !query.isEmpty {
                urlStr = "https://www.youtube.com/results?search_query=\(encodedQuery)"
            } else {
                urlStr = "youtube://"
            }
        case "settings", "instellingen":
            urlStr = UIApplication.openSettingsURLString
        default:
            urlStr = nil
        }

        guard let target = urlStr, let url = URL(string: target) else {
            call.reject("App '\(appName)' wordt niet direct ondersteund op iOS.")
            return
        }

        openURLOnMain(url) { ok in
            if ok {
                call.resolve(["opened": true, "app": appName])
            } else {
                call.reject("App '\(appName)' is niet geïnstalleerd op dit iOS-toestel.")
            }
        }
    }

    @objc func dialNumber(_ call: CAPPluginCall) {
        let phone = (call.getString("phone") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let clean = phone.filter { $0.isNumber || $0 == "+" }
        guard !clean.isEmpty, let url = URL(string: "tel://\(clean)") else {
            call.reject("Geen geldig telefoonnummer opgegeven.")
            return
        }
        openURLOnMain(url) { ok in
            if ok { call.resolve(["opened": true, "phone": clean]) }
            else { call.reject("Kon telefoon-app niet openen.") }
        }
    }

    @objc func sendSms(_ call: CAPPluginCall) {
        let phone = (call.getString("phone") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let body = (call.getString("message") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let clean = phone.filter { $0.isNumber || $0 == "+" }
        let encodedBody = body.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ""
        let uri = body.isEmpty ? "sms:\(clean)" : "sms:\(clean)&body=\(encodedBody)"
        guard !clean.isEmpty, let url = URL(string: uri) else {
            call.reject("Geen geldig SMS-nummer opgegeven.")
            return
        }
        openURLOnMain(url) { ok in
            if ok { call.resolve(["opened": true, "phone": clean]) }
            else { call.reject("Kon Berichten-app niet openen.") }
        }
    }

    @objc func getDeviceContext(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            UIDevice.current.isBatteryMonitoringEnabled = true
            let lvl = UIDevice.current.batteryLevel
            let pct = lvl >= 0 ? Int(round(lvl * 100.0)) : -1
            let state = UIDevice.current.batteryState
            let charging = state == .charging || state == .full

            var audioRoute = "speaker"
            var audioName = ""
            let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
            for out in outputs {
                if out.portType == .carAudio {
                    audioRoute = "bluetooth_car"
                    audioName = out.portName
                    break
                } else if out.portType == .bluetoothA2DP || out.portType == .bluetoothHFP || out.portType == .bluetoothLE {
                    audioRoute = "bluetooth_audio"
                    audioName = out.portName
                    break
                } else if out.portType == .headphones || out.portType == .usbAudio {
                    audioRoute = "wired_headset"
                    audioName = out.portName
                }
            }

            var res: [String: Any] = [
                "batteryPercent": pct,
                "isCharging": charging,
                "audioRoute": audioRoute,
                "ringerMode": "normal",
                "dndActive": false,
                "brightnessPercent": Int(round(UIScreen.main.brightness * 100.0)),
                "brightnessAuto": false,
                "networkType": "wifi",
                "nfcSupported": false,
                "nfcEnabled": false,
                "notificationAccessGranted": false,
                "dndAccessGranted": false,
                "writeSettingsGranted": true
            ]
            if !audioName.isEmpty {
                res["audioDeviceName"] = audioName
            }
            call.resolve(res)
        }
    }

    @objc func isFirebaseInitialized(_ call: CAPPluginCall) {
        call.resolve(["initialized": false])
    }
}
