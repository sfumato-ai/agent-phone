# Agent Phone instructions

Use pstack to design, change, and verify Agent Phone. Write documentation, examples, code comments, CLI messages, and tests in English. See the [README](README.md) for setup and a complete example.

## Control a device

1. Set `AGENT_PHONE_OWNER` to a stable label for this agent or session. Run `devices` and select the requested Android (`<adb-serial>`) or iOS (`ios:<UDID>` or `ios-sim:<UDID>`) device by serial number.
2. Reserve an available device with `lease SERIAL --why TASK`. Give a reason for each read or action with `--why`. The limit is 80 characters for a lease and 200 for other commands.
3. Use `state` to check the foreground app, lock and screen state, and keyboard. Use `snapshot` to read each control's text, description, ID, coordinates, and focus state.
4. Choose an action that matches the user's request, including when a control sends, publishes, or deletes content. Send the input once. Read the screen again or use `wait` to verify its effect.
5. Release the device with `release SERIAL` when you finish or the task stops early.

## Select a control

- `find` and `tap` accept an exact label or `--id ID`. When several controls share a label, use an ID from the screen. The CLI reports `not_found` for zero matches and `ambiguous` for multiple matches. Read the screen again in either case.
- `set-text SERIAL TEXT --id ID` replaces the contents of a field. Without an ID, it uses the focused text field. For text that starts with a dash, put the options first, then `--`, then the text.
- `wait` waits up to ten seconds for at least one control with the given text or ID. After a search, for example, wait for a label on the results screen.
- If a custom control is missing from `snapshot`, save a JPEG with `screenshot SERIAL FILE.jpg`. Use the current image to choose coordinates for `tap SERIAL X Y` or `swipe SERIAL X1 Y1 X2 Y2`. Android uses pixels. iOS uses screen points, which `screenshot` returns in `points`.

The CLI writes JSON results to stdout and errors to stderr. Exit code 0 means the command received a successful response. If a tap or text input loses its response, check the device before deciding what to do next.

## iOS setup

- When Command Line Tools is active, point `DEVELOPER_DIR` at a full Xcode install by running `export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`.
- Install Appium and the XCUITest driver for the first WebDriverAgent build or for `push` and `pull`, then start Appium on loopback when needed:
  - `npm install -g appium`
  - `appium driver install xcuitest`
  - `appium --address 127.0.0.1 --port 4723`, or override the URL with loopback HTTP `AGENT_PHONE_APPIUM_URL`.
- Warm CLI commands and `watch` connect directly to WebDriverAgent over `/var/run/usbmuxd` on USB iPhones or over localhost on iPhone Simulators. They read controls from single-shot XML `/source` and use hardware MJPEG for screenshots. On macOS, `watch` streams 60 FPS hardware H.264 from wired USB iPhones through CoreMediaIO and falls back to WebDriverAgent MJPEG and JPEG screenshots. After the first Appium or Xcode build caches `*.xctestrun` under `~/.cache/agent-phone/ios/build/`, `agent-phone` starts WebDriverAgent with `xcodebuild test-without-building` without running an Appium server. Appium runs only for the first WebDriverAgent build or for `push` and `pull`. Set `AGENT_PHONE_IOS_CAPTURE=0` to force MJPEG mirroring. Set `AGENT_PHONE_IOS_DIRECT=0`, `AGENT_PHONE_IOS_MJPEG=0`, or `AGENT_PHONE_IOS_AUTOSTART=0` to disable direct WebDriverAgent connections, MJPEG screenshots, or automatic WebDriverAgent startup.
- For an iPhone Simulator (`ios-sim:<UDID>`), boot an available simulator with `xcrun simctl boot <UDID>`.
- For a physical USB iPhone (`ios:<UDID>`), connect over USB, tap Trust This Computer, turn on Developer Mode, and turn on Enable UI Automation under Developer settings. Configure Apple ID signing for WebDriverAgent with `AGENT_PHONE_IOS_TEAM_ID`, and optionally set `AGENT_PHONE_IOS_SIGNING_ID` and `AGENT_PHONE_IOS_WDA_BUNDLE_ID`.
- Pass bundle IDs to `open`, such as `com.apple.Preferences`, and add `--fresh` to stop the app before launching it. The `key` command supports `HOME`, `VOLUME_UP`, `VOLUME_DOWN`, `WAKEUP`, and `SLEEP`, accepts `LOCK` and `UNLOCK` as aliases, and rejects `--meta`. In `watch`, `BACK` taps the navigation bar back button or runs a left-edge swipe back, `HOME` and bottom-edge upward swipes call `/wda/homescreen`, and `RECENTS` opens the App Switcher. Both `tap X Y` and `swipe X1 Y1 X2 Y2` take screen points. Both `push` and `pull` accept an absolute path or `@bundle.id:path`, and `push --scan` imports media into Photos on iPhone Simulators with `xcrun simctl addmedia`.

## Connections and leases

On Android, the CLI connects directly to the ADB server over raw TCP at `127.0.0.1:5037` without spawning the `adb` binary or allocating local port forwards. Set `AGENT_PHONE_ADB_HOST` and `AGENT_PHONE_ADB_PORT` to override the address. If a USB phone appears as `unauthorized`, unlock it and accept the USB debugging prompt. Select a serial number whose state is `device`.

The Android driver uses raw ADB sockets (`shell,v2`, `sync:`, `tcp:9008`, and `localabstract:`) to launch apps, push and pull files, read Settings device names, check battery and temperature health, and stream `scrcpy-server` video and control. It calls UIAutomator2 directly over ADB `tcp:9008` to read controls, tap by label or ID, send Android keycodes with optional `--meta` modifiers, enter Unicode text, and capture a JPEG. On first use, it downloads pinned helpers (`u2.jar` 0.4.1 and, for `watch`, `scrcpy-server` 3.3.1), verifies their SHA-256 digests, caches them in `~/.cache/agent-phone`, and pushes them over ADB `sync:`.

On iOS, discovery runs `xcrun simctl` and `xcrun devicectl` to list `ios-sim:<UDID>` and `ios:<UDID>` targets. Warm CLI actions and `watch` connect directly to WebDriverAgent over `/var/run/usbmuxd` on USB iPhones or over localhost on iPhone Simulators, with stable per-UDID ports and derived-data directories under `~/.cache/agent-phone/ios`. They read controls from single-shot XML `/source` and use hardware MJPEG for screenshots. Once a first build caches `*.xctestrun` under `~/.cache/agent-phone/ios/build/`, `agent-phone` starts WebDriverAgent with `xcodebuild test-without-building`. It falls back to local Appium XCUITest at `http://127.0.0.1:4723` only when no cached build exists, startup fails, or a command runs `push` or `pull`. On Android, `watch` streams `scrcpy-server` H.264 without `UiAutomation` conflicts. On iOS, `watch` streams 60 FPS hardware H.264 through macOS CoreMediaIO on wired USB iPhones, and falls back to WebDriverAgent MJPEG and JPEG screenshots. When a lease ends or a client disconnects, `watch` cancels any held touch.

Redis defaults to `redis://127.0.0.1:6379/0`. Set `AGENT_PHONE_REDIS_URL` to override it. Use the same Redis database for every operator on the same host. Agent Phone scopes Redis keys to the hostname. Configure Redis persistence if routine definitions and history need to survive a server restart.

A lease lasts ten minutes. Only its owner can renew, act, or release it. The identity combines the host account with the optional `AGENT_PHONE_OWNER` label. Labels distinguish trusted local sessions. Any process under that account can choose the same label. The CLI imports existing file leases with their original expiry and the host account as owner. Stop older versions of the CLI before upgrading.

`devices` refreshes discovery on demand across Android and iOS. Active means the device reports `device`. Busy means active with a live lease. Offline, unauthorized, shutdown, and previously seen disconnected devices remain in the inventory. `lastSeen`, `since`, and `until` are Unix seconds. Other ADB or Appium clients can still act outside Agent Phone.

## Run and audit routines

- Save 1 to 100 steps as a JSON array. Each step is an array of strings beginning with a device command. Use `open`, `key`, `tap`, `swipe`, `set-text`, `wait`, `find`, `snapshot`, or `state`. Supply the device and reason at run time. Use `screenshot`, `push`, and `pull` directly when choosing a host file.
- `routine save NAME FILE.json` validates every step before replacing the stored definition. `routine list` lists names. `routine show NAME` returns the original steps. Redis stores routine definitions and their text arguments.
- Acquire a lease, then run `routine run NAME SERIAL --why TASK`. A run uses one snapshot of the definition and holds the device operation lock across its steps. It renews the owner's lease before each step. Release the lease after the run. Different devices can run independently.
- A failed run reports its ID, the one-based failed step, and how many earlier steps completed. Inspect the screen and history before repeating any input.
- `history SERIAL` returns up to 100 events, newest first, from the most recent 2,000 events for that device. Each attempted action records a start and an outcome. Use `actionId` to pair events and `runId` and `step` to trace a routine. A start without an outcome means delivery is uncertain. Records include the supplied reason, but omit field contents and screen dumps.

## Change the CLI

- Keep command syntax, validation, and `--help` in [src/cli.ts](src/cli.ts).
- Write all application code and tests in TypeScript. [src/types.ts](src/types.ts) holds shared domain types and [src/env.ts](src/env.ts) validates environment configuration. [src/devices.ts](src/devices.ts) parses Android and iOS targets and combines discovery. [src/adb.ts](src/adb.ts) implements the raw ADB TCP protocol (`devices`, `shell`, `send`, `push`, `pull`, `openStream`). [src/apple-devices.ts](src/apple-devices.ts) discovers iPhone Simulators and USB iPhones with Xcode `simctl` and `devicectl`. [src/manager.ts](src/manager.ts) checks ownership, runs routines, and records each action. [src/android.ts](src/android.ts) and [src/uiautomator.ts](src/uiautomator.ts) implement Android actions, health probing, and the UIAutomator2 helper over ADB `tcp:9008`. [src/ios.ts](src/ios.ts), [src/usbmux.ts](src/usbmux.ts), and [src/wda-runner.ts](src/wda-runner.ts) implement direct WebDriverAgent control over usbmuxd and localhost, cached `xcodebuild test-without-building` auto-boot, and Appium XCUITest fallback. [src/mirror.ts](src/mirror.ts), [src/ios-capture.ts](src/ios-capture.ts), [src/ios-mirror.ts](src/ios-mirror.ts), and [src/watch.ts](src/watch.ts) provide the Android `scrcpy-server` hub, macOS CoreMediaIO H.264 iOS capture, iOS H.264 and MJPEG hub, and local live watch server (`web/`). [src/store.ts](src/store.ts) manages Redis keys, leases, and history.
- Run `bun install --frozen-lockfile` to set up development dependencies. Run `bun run check` (`biome check . && tsc --noEmit && bun test`) before committing. The CLI tests exercise argument handling and the executable. The management, Android, and iOS tests start isolated local servers and stubs. Run [routines/check-settings.json](routines/check-settings.json) on Android or [routines/check-ios-settings.json](routines/check-ios-settings.json) on iOS to verify a live device.
