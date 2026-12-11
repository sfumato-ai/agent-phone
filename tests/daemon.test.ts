import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedisClient } from "bun";
import {
  type DaemonServerHandle,
  daemonStatus,
  daemonStop,
  executeWithDaemon,
  sendDaemonRequest,
  startDaemonServer,
} from "../src/daemon";
import type { IPhoneOptions } from "../src/ios";
import type { Phone } from "../src/types";

const envKeys = [
  "AGENT_PHONE_REDIS_URL",
  "AGENT_PHONE_LOCAL_STATE",
  "AGENT_PHONE_OWNER",
  "AGENT_PHONE_DAEMON",
  "AGENT_PHONE_DAEMON_SOCKET",
  "AGENT_PHONE_IOS_TAP_MS",
] as const;
const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

let folder: string;
let redisSocket: string;
let redisServer: Bun.Subprocess | undefined;
let redis: RedisClient;
let handle: DaemonServerHandle | undefined;

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "ap-daemon-"));
  redisSocket = join(folder, "r.sock");
  redisServer = Bun.spawn(
    [
      "redis-server",
      "--port",
      "0",
      "--unixsocket",
      redisSocket,
      "--save",
      "",
      "--appendonly",
      "no",
      "--dir",
      folder,
    ],
    { stdout: "ignore", stderr: "inherit" },
  );
  for (let i = 0; i < 100 && redisServer.exitCode === null; i++) {
    const probe = new RedisClient(`redis+unix://${redisSocket}`, { autoReconnect: false });
    try {
      if ((await probe.ping()) === "PONG") return;
    } catch {
    } finally {
      probe.close();
    }
    await Bun.sleep(20);
  }
  throw new Error("Redis failed to start");
});

beforeEach(async () => {
  process.env.AGENT_PHONE_REDIS_URL = `unix://${redisSocket}`;
  process.env.AGENT_PHONE_LOCAL_STATE = folder;
  process.env.AGENT_PHONE_OWNER = "alice";
  process.env.AGENT_PHONE_DAEMON = "1";
  redis = new RedisClient(`redis+unix://${redisSocket}`);
  await redis.send("FLUSHDB", []);
  handle = undefined;
});

afterEach(async () => {
  if (handle) {
    await handle.stop();
    handle = undefined;
  }
  redis.close();
  for (const key of envKeys) {
    const old = savedEnv[key];
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
  }
});

afterAll(async () => {
  if (redisServer) {
    redisServer.kill();
    await redisServer.exited;
  }
  if (folder) await rm(folder, { recursive: true, force: true });
});

test("daemon pools Phone instances across commands, evicts on release and transport error, and isolates owners", async () => {
  const sock = join(folder, "d1.sock");
  process.env.AGENT_PHONE_DAEMON_SOCKET = sock;

  let created = 0;
  let closed = 0;
  let nextError: Error | undefined;
  const seenIosOpts: Array<IPhoneOptions | undefined> = [];

  handle = await startDaemonServer({
    socketPath: sock,
    idleMs: 30_000,
    devices: {
      listDevices: async () => [{ serial: "ios:dev1", state: "device", model: "iPhone" }],
      createPhone: (_serial, iosOptions): Phone => {
        created++;
        seenIosOpts.push(iosOptions);
        return {
          drive: async (command, words, _selector, beforeInput) => {
            await beforeInput();
            if (nextError) {
              const err = nextError;
              nextError = undefined;
              throw err;
            }
            return { command, words };
          },
          close: async () => {
            closed++;
          },
        };
      },
    },
  });

  process.env.AGENT_PHONE_IOS_TAP_MS = "95";
  const leaseReply = await sendDaemonRequest(sock, {
    kind: "exec",
    args: ["lease", "ios:dev1", "--task=warm-test"],
    store: { ownerLabel: "alice", redisUrl: `unix://${redisSocket}`, localLeaseDir: folder },
  });
  expect(leaseReply.ok).toBe(true);

  const first = await executeWithDaemon(["tap", "ios:dev1", "--why=t1", "--", "10", "20"]);
  const second = await executeWithDaemon(["tap", "ios:dev1", "--why=t2", "--", "30", "40"]);
  expect(first).toEqual({ action: "tap", answer: { command: "tap", words: ["10", "20"] } });
  expect(second).toEqual({ action: "tap", answer: { command: "tap", words: ["30", "40"] } });
  expect(created).toBe(1);
  expect(closed).toBe(0);
  expect(seenIosOpts[0]?.tapMs).toBe(95);

  const st = (await daemonStatus(sock)) as { running: boolean; pooled: string[] };
  expect(st.running).toBe(true);
  expect(st.pooled).toEqual(["ios:dev1"]);

  nextError = new Error("not_found");
  await expect(executeWithDaemon(["tap", "ios:dev1", "--why=t3", "--", "1", "2"])).rejects.toThrow(
    "not_found",
  );
  expect(closed).toBe(0);
  expect(handle.pooledCount()).toBe(1);

  nextError = new Error("socket_reset");
  await expect(executeWithDaemon(["tap", "ios:dev1", "--why=t4", "--", "1", "2"])).rejects.toThrow(
    "socket_reset",
  );
  expect(closed).toBe(1);
  expect(handle.pooledCount()).toBe(0);

  await executeWithDaemon(["tap", "ios:dev1", "--why=t5", "--", "50", "60"]);
  expect(created).toBe(2);
  expect(handle.pooledCount()).toBe(1);

  process.env.AGENT_PHONE_OWNER = "bob";
  await expect(
    executeWithDaemon(["tap", "ios:dev1", "--why=hijack", "--", "1", "2"]),
  ).rejects.toThrow("leased_by_another_owner");

  process.env.AGENT_PHONE_OWNER = "alice";
  await executeWithDaemon(["release", "ios:dev1"]);
  expect(closed).toBe(2);
  expect(handle.pooledCount()).toBe(0);

  const stopped = (await daemonStop(sock)) as { stopped: boolean };
  expect(stopped.stopped).toBe(true);
  await Bun.sleep(40);
  expect(await daemonStatus(sock)).toMatchObject({ running: false });
  handle = undefined;
});

test("daemon shuts down cleanly and removes socket after idle timeout", async () => {
  const sock = join(folder, "d-idle.sock");
  let closed = 0;
  let shutdownCalled = false;

  handle = await startDaemonServer({
    socketPath: sock,
    idleMs: 120,
    onShutdown: () => {
      shutdownCalled = true;
    },
    devices: {
      listDevices: async () => [{ serial: "ios:idle1", state: "device", model: "iPhone" }],
      createPhone: (): Phone => ({
        drive: async (_c, _w, _s, beforeInput) => {
          await beforeInput();
          return null;
        },
        close: async () => {
          closed++;
        },
      }),
    },
  });

  process.env.AGENT_PHONE_DAEMON_SOCKET = sock;
  const leaseReply = await sendDaemonRequest(sock, {
    kind: "exec",
    args: ["lease", "ios:idle1", "--task=idle"],
    store: { ownerLabel: "alice", redisUrl: `unix://${redisSocket}`, localLeaseDir: folder },
  });
  expect(leaseReply.ok).toBe(true);
  await executeWithDaemon(["tap", "ios:idle1", "--why=once", "--", "1", "1"]);
  expect(handle.pooledCount()).toBe(1);

  await Bun.sleep(260);
  expect(shutdownCalled).toBe(true);
  expect(closed).toBe(1);
  expect(await Bun.file(sock).exists()).toBe(false);
  handle = undefined;
});
