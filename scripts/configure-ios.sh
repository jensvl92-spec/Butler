#!/usr/bin/env bash
set -euo pipefail

APP_DIR="ios/App/App"
PLIST="$APP_DIR/Info.plist"

echo "🍎 Injecting Butler iOS/iPadOS native Swift plugins..."
cp ios-native/DeviceControlPlugin.swift "$APP_DIR/DeviceControlPlugin.swift"
cp ios-native/ButlerViewController.swift "$APP_DIR/ButlerViewController.swift"

# Use ButlerViewController in Main.storyboard so DeviceControlPlugin registers automatically
if [ -f "$APP_DIR/Base.lproj/Main.storyboard" ]; then
  python3 - <<'PY'
from pathlib import Path
import re

sb = Path("ios/App/App/Base.lproj/Main.storyboard")
txt = sb.read_text(encoding="utf-8")
# Replace CAPBridgeViewController (and any existing customModule="Capacitor") cleanly without duplicating attributes
txt = re.sub(
    r'customClass="CAPBridgeViewController"(?:\s+customModule="[^"]*")?(?:\s+customModuleProvider="[^"]*")?',
    'customClass="ButlerViewController" customModule="App" customModuleProvider="target"',
    txt
)
sb.write_text(txt, encoding="utf-8")
print("✅ Patched Main.storyboard -> ButlerViewController")
PY
fi

# Add Swift files to Xcode project cleanly via Ruby xcodeproj gem
ruby - <<'RUBY'
require 'xcodeproj'
project_path = 'ios/App/App.xcodeproj'
project = Xcodeproj::Project.open(project_path)
target = project.targets.find { |t| t.name == 'App' }
group = project.main_group.find_subpath('App', true)

['DeviceControlPlugin.swift', 'ButlerViewController.swift'].each do |filename|
  existing = group.files.find { |f| f.path == filename || f.display_name == filename }
  file_ref = existing || group.new_reference(filename)
  unless target.source_build_phase.files_references.include?(file_ref)
    target.source_build_phase.add_file_reference(file_ref)
  end
end

# Support both iPhone (1) and iPad (2) cleanly (Universal App for iPhone & iPad Pro M5!)
target.build_configurations.each do |cfg|
  cfg.build_settings['TARGETED_DEVICE_FAMILY'] = '1,2'
  cfg.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '15.0'
  cfg.build_settings['MARKETING_VERSION'] = '3.13.1'
  cfg.build_settings['CURRENT_PROJECT_VERSION'] = '52'
  cfg.build_settings['SWIFT_VERSION'] = '5.0'
end

project.save
puts "✅ Updated App.xcodeproj with Butler Swift plugins + Universal iPhone/iPad settings"
RUBY

echo "🍎 Configuring Info.plist cleanly via Python plistlib..."
python3 - <<'PY'
import plistlib
from pathlib import Path

plist_path = Path("ios/App/App/Info.plist")
with plist_path.open("rb") as f:
    data = plistlib.load(f)

data["CFBundleDisplayName"] = "Butler"
data["CFBundleShortVersionString"] = "3.13.1"
data["CFBundleVersion"] = "52"
data["UIRequiresFullScreen"] = False

# Dutch privacy usage descriptions (safely XML-escaped!)
data["NSMicrophoneUsageDescription"] = "Butler gebruikt je microfoon voor spraakcommando's."
data["NSSpeechRecognitionUsageDescription"] = "Butler zet je spraak om in tekst voor directe opdrachten."
data["NSLocationWhenInUseUsageDescription"] = "Butler gebruikt je locatie voor lokaal weer en navigatieroutes."
data["NSContactsUsageDescription"] = "Butler zoekt contactgegevens op wanneer je iemand wilt bellen, appen of mailen."
data["NSCameraUsageDescription"] = "Butler gebruikt de camera voor zaklampbediening en foto-analyse."
data["NSLocalNetworkUsageDescription"] = "Butler verbindt via je lokale Wi-Fi met je Home Assistant-server."

# Allow local HTTP Home Assistant servers (e.g. http://homeassistant.local:8123 / 192.168.x.x)
data["NSAppTransportSecurity"] = {
    "NSAllowsLocalNetworking": True,
    "NSAllowsArbitraryLoads": True,
}

# Deep-link URL scheme: butler:// (for OAuth callbacks + Siri/Action Button butler://voice)
data["CFBundleURLTypes"] = [
    {
        "CFBundleURLName": "com.aiha.app",
        "CFBundleURLSchemes": ["butler"],
    }
]

# External app schemes for Waze, Google Maps, Apple Maps, WhatsApp, Spotify, YouTube
data["LSApplicationQueriesSchemes"] = [
    "waze",
    "comgooglemaps",
    "maps",
    "whatsapp",
    "spotify",
    "youtube",
]

# Universal iPad Pro orientations (Portrait + Landscape + Split View + Stage Manager)
data["UISupportedInterfaceOrientations~ipad"] = [
    "UIInterfaceOrientationPortrait",
    "UIInterfaceOrientationPortraitUpsideDown",
    "UIInterfaceOrientationLandscapeLeft",
    "UIInterfaceOrientationLandscapeRight",
]

with plist_path.open("wb") as f:
    plistlib.dump(data, f, fmt=plistlib.FMT_XML)
print("✅ Patched Info.plist cleanly!")
PY

# Crisp 1024x1024 iOS/iPadOS App Icon from Butler's icon
if [ -f "src-tauri/icons/icon.png" ] && [ -d "$APP_DIR/Assets.xcassets/AppIcon.appiconset" ]; then
  sips -z 1024 1024 src-tauri/icons/icon.png --out "$APP_DIR/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png" >/dev/null
  echo "✅ Generated 1024x1024 iOS AppIcon"
fi

echo "✅ iOS/iPadOS configuration complete!"
