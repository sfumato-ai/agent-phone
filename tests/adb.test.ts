import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import * as adb from "../src/adb";
import { AdbError } from "../src/adb";
import * as env from "../src/env";
import { UiAutomator } from "../src/uiautomator";
import { type FakeAdb, startFakeAdb } from "./fake-adb";

const SERIAL = "0a1b2c3d4e5f6a7b";
const savedHost = process.env.AGENT_PHONE_ADB_HOST;
const savedPort = process.env.AGENT_PHONE_ADB_PORT;
let fake: FakeAdb;

beforeAll(async () => {
  fake = await startFakeAdb();
  process.env.AGENT_PHONE_ADB_HOST = "127.0.0.1";
  process.env.AGENT_PHONE_ADB_PORT = String(fake.port);
});

afterAll(async () => {
  await fake.close();
  if (savedHost === undefined) delete process.env.AGENT_PHONE_ADB_HOST;
  else process.env.AGENT_PHONE_ADB_HOST = savedHost;
  if (savedPort === undefined) delete process.env.AGENT_PHONE_ADB_PORT;
  else process.env.AGENT_PHONE_ADB_PORT = savedPort;
});

beforeEach(() => {
  fake.rows = [];
  fake.shells = {};
  fake.streams = {};
  fake.sockets = {};
  fake.files = {};
  fake.log = [];
});

test("devices() parses ready, unauthorized, offline, and no permissions rows", async () => {
  fake.rows = [
    `${SERIAL}          device usb:1-1 product:j7 model:SM_J730F device:j7`,
    "R58M1234567       unauthorized usb:1-2",
    "emulator-5554     offline",
    "bad0001           no permissions (user in plugdev group)",
  ];
  expect(await adb.devices()).toEqual([
    { serial: SERIAL, state: "device", model: "SM_J730F" },
    { serial: "R58M1234567", state: "unauthorized", model: "" },
    { serial: "emulator-5554", state: "offline", model: "" },
    { serial: "bad0001", state: "no permissions", model: "" },
  ]);
});

test("shell() returns stdout, stderr, exit code, and preserves Unicode", async () => {
  fake.shells[SERIAL] = (cmd) => ({ stdout: `ok:${cmd}`, stderr: "warn", exit: 7 });
  expect(await adb.shell(SERIAL, "echo Café 🌅")).toEqual({
    output: "ok:echo Café 🌅warn",
    exit: 7,
  });
});

test("send() distinguishes refused service (sent=false) from accepted timeout (sent=true)", async () => {
  fake.shells[SERIAL] = "";
  const refused = await adb
    .send(SERIAL, 9008, Buffer.from("GET /ping HTTP/1.0\r\n\r\n"))
    .catch((err: unknown) => err);
  expect(refused).toBeInstanceOf(AdbError);
  expect((refused as AdbError).sent).toBe(false);

  fake.streams[SERIAL] = async () => {
    await Bun.sleep(150);
    return "HTTP/1.0 200 OK\r\n\r\npong";
  };
  const late = await adb
    .send(SERIAL, 9008, Buffer.from("GET /ping HTTP/1.0\r\n\r\n"), 40)
    .catch((err: unknown) => err);
  expect(late).toBeInstanceOf(AdbError);
  expect((late as AdbError).sent).toBe(true);
  expect((late as AdbError).late).toBe(true);
});

test("push() and pull() round-trip a 256 KiB payload and reject invalid paths", async () => {
  fake.shells[SERIAL] = "";
  const payload = Buffer.alloc(256 * 1024, 0x5a);
  await adb.push(SERIAL, payload, "/sdcard/Download/demo.bin");
  expect(fake.files[SERIAL]?.["/sdcard/Download/demo.bin"]?.mode).toBe(0o100644);
  expect(await adb.pull(SERIAL, "/sdcard/Download/demo.bin")).toEqual(payload);

  const missing = await adb.pull(SERIAL, "/sdcard/missing.bin").catch((err: unknown) => err);
  expect(missing).toBeInstanceOf(AdbError);
  expect((missing as AdbError).said).toContain("No such file");

  expect(() => adb.validateRemotePath("relative/path")).toThrow("invalid_remote_path");
  expect(() => adb.validateRemotePath("/sdcard/\nnewline")).toThrow("invalid_remote_path");
});

test("openStream() streams bytes past handshake deadline and closes cleanly", async () => {
  fake.shells[SERIAL] = "";
  fake.sockets[SERIAL] = async (_service, socket) => {
    socket.write(Buffer.from("hello"));
    await Bun.sleep(60);
    socket.write(Buffer.from("world"));
    socket.end();
  };
  const stream = await adb.openStream(SERIAL, "localabstract:scrcpy_1234", 40);
  expect((await stream.read(5)).toString()).toBe("hello");
  expect((await stream.read(5)).toString()).toBe("world");
  stream.close();
});

test("env helpers fail loud on invalid numeric configuration", () => {
  const prevFps = process.env.AGENT_PHONE_MIRROR_FPS;
  try {
    process.env.AGENT_PHONE_MIRROR_FPS = "999";
    expect(() => env.mirrorFps()).toThrow("Invalid AGENT_PHONE_MIRROR_FPS");
  } finally {
    if (prevFps === undefined) delete process.env.AGENT_PHONE_MIRROR_FPS;
    else process.env.AGENT_PHONE_MIRROR_FPS = prevFps;
  }
});

test("UiAutomator calls JSON-RPC directly over ADB tcp:9008 without port forwards", async () => {
  const digest = "87c8ac9505970d42aa5922baa90114808fda6f47f9e5fbd4caa0f621c2c8d30d";
  fake.shells[SERIAL] = (cmd) =>
    cmd.includes("sha256sum") ? `${digest}  /data/local/tmp/u2.jar\n` : "";
  const bodies: string[] = [];
  fake.streams[SERIAL] = (request) => {
    const text = request.toString("utf8");
    if (text.startsWith("GET /ping ")) return "HTTP/1.0 200 OK\r\n\r\npong";
    bodies.push(text.slice(text.indexOf("\r\n\r\n") + 4));
    return `HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ jsonrpc: "2.0", id: 1, result: true })}`;
  };
  const u2 = new UiAutomator(SERIAL);
  expect(await u2.call<boolean>("setText", [{}, "Café 🌅"])).toBe(true);
  await u2.close();
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toContain("\\u00e9");
  expect(bodies[0]).toContain("\\ud83c\\udf05");
  expect(fake.log.some((entry) => entry.includes("tcp:9008"))).toBe(true);
});
