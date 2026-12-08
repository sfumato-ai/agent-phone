# Agent Phone instructions

Use pstack to design, change, and verify Agent Phone. Write documentation, examples, code comments, CLI messages, and tests in English. See the [README](README.md) for setup and a complete example.

## Control a device

1. Set `AGENT_PHONE_OWNER` to a stable label for this agent or session. Run `devices` and select the requested Android (`<adb-serial>`) or iOS (`ios:<UDID>` or `ios-sim:<UDID>`) device by serial number.
2. Reserve an available device with `lease SERIAL --why TASK`. Give a reason for each read or action with `--why`. The limit is 80 characters for a lease and 200 for other commands.
3. Use `state` to check the foreground app, lock/screen state, and keyboard. Use `snapshot` to read each control’s text, description, ID, coordinates, and focus state.
4. Choose an action that serves the user’s request, including when a control sends, publishes, or deletes content. Send the input once. Read the screen again or use `wait` to verify its effect.
5. Release the device with `release SERIAL` when you finish or the task stops early.

## Select a control

- `find` and `tap` accept an exact label or `--id ID`. When several controls share a label, use an ID from the screen. The CLI reports `not_found` for zero matches and `ambiguous` for multiple matches. Read the screen again in either case.
- `set-text SERIAL TEXT --id ID` replaces the contents of a field. Without an ID, it uses the focused text field. For text that starts with a dash, put the options first, then `--`, then the text.
- `wait` waits up to ten seconds for at least one control with the given text or ID. After a search, for example, wait for a label on the results screen.
- If a custom control is missing from `snapshot`, save a JPEG with `screenshot SERIAL FILE.jpg`. Use the current image to choose coordinates for `tap SERIAL X Y` or `swipe SERIAL X1 Y1 X2 Y2`. Android uses pixels; iOS uses screen points (returned in `points` by `screenshot`).

The CLI writes JSON results to stdout and errors to stderr. Exit code 0 means the command received a successful response. If a tap or text input loses its response, check the device before deciding what to do next.

## iOS setup

- Point `DEVELOPER_DIR` at a full Xcode install when Command Line Tools is active: `export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`.
- Install Appium and the XCUITest driver for the first WebDriverAgent build or `push`/`pull`, then start Appium on loopback when needed:
  - `npm install -g appium`
  - `appium driver install xcuitest`
  - `appium --address 127.0.0.1 --port 4723` (override with loopback HTTP `AGENT_PHONE_APPIUM_URL`).
- **Direct WDA fast path:** Warm CLI commands and `watch` talk directly to WebDriverAgent over `/var/run/usbmuxd` (USB) or localhost (Simulator), using single-shot XML `/source` and hardware MJPEG for screenshots and live mirroring. After the first Appium/Xcode build caches `*.xctestrun` under `~/.cache/agent-phone/ios/build/`, `agent-phone` auto-boots WDA via `xcodebuild test-without-building` with no Appium server required (Appium is only needed for the first WDA build or `push`/`pull`). Escape hatches: `AGENT_PHONE_IOS_DIRECT=0`, `AGENT_PHONE_IOS_MJPEG=0`, and `AGENT_PHONE_IOS_AUTOSTART=0`.
- **iPhone Simulator (`ios-sim:<UDID>`):** Boot an available simulator with `xcrun simctl boot <UDID>`.
- **Physical USB iPhone (`ios:<UDID>`):** Connect by USB, tap **Trust This Computer**, turn **Developer Mode** ON, and turn **Enable UI Automation** ON under Developer settings. Configure Apple ID signing for WebDriverAgent via `AGENT_PHONE_IOS_TEAM_ID` (and optional `AGENT_PHONE_IOS_SIGNING_ID` and `AGENT_PHONE_IOS_WDA_BUNDLE_ID`).
- **iOS command notes:** Use bundle IDs for `open` (for example `com.apple.Preferences`, with `--fresh` to terminate before launch). `key` supports `HOME`, `VOLUME_UP`, `VOLUME_DOWN`, `WAKEUP`, and `SLEEP` (`LOCK`/`UNLOCK` aliases; `--meta` is not supported). `tap X Y` and `swipe X1 Y1 X2 Y2` take screen points. `push` and `pull` accept an absolute path or `@bundle.id:path`, and `push --scan` imports media into Photos on Simulators via `xcrun simctl addmedia`.

## Connections and leases

On Android, the CLI connects directly to the ADB server over raw TCP at `127.0.0.1:5037` (override with `AGENT_PHONE_ADB_HOST` and `AGENT_PHONE_ADB_PORT`) without spawning the `adb` binary or allocating local port forwards. If a USB phone appears as `unauthorized`, unlock it and accept the USB debugging prompt. Select a serial number whose state is `device`.

The Android driver uses raw ADB sockets (`shell,v2`, `sync:`, `tcp:9008`, and `localabstract:`) to launch apps, push/pull files, probe Settings device names and battery/temperature health, and stream `scrcpy-server` video/control. It calls UIAutomator2 directly over ADB `tcp:9008` to read controls, tap by label or ID, send Android keycodes with optional `--meta` modifiers, enter Unicode text, and capture a JPEG. On first use, it downloads pinned helpers (`u2.jar` 0.4.1 and, for `watch`, `scrcpy-server` 3.3.1), verifies their SHA-256 digests, caches them in `~/.cache/agent-phone`, and pushes them over ADB `sync:`.

On iOS, discovery uses `xcrun simctl` and `xcrun devicectl` (`ios-sim:<UDID>` and `ios:<UDID>`). Warm CLI actions and `watch` connect directly to WebDriverAgent over `/var/run/usbmuxd` (USB) or localhost (Simulator) with stable per-UDID ports and derived-data directories under `~/.cache/agent-phone/ios`, using single-shot XML `/source` and hardware MJPEG for screenshots and live mirroring. Once `*.xctestrun` is cached under `~/.cache/agent-phone/ios/build/`, `agent-phone` auto-boots WDA via `xcodebuild test-without-building` and falls back to local Appium XCUITest (`http://127.0.0.1:4723`) only when no cached build exists, startup fails, or for `push`/`pull`. `watch` streams `scrcpy-server` H.264 on Android (without `UiAutomation` conflict) and WebDriverAgent MJPEG (falling back to JPEG screenshots) on iOS, cancelling any held touch immediately on lease release or disconnect.

Redis defaults to `redis://127.0.0.1:6379/0`. Set `AGENT_PHONE_REDIS_URL` to override it. Use the same Redis database for every operator on the same host. Keys are scoped to the hostname. Configure Redis persistence if routine definitions and history need to survive a server restart.

A lease lasts ten minutes. Only its owner can renew, act, or release it. The identity combines the host account with the optional `AGENT_PHONE_OWNER` label. Labels distinguish trusted local sessions. Any process under that account can choose the same label. Existing file leases are imported with their original expiry and the account as owner. Stop older versions of the CLI before upgrading.

`devices` refreshes discovery on demand across Android and iOS. Active means the device reports `device`. Busy means active with a live lease. Offline, unauthorized, shutdown, and previously seen disconnected devices remain in the inventory. `lastSeen`, `since`, and `until` are Unix seconds. Other ADB or Appium clients can still act outside Agent Phone.

## Run and audit routines

- Save 1 to 100 steps as a JSON array. Each step is an array of strings beginning with a device command. Use `open`, `key`, `tap`, `swipe`, `set-text`, `wait`, `find`, `snapshot`, or `state`. Supply the device and reason at run time. Use `screenshot`, `push`, and `pull` directly when choosing a host file.
- `routine save NAME FILE.json` validates every step before replacing the stored definition. `routine list` lists names. `routine show NAME` returns the original steps. Routine files and their text arguments are stored in Redis.
- Acquire a lease, then run `routine run NAME SERIAL --why TASK`. A run uses one snapshot of the definition and holds the device operation lock across its steps. It renews the owner's lease before each step. Release the lease after the run. Different devices can run independently.
- A failed run reports its ID, the one-based failed step, and how many earlier steps completed. Inspect the screen and history before repeating any input.
- `history SERIAL` returns up to 100 events, newest first, from the most recent 2,000 events for that device. Each attempted action records a start and an outcome. Use `actionId` to pair events and `runId` and `step` to trace a routine. A start without an outcome means delivery is uncertain. Records include the supplied reason, but omit field contents and screen dumps.

## Change the CLI

- Keep command syntax, validation, and `--help` in [src/cli.ts](src/cli.ts).
- Write all application code and tests in TypeScript. [src/types.ts](src/types.ts) holds shared domain types and [src/env.ts](src/env.ts) validates environment configuration. [src/devices.ts](src/devices.ts) parses Android and iOS targets and combines discovery. [src/adb.ts](src/adb.ts) speaks the raw ADB TCP protocol (`devices`, `shell`, `send`, `push`, `pull`, `openStream`). [src/apple-devices.ts](src/apple-devices.ts) discovers iPhone Simulators and USB iPhones via Xcode `simctl` and `devicectl`. [src/manager.ts](src/manager.ts) checks ownership, runs routines, and records each action. [src/android.ts](src/android.ts) and [src/uiautomator.ts](src/uiautomator.ts) implement Android actions, health probing, and the UIAutomator2 helper over ADB `tcp:9008`. [src/ios.ts](src/ios.ts), [src/usbmux.ts](src/usbmux.ts), and [src/wda-runner.ts](src/wda-runner.ts) implement direct WebDriverAgent control over usbmuxd/localhost, cached `xcodebuild test-without-building` auto-boot, and Appium XCUITest fallback. [src/mirror.ts](src/mirror.ts), [src/ios-mirror.ts](src/ios-mirror.ts), and [src/watch.ts](src/watch.ts) provide the Android `scrcpy-server` hub, iOS MJPEG/JPEG hub, and local live watch server (`web/`). [src/store.ts](src/store.ts) owns Redis keys, leases, and history.
- Run `bun install --frozen-lockfile` to set up development dependencies. Run `bun run check` (`biome check . && tsc --noEmit && bun test`) before committing. The CLI tests exercise argument handling and the executable. The management, Android, and iOS tests start isolated local servers and stubs. Run [routines/check-settings.json](routines/check-settings.json) on Android or [routines/check-ios-settings.json](routines/check-ios-settings.json) on iOS to verify a live device.
