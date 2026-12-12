#!/usr/bin/env bash
set -euo pipefail

APP_DIR="ios/App/App"
PLIST="$APP_DIR/Info.plist"
PBXPROJ="ios/App/App.xcodeproj/project.pbxproj"

echo "🍎 Injecting Butler iOS/iPadOS native Swift plugins..."
cp ios-native/DeviceControlPlugin.swift "$APP_DIR/DeviceControlPlugin.swift"
cp ios-native/ButlerViewController.swift "$APP_DIR/ButlerViewController.swift"

# Use ButlerViewController in Main.storyboard so DeviceControlPlugin registers automatically
if [ -f "$APP_DIR/Base.lproj/Main.storyboard" ]; then
  sed -i '' 's/customClass="CAPBridgeViewController"/customClass="ButlerViewController" customModule="App" customModuleProvider="target"/g' "$APP_DIR/Base.lproj/Main.storyboard"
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
  cfg.build_settings['MARKETING_VERSION'] = '3.13.0'
  cfg.build_settings['CURRENT_PROJECT_VERSION'] = '52'
  cfg.build_settings['SWIFT_VERSION'] = '5.0'
end

project.save
puts "✅ Updated App.xcodeproj with Butler Swift plugins + Universal iPhone/iPad settings"
RUBY

echo "🍎 Configuring Info.plist (Local HA Networking, Permissions, Deep Links, iPad Pro Orientations)..."
plist_set() {
  /usr/libexec/PlistBuddy -c "Set :$1 $2" "$PLIST" 2>/dev/null || /usr/libexec/PlistBuddy -c "Add :$1 $3 $2" "$PLIST"
}

plist_set "CFBundleDisplayName" "Butler" "string"
plist_set "CFBundleShortVersionString" "3.13.0" "string"
plist_set "CFBundleVersion" "52" "string"
plist_set "UIRequiresFullScreen" "false" "bool"

# Privacy usage descriptions (Dutch)
plist_set "NSMicrophoneUsageDescription" "Butler gebruikt je microfoon voor spraakcommando's." "string"
plist_set "NSSpeechRecognitionUsageDescription" "Butler zet je spraak om in tekst voor directe opdrachten." "string"
plist_set "NSLocationWhenInUseUsageDescription" "Butler gebruikt je locatie voor lokaal weer en navigatieroutes." "string"
plist_set "NSContactsUsageDescription" "Butler zoekt contactgegevens op wanneer je iemand wilt bellen, appen of mailen." "string"
plist_set "NSCameraUsageDescription" "Butler gebruikt de camera voor zaklampbediening en foto-analyse." "string"
plist_set "NSLocalNetworkUsageDescription" "Butler verbindt via je lokale Wi-Fi met je Home Assistant-server." "string"

# Allow local HTTP Home Assistant servers (e.g. http://homeassistant.local:8123 / 192.168.x.x)
/usr/libexec/PlistBuddy -c "Delete :NSAppTransportSecurity" "$PLIST" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :NSAppTransportSecurity dict" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :NSAppTransportSecurity:NSAllowsLocalNetworking bool true" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :NSAppTransportSecurity:NSAllowsArbitraryLoads bool true" "$PLIST"

# Deep-link URL scheme: butler:// (for OAuth callbacks + Siri/Action Button butler://voice)
/usr/libexec/PlistBuddy -c "Delete :CFBundleURLTypes" "$PLIST" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes array" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0 dict" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLName string com.aiha.app" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes array" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string butler" "$PLIST"

# External app schemes for Waze, Google Maps, Apple Maps, WhatsApp, Spotify, YouTube
/usr/libexec/PlistBuddy -c "Delete :LSApplicationQueriesSchemes" "$PLIST" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :LSApplicationQueriesSchemes array" "$PLIST"
for scheme in waze comgooglemaps maps whatsapp spotify youtube; do
  /usr/libexec/PlistBuddy -c "Add :LSApplicationQueriesSchemes: string $scheme" "$PLIST"
done

# Universal iPad Pro orientations (Portrait + Landscape + Split View)
/usr/libexec/PlistBuddy -c "Delete :UISupportedInterfaceOrientations~ipad" "$PLIST" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :UISupportedInterfaceOrientations~ipad array" "$PLIST"
for orient in UIInterfaceOrientationPortrait UIInterfaceOrientationPortraitUpsideDown UIInterfaceOrientationLandscapeLeft UIInterfaceOrientationLandscapeRight; do
  /usr/libexec/PlistBuddy -c "Add :UISupportedInterfaceOrientations~ipad: string $orient" "$PLIST"
done

# Crisp 1024x1024 iOS/iPadOS App Icon from Butler's icon
if [ -f "src-tauri/icons/icon.png" ] && [ -d "$APP_DIR/Assets.xcassets/AppIcon.appiconset" ]; then
  sips -z 1024 1024 src-tauri/icons/icon.png --out "$APP_DIR/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png" >/dev/null
  echo "✅ Generated 1024x1024 iOS AppIcon"
fi

echo "✅ iOS/iPadOS configuration complete!"
