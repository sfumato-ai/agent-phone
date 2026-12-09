<p align="center">
  <img alt="sfumato agent-phone, a TypeScript CLI for AI agents to drive Android and iOS phones" src="docs/assets/agent-phone-banner-dark.png" width="100%">
</p>

# Agent Phone

Agent Phone is a TypeScript CLI that lets a coding agent control Android and iOS devices one step at a time. It uses UIAutomator2 on Android, and CoreDevice RemoteXPC plus optional WebDriverAgent on iOS. Appium XCUITest handles only the first WebDriverAgent build and file transfer. The agent can open an app, tap a button, fill in a field, and check what changed.

![Agent Phone architecture diagram. Coding agents invoke the Bun CLI while operators watch and take control over WebSocket on port 8039. Redis tracks Android and iOS inventory, leases, locks, routines, and history. Raw ADB TCP on port 5037 drives Android with UIAutomator2 and 60 FPS scrcpy-server v3.3.1, while WebDriverAgent, Appium XCUITest on port 4723, and Xcode tools drive USB iPhones and iPhone Simulators.](docs/architecture.svg)

## Connect a device

Install Bun and Redis, start Redis on the same host, then install `agent-phone` globally or run it from a checkout.

```sh
# macOS with Homebrew
brew install redis oven-sh/bun/bun
brew services start redis

# Global install with Bun
bun add -g @sfumato-ai/agent-phone
agent-phone --version
```

You can also run it without a global install using `bunx @sfumato-ai/agent-phone`, or run from source after cloning the repository with `bun install --frozen-lockfile` and `./agent-phone`.

| Target | Serial format | Requirements |
| --- | --- | --- |
| Android phone or emulator | `<adb-serial>`, such as `emulator-5554` | Android SDK Platform-Tools. Turn on USB debugging and authorize the host on a USB phone, or start an AVD in Android Studio's Device Manager. The first screen read downloads a verified UIAutomator2 helper. |
| iPhone Simulator | `ios-sim:<UDID>` | macOS with full Xcode (`DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`), a booted simulator (`xcrun simctl boot <UDID>`), and local Appium with the `xcuitest` driver for the first WebDriverAgent build or for `push` and `pull`. |
| Physical USB iPhone | `ios:<UDID>` | **Zero-WDA mode on macOS or Linux.** Requires iOS 17 or newer, a USB connection, Trust This Computer, Developer Mode, and Apple's mounted Developer Disk Image. Covers `devices`, `watch`, `open` with a bundle ID or URL, `state`, `snapshot`, `find`, `wait`, `screenshot`, `tap`, `swipe`, `key`, and `paste` with no app install and no 7-day signing renewal. **Optional WebDriverAgent mode.** Adds `set-text`, iOS 18 live typing, `state` foreground app and keyboard fields, `push`, and `pull`. Requires macOS Xcode, UI Automation enabled, `AGENT_PHONE_IOS_TEAM_ID`, and local Appium for the first build, `push`, or `pull`. |

### Physical USB iPhone without WebDriverAgent (macOS and Linux)

CoreDevice RemoteXPC runs against Apple's signed Developer Disk Image, so nothing is installed on the iPhone and there is no 7-day personal-team certificate expiration.

1. **One-time setup per iPhone:**
   - Connect the iPhone over USB and tap **Trust This Computer**.
   - Enable **Developer Mode** under **Settings > Privacy & Security > Developer Mode**, let the phone reboot, and confirm **Turn On**. On Linux without a Mac, run `pymobiledevice3 amfi enable-developer-mode` to reveal the toggle.
   - Set **Settings > Display & Brightness > Auto-Lock > Never** so the screen stays awake while plugged in.
   - Mount Apple's Developer Disk Image: automatic on macOS with Xcode (or run `xcrun devicectl list devices`), or run `pymobiledevice3 mounter auto-mount` once on Linux.
2. **Host services:**
   - **macOS:** macOS `remoted` opens a per-device IPv6 tunnel automatically. Run with `AGENT_PHONE_IOS_AUTOSTART=0` if you do not want `agent-phone` to launch WebDriverAgent.
   - **Linux / Raspberry Pi:** install `usbmuxd`, `ffmpeg` (for JPEG screenshots), and `pymobiledevice3`, then keep `usbmuxd` and `sudo pymobiledevice3 remote tunneld` running in the background. `agent-phone` discovers USB iPhones over `/var/run/usbmuxd` and queries `tunneld` at `AGENT_PHONE_IOS_TUNNELD_URL` (default `http://127.0.0.1:49151`).

CoreDevice runs `open` with a bundle ID or URL, `state` lock and screen power, `snapshot`, `find`, `wait`, `screenshot`, coordinate `tap`, `swipe`, `key` (`HOME`, `VOLUME_UP`, `VOLUME_DOWN`, `LOCK`, `SLEEP`), clipboard `paste`, live `watch` input over `IndigoHID`, and live video over macOS CoreMediaIO H.264 at 60 FPS or Linux CoreDevice PNG frames. Selector `tap` works when `AXAuditDaemon` returns element bounds. On iOS 18.7 App Store apps, `AXAuditDaemon` omits bounds, so use `screenshot` and coordinate `tap`. WebDriverAgent is optional and adds `set-text`, iOS 18 live keyboard typing, `state` foreground app and keyboard fields, and navigation-bar `Back` button lookup.

When WebDriverAgent is enabled, warm iOS CLI commands and `watch` connect directly to it over `/var/run/usbmuxd` on USB iPhones or over localhost on iPhone Simulators, reading controls from single-shot XML `/source`. After the first Appium or Xcode build caches `*.xctestrun` under `~/.cache/agent-phone/ios/build/`, `agent-phone` starts WebDriverAgent with `xcodebuild test-without-building` without running an Appium server. Set `AGENT_PHONE_IOS_HID=0`, `AGENT_PHONE_IOS_CAPTURE=0`, `AGENT_PHONE_IOS_DIRECT=0`, `AGENT_PHONE_IOS_MJPEG=0`, or `AGENT_PHONE_IOS_AUTOSTART=0` to disable CoreDevice HID/RPCs, macOS CoreMediaIO H.264 capture, direct WebDriverAgent connections, MJPEG screenshots, or automatic WebDriverAgent startup.

## Open Settings and check the result

Set `AGENT_PHONE_OWNER` to a distinct label for each agent or operator. It defaults to the host account when unset. Run `agent-phone devices`, then replace `SERIAL` and `APP` for your target. Use `com.android.settings` on Android, or `com.apple.Preferences` on an `ios-sim:<UDID>` or `ios:<UDID>` device.

```sh
export AGENT_PHONE_OWNER=codex
SERIAL=emulator-5554
APP=com.android.settings   # Use com.apple.Preferences on iOS
agent-phone lease "$SERIAL" --why "Explore Settings"
agent-phone open "$SERIAL" "$APP" --why "Open Settings"
agent-phone state "$SERIAL" --why "Check screen, lock, and foreground app"
agent-phone snapshot "$SERIAL" --why "Read the controls on screen"
agent-phone release "$SERIAL"
```

When Settings is in the foreground, `state` reports `com.android.settings` on Android, or `com.apple.Preferences` on iOS when WebDriverAgent is active. In zero-WDA CoreDevice mode on iOS, `state` reports `screenOn` and `locked` with `app: null`. Use the labels and IDs from `snapshot` to choose what to tap next.

## Manage devices, files, watch, and routines

`devices` reports how many Android and iOS devices are known, active, busy, and available. Each row includes `platform`, `kind` (`usb`, `emulator`, or `simulator`), device name, OS version, last observation, and current lease owner and task. It also includes Android battery and temperature when available, plus a health diagnosis (`booting`, `hot`, `battery_low`, `no_answer`, `unpaired`, `developer_mode_disabled`, `shutdown`, or transport state). Run `history SERIAL` for timestamped actions, owners, reasons, and outcomes.

- On Android, `key SERIAL WAKEUP|SLEEP|POWER|VOLUME_UP|VOLUME_DOWN|BACK|HOME|RECENTS|DEL|TAB|ESCAPE|0-400 [--meta N]` sends keycodes through UIAutomator2 (`pressKeyCode`). On iOS, `key` supports `HOME`, `VOLUME_UP`, `VOLUME_DOWN`, `WAKEUP`, and `SLEEP`, accepts `LOCK` and `UNLOCK` as aliases, and rejects `--meta`. On both platforms, `open SERIAL APP [--fresh] [--url URL]` launches an app with an optional stop and deep link, and `open SERIAL URL [--fresh]` opens an HTTP or HTTPS URL. On CoreDevice iOS, `paste SERIAL TEXT` sets the device clipboard.
- On Android, `push SERIAL LOCAL REMOTE [--scan]` and `pull SERIAL REMOTE LOCAL` stream bytes over native ADB `sync:` under the device lease and lock, and `--scan` broadcasts `MEDIA_SCANNER_SCAN_FILE`. On iOS, `push` and `pull` transfer files through Appium with an absolute path or `@bundle.id:path`, and `push --scan` imports media into Photos on an iPhone Simulator with `xcrun simctl addmedia`.
- `agent-phone watch [SERIAL] [--port 8039]` starts a local browser viewer for Android and iOS. Android devices stream 60 FPS H.264 through `scrcpy-server` v3.3.1 without `UiAutomation` conflicts against `u2.jar`. On macOS, wired USB iPhones stream 60 FPS hardware H.264 through CoreMediaIO and fall back to WebDriverAgent MJPEG, CoreDevice PNG frames, and JPEG screenshots. On Linux, wired USB iPhones stream CoreDevice PNG frames without WebDriverAgent (or WebDriverAgent MJPEG when running). Set `AGENT_PHONE_IOS_CAPTURE=0` to disable CoreMediaIO. iPhone Simulators stream WebDriverAgent MJPEG and fall back to JPEG screenshots. Watch live while an agent runs, or click Take control to acquire the Redis lease and send touch, live 60 Hz drag, scroll, paste, and hardware keys. On physical iOS 17+ devices, live touch, drag, scroll, `HOME`, `RECENTS`, volume, lock, and `paste` run directly over CoreDevice Indigo HID and Pasteboard with automatic fallback to WebDriverAgent. In the browser viewer on iOS, `BACK` taps the navigation bar back button when WebDriverAgent is active or runs a left-edge swipe back, `HOME` and bottom-edge upward swipes open the Home screen, and `RECENTS` opens the App Switcher.

A routine is a JSON array of CLI steps. See [routines/check-settings.json](routines/check-settings.json) for Android and [routines/check-ios-settings.json](routines/check-ios-settings.json) for iOS. Start on the main Settings screen and adapt any control ID for your device.

```sh
agent-phone routine save check-settings routines/check-settings.json
agent-phone routine list
agent-phone routine show check-settings
agent-phone lease "$SERIAL" --why "Check Settings"
agent-phone routine run check-settings "$SERIAL" --why "Verify the Settings screen"
agent-phone history "$SERIAL"
agent-phone release "$SERIAL"
```

A run returns its ID, completed step count, and last result. The first failed step stops the run.

Run `agent-phone --help` for the full command list. Codex and Claude Code use the [agent instructions](AGENTS.md).
