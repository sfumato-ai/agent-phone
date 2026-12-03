<p align="center">
  <img alt="sfumato agent-phone: TypeScript CLI for AI agents to drive Android phones" src="docs/assets/agent-phone-banner-dark.png" width="100%">
</p>

# Agent Phone

Agent Phone is a TypeScript CLI that lets a coding agent control Android one step at a time. It uses UIAutomator2 to read text and controls on the screen. The agent can open an app, tap a button, fill in a field, and check what changed.

![Agent Phone architecture in Sfumato Smoke & Signal: coding agents invoke the Bun CLI while operators watch and take control over WebSocket :8039; Redis tracks inventory, leases, locks, routines, and history, while raw ADB TCP :5037 drives UIAutomator2 and 60 FPS scrcpy-server v3.3.1 on USB phones or emulators.](docs/architecture.svg)

## Connect a device

Install Bun, Redis, and Android SDK Platform-Tools. In the project directory, run `bun install --frozen-lockfile`. Start Redis on the same host. On macOS with Homebrew, run `brew services start redis`.

The first screen read on a new device downloads a verified UIAutomator2 helper.

For a USB phone, turn on **USB debugging** and authorize the Mac on the phone. For an emulator, start it in Android Studio’s **Device Manager**.

## Open Settings and check the result

Set `AGENT_PHONE_OWNER` to a distinct label for each agent or operator. It defaults to the host account when unset. Run `./agent-phone devices` and replace `emulator-5554` with the serial number of your device.

```sh
export AGENT_PHONE_OWNER=codex
SERIAL=emulator-5554
./agent-phone lease "$SERIAL" --why "Explore Android settings"
./agent-phone open "$SERIAL" com.android.settings --why "Open Settings"
./agent-phone state "$SERIAL" --why "Check which app is in the foreground"
./agent-phone snapshot "$SERIAL" --why "Read the controls on screen"
./agent-phone release "$SERIAL"
```

When Settings is in the foreground, `state` reports `com.android.settings` in `answer.app`. Use the labels and IDs from `snapshot` to choose what to tap next.

## Manage devices, files, watch, and routines

`devices` reports how many phones are known, active, busy, and available. Each row includes the Settings device name, Android version, battery level, temperature, health diagnosis (`booting`, `hot`, `battery_low`, `no_answer`, or ADB state), last observation, and current lease owner and task. Run `history SERIAL` for timestamped actions, owners, reasons, and outcomes.

- **Keys and app relaunch:** `key SERIAL WAKEUP|SLEEP|POWER|VOLUME_UP|VOLUME_DOWN|BACK|HOME|RECENTS|DEL|TAB|ESCAPE|0-400 [--meta N]` sends Android keycodes through UIAutomator2 (`pressKeyCode`). `open SERIAL PACKAGE --fresh` force-stops the app before launching it.
- **File transfer:** `push SERIAL LOCAL REMOTE [--scan]` and `pull SERIAL REMOTE LOCAL` stream files over native ADB `sync:` under the device lease and lock (`--scan` broadcasts `MEDIA_SCANNER_SCAN_FILE` so Gallery indexes pushed media).
- **Live browser watch and takeover:** `./agent-phone watch [SERIAL] [--port 8039]` starts a local viewer backed by `scrcpy-server` v3.3.1 (zero `UiAutomation` conflict with `u2.jar`). Watch live H.264 video while an agent runs, or click **Take control** to acquire the Redis lease and drive the phone at 60 Hz with touch, trackpad scroll, keyboard, and paste.

A routine is a JSON array of CLI steps. The [Settings example](routines/check-settings.json) opens Settings, waits for its search control, and reads the foreground app. Start on the main Settings screen. Android can reopen the last Settings page. Use a control ID from your device when adapting the example.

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
