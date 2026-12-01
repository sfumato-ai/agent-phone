import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activeMirrors,
  buildStartCommand,
  encodeControlMessage,
  type MirrorEvent,
  parseWmSize,
  sendMirrorInput,
  stopMirrors,
  subscribeMirror,
} from "../src/mirror";
import { type FakeAdb, startFakeAdb } from "./fake-adb";

const SERIAL = "0a1b2c3d4e5f6a7b";
const PACKET_FLAG_CONFIG = 1n << 63n;
const PACKET_FLAG_KEY_FRAME = 1n << 62n;

const savedEnv = {
  host: process.env.AGENT_PHONE_ADB_HOST,
  port: process.env.AGENT_PHONE_ADB_PORT,
  jar: process.env.AGENT_PHONE_SCRCPY_JAR,
};

let fake: FakeAdb;
let dir: string;
let jarPath: string;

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
  fake = await startFakeAdb();
  dir = await mkdtemp(join(tmpdir(), "agent-phone-mirror-"));
  jarPath = join(dir, "scrcpy-server.jar");
  await Bun.write(jarPath, Buffer.from("fake-scrcpy-jar"));
  process.env.AGENT_PHONE_ADB_HOST = "127.0.0.1";
  process.env.AGENT_PHONE_ADB_PORT = String(fake.port);
  process.env.AGENT_PHONE_SCRCPY_JAR = jarPath;
});

afterAll(async () => {
  stopMirrors();
  await fake.close();
  await rm(dir, { recursive: true, force: true });
  if (savedEnv.host === undefined) delete process.env.AGENT_PHONE_ADB_HOST;
  else process.env.AGENT_PHONE_ADB_HOST = savedEnv.host;
  if (savedEnv.port === undefined) delete process.env.AGENT_PHONE_ADB_PORT;
  else process.env.AGENT_PHONE_ADB_PORT = savedEnv.port;
  if (savedEnv.jar === undefined) delete process.env.AGENT_PHONE_SCRCPY_JAR;
  else process.env.AGENT_PHONE_SCRCPY_JAR = savedEnv.jar;
});

beforeEach(() => {
  fake.rows = [];
  fake.shells = {};
  fake.streams = {};
  fake.sockets = {};
  fake.files = {};
  fake.log = [];
});

afterEach(() => {
  stopMirrors();
});

test("buildStartCommand keeps app_process cmdline strictly under Samsung's 256-byte limit", () => {
  const full = buildStartCommand("1234abcd");
  const appProcessStart = full.indexOf("app_process");
  const redirStart = full.indexOf(" </dev/null");
  const argvBytes = Buffer.byteLength(full.slice(appProcessStart, redirStart));
  expect(argvBytes).toBeLessThan(256);
});

test("parseWmSize prefers Override size over Physical size", () => {
  expect(parseWmSize("Physical size: 1080x2340\n")).toEqual({ width: 1080, height: 2340 });
  expect(parseWmSize("Physical size: 1080x2340\nOverride size: 720x1560\n")).toEqual({
    width: 720,
    height: 1560,
  });
});

test("encodeControlMessage produces exact scrcpy v3.3.1 binary layouts", () => {
  const touch = encodeControlMessage({
    kind: "touch",
    action: "down",
    x: 120,
    y: 450,
    width: 1080,
    height: 1920,
  });
  expect(touch.byteLength).toBe(32);
  const tv = new DataView(touch.buffer);
  expect(tv.getUint8(0)).toBe(2);
  expect(tv.getUint8(1)).toBe(0);
  expect(tv.getBigInt64(2, false)).toBe(-2n);
  expect(tv.getInt32(10, false)).toBe(120);
  expect(tv.getInt32(14, false)).toBe(450);
  expect(tv.getUint16(22, false)).toBe(0xffff);

  const scroll = encodeControlMessage({
    kind: "scroll",
    x: 540,
    y: 960,
    width: 1080,
    height: 1920,
    hScroll: 0,
    vScroll: -4,
  });
  expect(scroll.byteLength).toBe(21);
  expect(new DataView(scroll.buffer).getUint8(0)).toBe(3);

  const key = encodeControlMessage({ kind: "key", action: "down", keycode: 4, meta: 0 });
  expect(key.byteLength).toBe(14);
  expect(new DataView(key.buffer).getInt32(2, false)).toBe(4);

  const paste = encodeControlMessage({ kind: "paste", text: "Café 🌅" });
  const utf8Len = Buffer.byteLength("Café 🌅");
  expect(paste.byteLength).toBe(14 + utf8Len);
  expect(new DataView(paste.buffer).getUint8(9)).toBe(1);
});

test("subscribeMirror shares one hub across viewers, replays config+keyframe, forwards control, and auto-stops", async () => {
  fake.shells[SERIAL] = (cmd) =>
    cmd === "wm size" ? "Physical size: 1080x1920\n" : "";

  const controlReceived: Buffer[] = [];
  const configPayload = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x64]);
  const keyPayload = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88]);

  fake.sockets[SERIAL] = scrcpyPair(
    (socket) => {
      socket.write(codecHeader(608, 1080));
      socket.write(videoPacket(PACKET_FLAG_CONFIG, configPayload));
      socket.write(videoPacket(PACKET_FLAG_KEY_FRAME | 1000n, keyPayload));
    },
    (socket) => {
      socket.on("data", (chunk: Buffer) => controlReceived.push(chunk));
    },
  );

  const viewer1: MirrorEvent[] = [];
  const unsub1 = subscribeMirror(SERIAL, (event) => viewer1.push(event));
  await waitFor(() => viewer1.length >= 3);

  expect(viewer1[0]).toEqual({
    kind: "meta",
    codec: "h264",
    width: 608,
    height: 1080,
    deviceWidth: 1080,
    deviceHeight: 1920,
  });

  // Second viewer joins and receives cached meta + config + keyframe immediately.
  const viewer2: MirrorEvent[] = [];
  const unsub2 = subscribeMirror(SERIAL, (event) => viewer2.push(event));
  expect(viewer2).toHaveLength(3);
  expect(activeMirrors()).toBe(1);

  expect(
    sendMirrorInput(SERIAL, {
      kind: "touch",
      action: "down",
      x: 100,
      y: 200,
      width: 608,
      height: 1080,
    }),
  ).toBe(true);
  await waitFor(() => Buffer.concat(controlReceived).length === 32);

  unsub1();
  expect(activeMirrors()).toBe(1);
  unsub2();
  expect(activeMirrors()).toBe(0);
});
