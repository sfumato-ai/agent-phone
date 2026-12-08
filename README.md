<p align="center">
  <img alt="sfumato agent-phone: TypeScript CLI for AI agents to drive Android and iOS phones" src="docs/assets/agent-phone-banner-dark.png" width="100%">
</p>

# Agent Phone

Agent Phone is a TypeScript CLI that lets a coding agent control Android and iOS devices one step at a time. It reads on-screen text and controls through UIAutomator2 on Android and Appium XCUITest on iOS. The agent can open an app, tap a button, fill in a field, and check what changed.

![Agent Phone architecture in Sfumato Smoke & Signal: coding agents invoke the Bun CLI while operators watch and take control over WebSocket :8039; Redis tracks Android and iOS inventory, leases, locks, routines, and history, while raw ADB TCP :5037 drives Android (UIAutomator2 and 60 FPS scrcpy-server v3.3.1) and Appium XCUITest :4723 plus Xcode tools drive USB iPhones and iPhone Simulators.](docs/architecture.svg)

## Connect a device

Install Bun and Redis, then run `bun install --frozen-lockfile`. Start Redis on the same host (on macOS with Homebrew, run `brew services start redis`).

| Target | Serial format | Requirements |
| --- | --- | --- |
| Android phone or emulator | `<adb-serial>` (for example `emulator-5554`) | Android SDK Platform-Tools. Turn on **USB debugging** and authorize the host on a USB phone, or start an AVD in Android Studio’s **Device Manager**. The first screen read downloads a verified UIAutomator2 helper. |
| iPhone Simulator | `ios-sim:<UDID>` | macOS with full Xcode (`DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`), a booted simulator (`xcrun simctl boot <UDID>`), and local Appium (`xcuitest`) for the first WebDriverAgent build or `push`/`pull`. |
| Physical USB iPhone | `ios:<UDID>` | macOS with full Xcode, and local Appium (`xcuitest`) for the first WebDriverAgent build or `push`/`pull`. Connect over USB, tap **Trust This Computer**, enable **Developer Mode** and **Enable UI Automation** on the iPhone, and set `AGENT_PHONE_IOS_TEAM_ID` for WebDriverAgent signing. |

Warm iPhone CLI commands and `watch` talk directly to WebDriverAgent over `/var/run/usbmuxd` (USB) or localhost (Simulator), using single-shot XML `/source` and hardware MJPEG for screenshots and live mirroring. After the first Appium or Xcode build caches `*.xctestrun` under `~/.cache/agent-phone/ios/build/`, `agent-phone` auto-boots WebDriverAgent via `xcodebuild test-without-building` with no Appium server required. Set `AGENT_PHONE_IOS_DIRECT=0`, `AGENT_PHONE_IOS_MJPEG=0`, or `AGENT_PHONE_IOS_AUTOSTART=0` to disable direct WDA, MJPEG screenshots, or WDA auto-boot.

## Open Settings and check the result

Set `AGENT_PHONE_OWNER` to a distinct label for each agent or operator. It defaults to the host account when unset. Run `./agent-phone devices` and replace `SERIAL` and `APP` for your target (`com.android.settings` on Android, or `com.apple.Preferences` on an `ios-sim:<UDID>` / `ios:<UDID>` device).

```sh
export AGENT_PHONE_OWNER=codex
SERIAL=emulator-5554
APP=com.android.settings   # Use com.apple.Preferences on iOS
./agent-phone lease "$SERIAL" --why "Explore Settings"
./agent-phone open "$SERIAL" "$APP" --why "Open Settings"
./agent-phone state "$SERIAL" --why "Check which app is in the foreground"
./agent-phone snapshot "$SERIAL" --why "Read the controls on screen"
./agent-phone release "$SERIAL"
```

When Settings is in the foreground, `state` reports `com.android.settings` (Android) or `com.apple.Preferences` (iOS) in `answer.app`. Use the labels and IDs from `snapshot` to choose what to tap next.

## Manage devices, files, watch, and routines

`devices` reports how many devices are known, active, busy, and available across Android and iOS. Each row includes `platform`, `kind` (`usb`, `emulator`, or `simulator`), device name, OS version, health diagnosis (`booting`, `hot`, `battery_low`, `no_answer`, `unpaired`, `developer_mode_disabled`, `shutdown`, or transport state), Android battery and temperature when available, last observation, and current lease owner and task. Run `history SERIAL` for timestamped actions, owners, reasons, and outcomes.

- **Keys and app relaunch:** On Android, `key SERIAL WAKEUP|SLEEP|POWER|VOLUME_UP|VOLUME_DOWN|BACK|HOME|RECENTS|DEL|TAB|ESCAPE|0-400 [--meta N]` sends keycodes through UIAutomator2 (`pressKeyCode`). On iOS, `key` supports `HOME`, `VOLUME_UP`, `VOLUME_DOWN`, `WAKEUP`, and `SLEEP` (`LOCK` and `UNLOCK` aliases, without `--meta`). On both platforms, `open SERIAL APP --fresh` stops the app before launching it.
- **File transfer:** On Android, `push SERIAL LOCAL REMOTE [--scan]` and `pull SERIAL REMOTE LOCAL` stream bytes over native ADB `sync:` under the device lease and lock (`--scan` broadcasts `MEDIA_SCANNER_SCAN_FILE`). On iOS, `push` and `pull` transfer files through Appium using an absolute path or `@bundle.id:path`, and `push --scan` on an iPhone Simulator imports media into Photos via `xcrun simctl addmedia`.
- **Live browser watch and takeover:** `./agent-phone watch [SERIAL] [--port 8039]` starts a local viewer for both Android and iOS. Android devices stream 60 FPS H.264 through `scrcpy-server` v3.3.1 (zero `UiAutomation` conflict with `u2.jar`); iOS devices stream WebDriverAgent MJPEG with automatic JPEG fallback. Watch live while an agent runs, or click **Take control** to acquire the Redis lease and drive touch, scroll, keys, and paste.

A routine is a JSON array of CLI steps. See [routines/check-settings.json](routines/check-settings.json) for Android and [routines/check-ios-settings.json](routines/check-ios-settings.json) for iOS. Start on the main Settings screen and adapt any control ID for your device.

```sh
./agent-phone routine save check-settings routines/check-settings.json
./agent-phone routine list
./agent-phone routine show check-settings
./agent-phone lease "$SERIAL" --why "Check Settings"
./agent-phone routine run check-settings "$SERIAL" --why "Verify the Settings screen"
./agent-phone history "$SERIAL"
./agent-phone release "$SERIAL"
```

A run returns its ID, completed step count, and last result. The first failed step stops the run.

Run `./agent-phone --help` for the full command list. Codex and Claude Code use the [agent instructions](AGENTS.md).
