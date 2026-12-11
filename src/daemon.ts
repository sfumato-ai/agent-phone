import { chmod, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createPhone, listAllDevices } from "./devices";
import * as env from "./env";
import type { IPhoneOptions } from "./ios";
import { type Devices, execute } from "./manager";
import type { StoreOptions } from "./store";
import type { Phone } from "./types";

export type DaemonRequest =
  | {
      kind: "exec";
      args: string[];
      input?: string;
      store?: StoreOptions;
      ios?: IPhoneOptions;
    }
  | { kind: "status" }
  | { kind: "stop" };

export type DaemonResponse =
  | { ok: true; value: unknown }
  | { ok: false; error: string; fields?: Record<string, unknown> };

export type DaemonServerHandle = {
  socketPath: string;
  stop: () => Promise<void>;
  pooledCount: () => number;
};

const ERROR_FIELDS = ["matches", "runId", "failedStep", "completed"] as const;
const DOMAIN_ERROR_PATTERN =
  /^(ambiguous|not_found|not_reached|target_moved|invalid_|unsupported_|not_editable|local_file_not_found|device_locked|paste_requires_coredevice|not_leased|leased_by_another_owner|device_busy|operation_lock_lost)/;

const CUSTOM_TRANSPORT_ENV_KEYS = [
  "AGENT_PHONE_USBMUX_SOCKET",
  "AGENT_PHONE_WDA_SOCKET",
  "AGENT_PHONE_APPIUM_URL",
  "AGENT_PHONE_ADB_HOST",
  "AGENT_PHONE_ADB_PORT",
  "AGENT_PHONE_IOS_DIRECT",
  "AGENT_PHONE_IOS_MJPEG",
  "AGENT_PHONE_IOS_AUTOSTART",
  "AGENT_PHONE_IOS_TUNNELD_URL",
  "XDG_CACHE_HOME",
] as const;

const DIRECT_ONLY_COMMANDS = new Set([
  "phones",
  "history",
  "lease",
  "routine-list",
  "routine-show",
  "routine-save",
]);

function extractErrorFields(error: unknown): Record<string, unknown> | undefined {
  if (!(error instanceof Error)) return undefined;
  const entries = ERROR_FIELDS.filter((key) => Object.hasOwn(error, key)).map((key) => [
    key,
    Reflect.get(error, key),
  ]);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function isDomainError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return DOMAIN_ERROR_PATTERN.test(message);
}

function poolKey(serial: string, ios?: IPhoneOptions): string {
  const hid = ios?.hidEnabled ?? env.iosHidEnabled();
  const tapMs = ios?.tapMs ?? env.iosTapMs();
  return `${serial}|hid=${hid ? 1 : 0}|tapMs=${tapMs}`;
}

async function probeSocket(socketPath: string, timeoutMs = 150): Promise<boolean> {
  try {
    const response = await fetch("http://localhost/rpc", {
      unix: socketPath,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "status" }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function startDaemonServer(
  options: {
    socketPath?: string;
    idleMs?: number;
    devices?: {
      listDevices: Devices["listDevices"];
      createPhone: (serial: string, iosOptions?: IPhoneOptions) => Phone;
    };
    onShutdown?: () => void;
  } = {},
): Promise<DaemonServerHandle> {
  const socketPath = options.socketPath ?? env.daemonSocket();
  const idleMs = options.idleMs ?? env.daemonIdleMs();
  const factory = options.devices ?? { listDevices: listAllDevices, createPhone };

  if (await probeSocket(socketPath)) {
    throw new Error("daemon_already_running");
  }
  await rm(socketPath, { force: true }).catch(() => {});

  const pool = new Map<string, { serial: string; phone: Phone }>();
  let activeRequests = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let stopping: Promise<void> | undefined;

  const evictKey = async (key: string) => {
    const entry = pool.get(key);
    if (!entry) return;
    pool.delete(key);
    await entry.phone.close().catch(() => {});
  };

  const evictSerial = async (serial: string) => {
    const keys = [...pool.entries()]
      .filter(([, entry]) => entry.serial === serial)
      .map(([key]) => key);
    await Promise.allSettled(keys.map((key) => evictKey(key)));
  };

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (stopping || activeRequests > 0) return;
    idleTimer = setTimeout(() => {
      void stop();
    }, idleMs);
  };

  const handleRequest = async (req: DaemonRequest): Promise<DaemonResponse> => {
    if (req.kind === "status") {
      return {
        ok: true,
        value: {
          running: true,
          pid: process.pid,
          socket: socketPath,
          pooled: [...pool.values()].map((entry) => entry.serial),
        },
      };
    }
    if (req.kind === "stop") {
      setTimeout(() => {
        void stop();
      }, 10);
      return { ok: true, value: { stopped: true, pid: process.pid } };
    }
    const pooledDevices: Devices = {
      listDevices: factory.listDevices,
      phone: (serial: string): Phone => {
        const key = poolKey(serial, req.ios);
        let entry = pool.get(key);
        if (!entry) {
          entry = { serial, phone: factory.createPhone(serial, req.ios) };
          pool.set(key, entry);
        }
        const underlying = entry.phone;
        return {
          drive: async (command, words, selector, beforeInput, flags) => {
            try {
              return await underlying.drive(command, words, selector, beforeInput, flags);
            } catch (error) {
              if (!isDomainError(error)) {
                await evictKey(key);
              }
              throw error;
            }
          },
          close: async () => {},
        };
      },
    };
    try {
      const value = await execute(req.args, req.input, pooledDevices, req.store);
      if (req.args[0] === "release" && req.args[1]) {
        await evictSerial(req.args[1]);
      }
      return { ok: true, value };
    } catch (error) {
      const fields = extractErrorFields(error);
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        ...(fields ? { fields } : {}),
      };
    }
  };

  const server = Bun.serve({
    unix: socketPath,
    async fetch(request) {
      activeRequests++;
      if (idleTimer) clearTimeout(idleTimer);
      try {
        const payload = (await request.json()) as DaemonRequest;
        const response = await handleRequest(payload);
        return Response.json(response);
      } catch (error) {
        return Response.json({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        activeRequests = Math.max(0, activeRequests - 1);
        resetIdleTimer();
      }
    },
  });

  const stop = (): Promise<void> => {
    if (stopping) return stopping;
    stopping = (async () => {
      if (idleTimer) clearTimeout(idleTimer);
      await server.stop(true);
      const entries = [...pool.values()];
      pool.clear();
      await Promise.allSettled(entries.map((entry) => entry.phone.close()));
      await rm(socketPath, { force: true }).catch(() => {});
      options.onShutdown?.();
    })();
    return stopping;
  };

  await chmod(socketPath, 0o600).catch(() => {});
  resetIdleTimer();

  return {
    socketPath,
    stop,
    pooledCount: () => pool.size,
  };
}

export async function sendDaemonRequest(
  socketPath: string,
  request: DaemonRequest,
  timeoutMs = 120_000,
): Promise<DaemonResponse> {
  const response = await fetch("http://localhost/rpc", {
    unix: socketPath,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return (await response.json()) as DaemonResponse;
}

function shouldUseDaemon(args: string[]): boolean {
  if (!env.daemonEnabled()) return false;
  if (DIRECT_ONLY_COMMANDS.has(args[0] ?? "")) return false;
  if (process.env.AGENT_PHONE_DAEMON === "1") return true;
  return !CUSTOM_TRANSPORT_ENV_KEYS.some((key) => Boolean(process.env[key]?.trim()));
}

async function ensureDaemonRunning(socketPath: string): Promise<boolean> {
  if (await probeSocket(socketPath, 100)) return true;
  const daemonEntry = fileURLToPath(import.meta.url);
  try {
    const child = Bun.spawn([process.execPath, daemonEntry], {
      env: { ...process.env, AGENT_PHONE_DAEMON_SOCKET: socketPath },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      detached: true,
    });
    child.unref();
  } catch {
    return false;
  }
  const deadline = performance.now() + 1500;
  while (performance.now() < deadline) {
    if (await probeSocket(socketPath, 100)) return true;
    await Bun.sleep(20);
  }
  return false;
}

export async function daemonStatus(socketPath = env.daemonSocket()): Promise<unknown> {
  try {
    const reply = await sendDaemonRequest(socketPath, { kind: "status" }, 1000);
    if (reply.ok) return reply.value;
  } catch {}
  return { running: false, socket: socketPath, pooled: [] };
}

export async function daemonStop(socketPath = env.daemonSocket()): Promise<unknown> {
  try {
    const reply = await sendDaemonRequest(socketPath, { kind: "stop" }, 2000);
    if (reply.ok) return reply.value;
  } catch {}
  return { stopped: false, socket: socketPath };
}

export async function executeWithDaemon(args: string[], input?: string): Promise<unknown> {
  if (!shouldUseDaemon(args)) {
    return execute(args, input);
  }
  const socketPath = env.daemonSocket();
  const isRelease = args[0] === "release";
  const ready = isRelease
    ? await probeSocket(socketPath, 100)
    : await ensureDaemonRunning(socketPath);
  if (!ready) {
    return execute(args, input);
  }
  const request: DaemonRequest = {
    kind: "exec",
    args,
    ...(input !== undefined ? { input } : {}),
    store: {
      ownerLabel: env.ownerLabel(),
      redisUrl: env.redisUrl(),
      localLeaseDir: env.localLeaseDir(),
    },
    ios: {
      hidEnabled: env.iosHidEnabled(),
      tapMs: env.iosTapMs(),
    },
  };
  let reply: DaemonResponse;
  try {
    reply = await sendDaemonRequest(socketPath, request);
  } catch {
    return execute(args, input);
  }
  if (!reply.ok) {
    throw Object.assign(new Error(reply.error), reply.fields ?? {});
  }
  return reply.value;
}

if (import.meta.main) {
  try {
    const handle = await startDaemonServer({
      onShutdown: () => {
        process.exit(0);
      },
    });
    const shutdown = () => {
      void handle.stop();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch (error) {
    if (error instanceof Error && error.message === "daemon_already_running") {
      process.exit(0);
    }
    process.exit(1);
  }
}
