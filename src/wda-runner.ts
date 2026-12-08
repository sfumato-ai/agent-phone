import { spawn } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import * as appleDevices from "./apple-devices";
import * as env from "./env";
import type { IosPorts, WdaSpawnedProcess, WdaSpawnFn, WdaStartOptions } from "./types";
import * as usbmux from "./usbmux";
import { WdaClient } from "./usbmux";

const inflightStarts = new Map<string, Promise<boolean>>();

export async function findXctestrun(
  derivedDataPath: string,
  physical: boolean,
): Promise<string | undefined> {
  const productsDirectory = join(derivedDataPath, "Build", "Products");
  let entries: string[];
  try {
    entries = await readdir(productsDirectory);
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
    const fullPath = join(productsDirectory, entry);
    try {
      const info = await stat(fullPath);
      if (!info.isFile()) continue;
      if (info.mtimeMs > bestMtimeMs) {
        bestMtimeMs = info.mtimeMs;
        bestPath = fullPath;
      }
    } catch {}
  }

  return bestPath;
}

export async function probe(
  udid: string,
  physical: boolean,
  wdaLocalPort: number,
  timeoutMs = 800,
): Promise<boolean> {
  let client: WdaClient | undefined;
  try {
    const socket = physical
      ? await usbmux.connectPort(udid, 8100, env.usbmuxSocket(), timeoutMs)
      : await usbmux.connectTcp("127.0.0.1", wdaLocalPort, timeoutMs);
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
  checkReady: () => Promise<boolean>,
  signal: AbortSignal | undefined,
  isExited: () => boolean,
  setWake: (callback: (() => void) | undefined) => void,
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
    checkReady().then(
      (ready) => finish(Boolean(ready) && !isExited() && !signal?.aborted),
      () => finish(false),
    );
  });
}

function waitForPoll(
  delayMs: number,
  signal: AbortSignal | undefined,
  isStopped: () => boolean,
  setWake: (callback: (() => void) | undefined) => void,
): Promise<void> {
  if (delayMs <= 0 || isStopped()) return Promise.resolve();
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
    const timer = setTimeout(finish, delayMs);
    setWake(finish);
    signal?.addEventListener("abort", finish, { once: true });
    if (isStopped()) finish();
  });
}

async function startWda(
  udid: string,
  physical: boolean,
  ports: Pick<IosPorts, "wdaLocalPort" | "derivedDataPath">,
  options?: WdaStartOptions,
): Promise<boolean> {
  const signal = options?.signal;
  if (signal?.aborted) return false;

  const xctestrunPath = await findXctestrun(ports.derivedDataPath, physical);
  if (!xctestrunPath || signal?.aborted) return false;

  const developerDirectory =
    options?.developerDir !== undefined
      ? options.developerDir
      : await appleDevices.developerDirectory().catch(() => undefined);
  if (signal?.aborted) return false;

  const binary = options?.xcodebuildBin ?? "xcodebuild";
  const args = ["test-without-building", "-xctestrun", xctestrunPath, "-destination", `id=${udid}`];
  const processEnv = env.withDeveloperDir(developerDirectory);
  const spawnProcess: WdaSpawnFn = options?.spawn ?? spawn;

  let child: WdaSpawnedProcess;
  try {
    child = spawnProcess(binary, args, {
      detached: true,
      stdio: "ignore",
      env: processEnv,
    });
  } catch {
    return false;
  }

  let exited = child.exitCode !== undefined && child.exitCode !== null;
  let wake: (() => void) | undefined;
  const setWake = (callback: (() => void) | undefined) => {
    wake = callback;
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
  const checkReady = options?.probe ?? (() => probe(udid, physical, ports.wdaLocalPort, 600));
  const deadline = Date.now() + timeoutMs;

  try {
    while (!exited && !signal?.aborted) {
      if (await runProbe(checkReady, signal, () => exited, setWake)) {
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

export async function ensureRunning(
  udid: string,
  physical: boolean,
  ports: Pick<IosPorts, "wdaLocalPort" | "derivedDataPath">,
  options?: WdaStartOptions,
): Promise<boolean> {
  if (!env.iosAutostartEnabled()) return false;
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
