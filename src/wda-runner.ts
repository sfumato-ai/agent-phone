import { type SpawnOptions, spawn } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { appleDeveloperDirectory } from "./apple-devices";
import { connectTcp, connectUsbPort, usbmuxSocketPath, WdaClient } from "./usbmux";

export type WdaSpawnedProcess = {
  exitCode?: number | null;
  unref(): void;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  once(event: "error", listener: (err: Error) => void): unknown;
  off?(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  off?(event: "error", listener: (err: Error) => void): unknown;
};

export type WdaSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => WdaSpawnedProcess;

export type WdaStartOptions = {
  timeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
  developerDir?: string;
  xcodebuildBin?: string;
  spawn?: WdaSpawnFn;
  probe?: () => Promise<boolean>;
};

const inflightStarts = new Map<string, Promise<boolean>>();

export async function findCachedXctestrun(
  derivedDataPath: string,
  physical: boolean,
): Promise<string | undefined> {
  const productsDir = join(derivedDataPath, "Build", "Products");
  let entries: string[];
  try {
    entries = await readdir(productsDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }

  let bestPath: string | undefined;
  let bestMtimeMs = Number.NEGATIVE_INFINITY;

  for (const entry of entries) {
    const lower = entry.toLowerCase();
    if (!lower.endsWith(".xctestrun")) continue;
    if (physical) {
      if (!lower.includes("iphoneos") || lower.includes("iphonesimulator")) continue;
    } else if (!lower.includes("iphonesimulator")) {
      continue;
    }
    const fullPath = join(productsDir, entry);
    try {
      const info = await stat(fullPath);
      if (!info.isFile()) continue;
      if (info.mtimeMs > bestMtimeMs) {
        bestMtimeMs = info.mtimeMs;
        bestPath = fullPath;
      }
    } catch {
      // Ignore entries that disappear or cannot be read.
    }
  }

  return bestPath;
}

export async function probeDirectWda(
  udid: string,
  physical: boolean,
  wdaLocalPort: number,
  timeoutMs = 800,
): Promise<boolean> {
  let client: WdaClient | undefined;
  try {
    const socket = physical
      ? await connectUsbPort(udid, 8100, usbmuxSocketPath(), timeoutMs)
      : await connectTcp("127.0.0.1", wdaLocalPort, timeoutMs);
    client = new WdaClient(socket);
    await client.request("GET", "/status", undefined, timeoutMs);
    return true;
  } catch {
    return false;
  } finally {
    client?.close();
  }
}

function awaitWithSignal(promise: Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(false);
      },
    );
  });
}

function runProbe(
  probe: () => Promise<boolean>,
  signal: AbortSignal | undefined,
  isExited: () => boolean,
  setWake: (fn: (() => void) | undefined) => void,
): Promise<boolean> {
  if (isExited() || signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onStop);
      setWake(undefined);
      resolve(value);
    };
    const onStop = () => finish(false);
    setWake(onStop);
    signal?.addEventListener("abort", onStop, { once: true });
    if (isExited() || signal?.aborted) {
      finish(false);
      return;
    }
    probe().then(
      (ready) => finish(Boolean(ready) && !isExited() && !signal?.aborted),
      () => finish(false),
    );
  });
}

function waitForPoll(
  ms: number,
  signal: AbortSignal | undefined,
  isStopped: () => boolean,
  setWake: (fn: (() => void) | undefined) => void,
): Promise<void> {
  if (ms <= 0 || isStopped()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      setWake(undefined);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    setWake(finish);
    signal?.addEventListener("abort", finish, { once: true });
    if (isStopped()) finish();
  });
}

async function startWda(
  udid: string,
  physical: boolean,
  ports: { wdaLocalPort: number; derivedDataPath: string },
  options?: WdaStartOptions,
): Promise<boolean> {
  const signal = options?.signal;
  if (signal?.aborted) return false;

  const xctestrunPath = await findCachedXctestrun(ports.derivedDataPath, physical);
  if (!xctestrunPath || signal?.aborted) return false;

  const devDir =
    options?.developerDir !== undefined
      ? options.developerDir
      : await appleDeveloperDirectory().catch(() => undefined);
  if (signal?.aborted) return false;

  const bin = options?.xcodebuildBin ?? "xcodebuild";
  const args = ["test-without-building", "-xctestrun", xctestrunPath, "-destination", `id=${udid}`];
  const env = devDir ? { ...process.env, DEVELOPER_DIR: devDir } : process.env;
  const spawnFn: WdaSpawnFn = options?.spawn ?? spawn;

  let child: WdaSpawnedProcess;
  try {
    child = spawnFn(bin, args, {
      detached: true,
      stdio: "ignore",
      env,
    });
  } catch {
    return false;
  }

  let exited = child.exitCode !== undefined && child.exitCode !== null;
  let wake: (() => void) | undefined;
  const setWake = (fn: (() => void) | undefined) => {
    wake = fn;
  };
  const onExit = () => {
    exited = true;
    wake?.();
  };

  child.once("exit", onExit);
  child.once("error", onExit);
  child.unref();

  const timeoutMs = options?.timeoutMs ?? 25_000;
  const pollIntervalMs = options?.pollIntervalMs ?? 250;
  const probe = options?.probe ?? (() => probeDirectWda(udid, physical, ports.wdaLocalPort, 600));
  const deadline = Date.now() + timeoutMs;

  try {
    while (!exited && !signal?.aborted) {
      if (await runProbe(probe, signal, () => exited, setWake)) {
        return true;
      }
      if (exited || signal?.aborted) return false;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await waitForPoll(
        Math.min(pollIntervalMs, remaining),
        signal,
        () => exited || Boolean(signal?.aborted),
        setWake,
      );
    }
    return false;
  } finally {
    child.off?.("exit", onExit);
    child.off?.("error", onExit);
  }
}

export async function ensureWdaRunning(
  udid: string,
  physical: boolean,
  ports: { wdaLocalPort: number; derivedDataPath: string },
  options?: WdaStartOptions,
): Promise<boolean> {
  if (process.env.AGENT_PHONE_IOS_AUTOSTART === "0") return false;
  if (options?.signal?.aborted) return false;

  const key = `${physical ? "usb" : "sim"}:${udid}`;
  const existing = inflightStarts.get(key);
  if (existing) {
    return awaitWithSignal(existing, options?.signal);
  }

  const run = startWda(udid, physical, ports, options).finally(() => {
    if (inflightStarts.get(key) === run) {
      inflightStarts.delete(key);
    }
  });
  inflightStarts.set(key, run);
  return run;
}
