import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedisClient } from "bun";
import * as mirror from "../src/mirror";
import type { WatchHandle } from "../src/types";
import { startWatchServer } from "../src/watch";
import { type FakeAdb, startFakeAdb } from "./fake-adb";

const SERIAL = "0a1b2c3d4e5f6a7b";
const PACKET_FLAG_CONFIG = 1n << 63n;
const savedEnv = {
  redisUrl: process.env.AGENT_PHONE_REDIS_URL,
  owner: process.env.AGENT_PHONE_OWNER,
  adbHost: process.env.AGENT_PHONE_ADB_HOST,
  adbPort: process.env.AGENT_PHONE_ADB_PORT,
  jar: process.env.AGENT_PHONE_SCRCPY_JAR,
};

let dir: string;
let redisSocket: string;
let redisProc: Bun.Subprocess | undefined;
let redis: RedisClient;
let fake: FakeAdb;
let watch: WatchHandle | undefined;

function codecHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(12);
  buf.writeUInt32BE(0x68323634, 0);
  buf.writeUInt32BE(width, 4);
  buf.writeUInt32BE(height, 8);
  return buf;
}

function videoPacket(ptsAndFlags: bigint, payload: Buffer): Buffer {
  const head = Buffer.alloc(12);
  head.writeBigUInt64BE(ptsAndFlags, 0);
  head.writeUInt32BE(payload.length, 8);
  return Buffer.concat([head, payload]);
}

function scrcpyPair(onVideo: (socket: Socket) => void, onControl: (socket: Socket) => void) {
  let count = 0;
  return (_service: string, socket: Socket) => {
    if (count++ === 0) onVideo(socket);
    else onControl(socket);
  };
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for condition.");
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "agent-phone-watch-"));
  const jarPath = join(dir, "scrcpy-server.jar");
  await Bun.write(jarPath, Buffer.from("fake-scrcpy-jar"));
  redisSocket = join(dir, "r.sock");
  redisProc = Bun.spawn(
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
      dir,
    ],
    { stdout: "ignore", stderr: "inherit" },
  );
  for (let attempt = 0; attempt < 100 && redisProc.exitCode === null; attempt++) {
    const probe = new RedisClient(`redis+unix://${redisSocket}`, { autoReconnect: false });
    try {
      if ((await probe.ping()) === "PONG") break;
    } catch {
    } finally {
      probe.close();
    }
    await Bun.sleep(20);
  }
  fake = await startFakeAdb();
  process.env.AGENT_PHONE_REDIS_URL = `unix://${redisSocket}`;
  process.env.AGENT_PHONE_OWNER = "watcher";
  process.env.AGENT_PHONE_ADB_HOST = "127.0.0.1";
  process.env.AGENT_PHONE_ADB_PORT = String(fake.port);
  process.env.AGENT_PHONE_SCRCPY_JAR = jarPath;
  redis = new RedisClient(`redis+unix://${redisSocket}`);
});

afterAll(async () => {
  watch?.stop();
  mirror.stopAll();
  redis.close();
  await fake.close();
  if (redisProc) {
    redisProc.kill();
    await redisProc.exited;
  }
  await rm(dir, { recursive: true, force: true });
  for (const [key, val] of [
    ["AGENT_PHONE_REDIS_URL", savedEnv.redisUrl],
    ["AGENT_PHONE_OWNER", savedEnv.owner],
    ["AGENT_PHONE_ADB_HOST", savedEnv.adbHost],
    ["AGENT_PHONE_ADB_PORT", savedEnv.adbPort],
    ["AGENT_PHONE_SCRCPY_JAR", savedEnv.jar],
  ] as const) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
});

beforeEach(async () => {
  await redis.send("FLUSHDB", []);
  fake.rows = [`${SERIAL} device product:j7 model:SM_J730F`];
  fake.shells = {
    [SERIAL]: (cmd) => {
      if (cmd === "wm size") return "Physical size: 1080x1920\n";
      if (cmd.includes("dumpsys battery")) {
        return "1\n9\ndevice_name: Galaxy J7\n  level: 85\n  temperature: 300\n";
      }
      return "";
    },
  };
  fake.streams = {};
  fake.sockets = {};
  fake.files = {};
  fake.log = [];
});

afterEach(() => {
  watch?.stop();
  watch = undefined;
  mirror.stopAll();
});

test("watch server serves static assets, phone inventory, lease API, video stream, and lease-gated control", async () => {
  const controlBytes: Buffer[] = [];
  const configPayload = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x64]);
  fake.sockets[SERIAL] = scrcpyPair(
    (socket) => {
      socket.write(codecHeader(608, 1080));
      socket.write(videoPacket(PACKET_FLAG_CONFIG, configPayload));
    },
    (socket) => {
      socket.on("data", (chunk: Buffer) => controlBytes.push(chunk));
    },
  );

  watch = startWatchServer({ host: "127.0.0.1", port: 0 });
  const base = `http://127.0.0.1:${watch.port}`;

  for (const path of [
    "/",
    "/app.js",
    "/decoder.js",
    "/input.js",
    "/style.css",
    "/tokens.css",
    "/sfumato-mark.svg",
  ]) {
    const res = await fetch(`${base}${path}`);
    expect(res.status).toBe(200);
  }
  expect((await fetch(`${base}/nope.js`)).status).toBe(404);

  const phonesRes = await (await fetch(`${base}/api/phones`)).json();
  expect(phonesRes.ok).toBe(true);
  expect(phonesRes.phones[0]).toMatchObject({ serial: SERIAL, name: "Galaxy J7", battery: 85 });

  // Open WS, watch video, verify unleased touch is rejected with zero bytes written.
  const ws = new WebSocket(`ws://127.0.0.1:${watch.port}/ws`);
  ws.binaryType = "arraybuffer";
  const jsons: Record<string, unknown>[] = [];
  const binaries: ArrayBuffer[] = [];
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("ws failed")));
  });
  ws.addEventListener("message", (ev) => {
    if (ev.data instanceof ArrayBuffer) binaries.push(ev.data);
    else jsons.push(JSON.parse(String(ev.data)));
  });

  ws.send(JSON.stringify({ type: "watch", serial: SERIAL }));
  await waitFor(() => jsons.some((m) => m.type === "video.meta") && binaries.length >= 1);

  // Verify the binary frame matches web/decoder.js wire format: [1B len][serial][12B scrcpy header][payload].
  const pkt = new Uint8Array(binaries[0]!);
  const pktView = new DataView(binaries[0]!);
  const serialLen = pkt[0]!;
  expect(new TextDecoder().decode(pkt.subarray(1, 1 + serialLen))).toBe(SERIAL);
  expect((pktView.getBigUint64(1 + serialLen, false) & PACKET_FLAG_CONFIG) !== 0n).toBe(true);
  const payloadSize = pktView.getUint32(1 + serialLen + 8, false);
  expect(Buffer.from(pkt.subarray(1 + serialLen + 12, 1 + serialLen + 12 + payloadSize))).toEqual(
    configPayload,
  );

  ws.send(
    JSON.stringify({
      type: "touch",
      serial: SERIAL,
      action: "down",
      x: 100,
      y: 200,
      width: 608,
      height: 1080,
    }),
  );
  await waitFor(() => jsons.some((m) => m.type === "control.error" && m.error === "not_leased"));
  expect(Buffer.concat(controlBytes).length).toBe(0);

  // Lease the phone via HTTP, send touch down, then release lease -> immediate touch cancel!
  const leaseRes = await fetch(`${base}/api/phones/${SERIAL}/lease`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ task: "human takeover" }),
  });
  expect(leaseRes.status).toBe(201);

  ws.send(
    JSON.stringify({
      type: "touch",
      serial: SERIAL,
      action: "down",
      x: 100,
      y: 200,
      width: 608,
      height: 1080,
    }),
  );
  await waitFor(() => Buffer.concat(controlBytes).length === 32);

  const releaseRes = await fetch(`${base}/api/phones/${SERIAL}/lease`, { method: "DELETE" });
  expect(releaseRes.status).toBe(204);

  const expected = Buffer.concat([
    mirror.encodeControl({
      kind: "touch",
      action: "down",
      x: 100,
      y: 200,
      width: 608,
      height: 1080,
    }),
    mirror.encodeControl({
      kind: "touch",
      action: "cancel",
      x: 100,
      y: 200,
      width: 608,
      height: 1080,
    }),
  ]);
  await waitFor(() => Buffer.concat(controlBytes).length === 64);
  expect(Buffer.concat(controlBytes)).toEqual(expected);

  const history = await (await fetch(`${base}/api/phones/${SERIAL}/history`)).json();
  expect(history.ok).toBe(true);
  expect(history.events.length).toBeGreaterThanOrEqual(2);

  ws.close();
  await waitFor(() => mirror.activeCount() === 0);
});
