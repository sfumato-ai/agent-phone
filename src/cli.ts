#!/usr/bin/env bun
import { parseArgs } from "node:util";
import * as adb from "./adb";
import { resolveKey } from "./android";
import { parseDeviceTarget } from "./devices";
import { validateIosRemotePath } from "./ios";
import { execute } from "./manager";
import { startWatchServer } from "./watch";

const help = `Control an Android or iOS USB phone, emulator, or simulator.
agent-phone devices
agent-phone lease SERIAL --why TASK
agent-phone release SERIAL
agent-phone history SERIAL
agent-phone watch [SERIAL] [--port 8039] [--host 127.0.0.1]
agent-phone routine save NAME FILE.json | list | show NAME
agent-phone routine run NAME SERIAL --why TASK

Commands below take SERIAL and --why TASK.
  state                        active app, screen/lock and keyboard
  snapshot                     visible UI elements
  screenshot FILE.jpg          save the screen
  find LABEL | --id ID         show one matching element
  wait LABEL | --id ID         wait for a match (10 seconds)
  open APP|URL [--fresh] [--url URL]  launch an app (stop first with --fresh) or open a URL
  tap LABEL | --id ID | X Y           tap an element or a point
  set-text TEXT [--id ID]             replace text in the selected or focused field
  paste TEXT                          set the device clipboard text (iOS CoreDevice)
  swipe X1 Y1 X2 Y2                   swipe between two points (300 ms)
  key KEY [--meta N]                  send a key (HOME, BACK, LOCK, UNLOCK, WAKEUP, SLEEP, VOLUME_UP, or 0-400)
  push LOCAL REMOTE [--scan]          push a file onto the phone (--scan updates Gallery/Photos)
  pull REMOTE LOCAL                   pull a file from the phone

Use -- before positional text starting with a dash.`;

class UsageError extends Error {}

async function call(args: string[], input?: string): Promise<string> {
  const value = await execute(args, input);
  const result = args[0] === "find" ? value : Object.assign({ ok: true }, value);
  return JSON.stringify(result) + "\n";
}

function parseSafe<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    throw new UsageError(String(error));
  }
}

export function plan(argv: string[], routine?: string): string[] {
  const parsed = parseSafe(() =>
    parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        why: { type: "string" },
        id: { type: "string" },
        meta: { type: "string" },
        fresh: { type: "boolean" },
        scan: { type: "boolean" },
        url: { type: "string" },
        local: { type: "boolean" }, // Accepted by existing USB and emulator scripts.
      },
    }),
  );
  const { why: given, id, meta, fresh, scan, url } = parsed.values;
  const [command, serial, ...words] = parsed.positionals;
  const noExtra = meta === undefined && !fresh && !scan && url === undefined;
  if (
    command === "devices" &&
    serial === undefined &&
    given === undefined &&
    id === undefined &&
    noExtra
  )
    return ["phones"];
  if (!serial || !/^[\w.:-]{1,64}$/.test(serial) || serial.startsWith("-"))
    throw new UsageError(help);
  if (
    (command === "release" || command === "history") &&
    !words.length &&
    given === undefined &&
    id === undefined &&
    noExtra
  )
    return [command, serial];
  const why = given?.trim();
  if (!why || why.length > 200) throw new UsageError("Give --why with 1 to 200 characters.");
  if (routine !== undefined) {
    if (words.length || id !== undefined || !noExtra) throw new UsageError(help);
    return ["routine-run", serial, `--why=${why}`, "--", routine];
  }
  if (command === "lease") {
    if (why.length > 80) throw new UsageError("A lease task can contain up to 80 characters.");
    if (words.length || id !== undefined || !noExtra) throw new UsageError(help);
    return ["lease", serial, `--task=${why}`];
  }
  if (!command) throw new UsageError(help);
  const [action, ...options] = actionArgs(command, words, { id, meta, fresh, scan, url }, serial);
  return [action, serial, `--why=${why}`, ...options];
}

function isValidKey(value: string): boolean {
  const upper = value.trim().toUpperCase();
  if (upper === "LOCK" || upper === "UNLOCK") return true;
  try {
    resolveKey(value);
    return true;
  } catch {
    return false;
  }
}

function validateRemotePathFor(remotePath: string, serial?: string): void {
  if (serial && parseDeviceTarget(serial).platform === "ios") {
    try {
      validateIosRemotePath(remotePath);
    } catch {
      throw new UsageError(
        "Remote path must be an absolute path or @bundle.id:path without control characters or '..'.",
      );
    }
    return;
  }
  try {
    adb.validateRemotePath(remotePath);
    if (remotePath.split(/[\\/]/).includes("..")) throw new Error("invalid_remote_path");
  } catch {
    throw new UsageError(
      "Remote path must be an absolute path without control characters or '..'.",
    );
  }
}

function isValidHttpUrl(value: string): boolean {
  if (!value || value.length > 2048 || /\s/.test(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

function actionArgs(
  command: string,
  words: string[],
  opts: { id?: string; meta?: string; fresh?: boolean; scan?: boolean; url?: string } = {},
  serial?: string,
): [string, ...string[]] {
  const { id, meta, fresh, scan, url } = opts;
  const first = words[0];
  const noId = id === undefined;
  const noMeta = meta === undefined;
  const noExtra = noMeta && !fresh && !scan && url === undefined;

  if (command === "swipe" || (command === "tap" && words.length === 2)) {
    const count = command === "swipe" ? 4 : 2;
    if (
      !noId ||
      !noExtra ||
      words.length !== count ||
      !words.every((value) => /^\d+$/.test(value) && Number(value) <= 10000)
    )
      throw new UsageError(`Give ${count} coordinates, each an integer from 0 to 10000.`);
    return [command, "--", ...words];
  }

  switch (command) {
    case "state":
    case "snapshot":
      if (words.length === 0 && noId && noExtra) return [command === "snapshot" ? "ui" : "state"];
      break;
    case "open": {
      if (!noId || !noMeta || scan || words.length !== 1 || !first) break;
      if (/^https?:\/\//i.test(first)) {
        if (url !== undefined || !isValidHttpUrl(first)) {
          throw new UsageError("Invalid URL.");
        }
        return fresh ? [command, "--fresh", "--", first] : [command, "--", first];
      }
      if (!/^[A-Za-z][\w-]*(\.[\w-]+)+$/.test(first)) {
        throw new UsageError("Invalid app identifier.");
      }
      if (url !== undefined && !isValidHttpUrl(url)) {
        throw new UsageError("Invalid --url value.");
      }
      return [
        command,
        ...(fresh ? ["--fresh"] : []),
        ...(url !== undefined ? ["--url", url] : []),
        "--",
        first,
      ];
    }
    case "key":
      if (!first || !isValidKey(first)) throw new UsageError("Invalid key.");
      if (words.length === 1 && noId && !fresh && !scan && url === undefined) {
        if (!noMeta) {
          if (!/^\d+$/.test(meta) || Number(meta) > 0x7fffffff)
            throw new UsageError("Invalid --meta modifier mask.");
          return [command, "--meta", meta, "--", first];
        }
        return [command, "--", first];
      }
      break;
    case "screenshot":
      if (words.length === 1 && first && noId && noExtra) return [command, "--", first];
      break;
    case "push":
      if (
        words.length === 2 &&
        first &&
        words[1] &&
        noId &&
        noMeta &&
        !fresh &&
        url === undefined
      ) {
        validateRemotePathFor(words[1], serial);
        return scan ? [command, "--scan", "--", first, words[1]] : [command, "--", first, words[1]];
      }
      break;
    case "pull":
      if (words.length === 2 && first && words[1] && noId && noExtra) {
        validateRemotePathFor(first, serial);
        return [command, "--", first, words[1]];
      }
      break;
    case "tap":
    case "find":
    case "wait": {
      if (!noExtra) break;
      const selector =
        id && !words.length ? { id } : noId && words.length === 1 && first ? { text: first } : null;
      if (!selector) break;
      if (command === "wait") return ["wait", "--until", JSON.stringify({ see: selector })];
      return [command, "--on", JSON.stringify(selector)];
    }
    case "set-text":
      if (!noExtra || words.length !== 1 || first === undefined || id === "") break;
      if (id !== undefined) {
        const on = JSON.stringify({ id });
        return ["set-text", "--on", on, "--", first];
      }
      return ["set-text", "--", first];
    case "paste":
      if (noId && noExtra && words.length === 1 && first !== undefined) {
        return ["paste", "--", first];
      }
      break;
  }
  throw new UsageError(help);
}

async function runWatch(argv: string[]): Promise<void> {
  const parsed = parseSafe(() =>
    parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        port: { type: "string" },
        host: { type: "string" },
      },
    }),
  );
  if (parsed.positionals.length > 1) throw new UsageError(help);
  const serial = parsed.positionals[0];
  if (serial !== undefined && (!/^[\w.:-]{1,64}$/.test(serial) || serial.startsWith("-"))) {
    throw new UsageError(help);
  }
  const port = parsed.values.port === undefined ? 8039 : Number(parsed.values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new UsageError("Give --port as an integer from 0 to 65535.");
  }
  const host = parsed.values.host?.trim() || "127.0.0.1";
  const handle = startWatchServer({ host, port, initialSerial: serial });
  process.stdout.write(
    JSON.stringify({ ok: true, url: handle.url, port: handle.port, owner: handle.owner }) + "\n",
  );
  await new Promise<void>((resolve) => {
    const shutdown = () => {
      handle.stop();
      resolve();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

async function run(argv: string[]): Promise<string> {
  if (!argv.length || (argv.length === 1 && argv[0] === "--help")) return help + "\n";
  if (argv[0] === "watch") {
    await runWatch(argv.slice(1));
    return "";
  }
  if (argv[0] !== "routine") return call(plan(argv));
  const [, verb, name, ...rest] = argv;
  if (verb === "list" && name === undefined) return call(["routine-list"]);
  if (!name || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)) {
    throw new UsageError(
      "Give the routine a name of 1 to 64 letters, digits, hyphens or underscores.",
    );
  }
  if (verb === "show" && !rest.length) return call(["routine-show", name]);
  if (verb === "run") return call(plan(["run", ...rest], name));
  if (verb !== "save" || rest.length !== 1) throw new UsageError(help);
  const steps: unknown = await Bun.file(rest[0]!).json();
  if (!Array.isArray(steps) || !steps.length || steps.length > 100) {
    throw new UsageError("A routine is a JSON array of 1 to 100 steps.");
  }
  const commands = steps.map((step, index) => {
    try {
      if (!Array.isArray(step) || !step.every((v) => typeof v === "string") || !step[0]) {
        throw new Error("Expected a command and string arguments.");
      }
      if (step[0] === "screenshot" || step[0] === "push" || step[0] === "pull")
        throw new Error(`Use ${step[0]} directly to choose a local file.`);
      const { values, positionals } = parseArgs({
        args: step.slice(1),
        allowPositionals: true,
        options: {
          id: { type: "string" },
          meta: { type: "string" },
          fresh: { type: "boolean" },
          url: { type: "string" },
        },
      });
      return actionArgs(step[0], positionals, values);
    } catch (error) {
      throw new UsageError(`Step ${index + 1}: ${error instanceof Error ? error.message : error}`);
    }
  });
  return call(["routine-save", name], JSON.stringify({ steps, commands }));
}

if (import.meta.main) {
  try {
    process.stdout.write(await run(process.argv.slice(2)));
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(JSON.stringify({ error: error.message }));
      process.exitCode = 2;
    } else {
      const fields =
        error instanceof Error
          ? Object.fromEntries(
              ["matches", "runId", "failedStep", "completed"]
                .filter((k) => Object.hasOwn(error, k))
                .map((k) => [k, Reflect.get(error, k)]),
            )
          : {};
      console.error(
        JSON.stringify({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          ...fields,
        }),
      );
      process.exitCode = 1;
    }
  }
}
