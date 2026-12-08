import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Android, diagnose, listDevices, parseFacts, resolveKey } from "../src/android";
import { UiAutomator } from "../src/uiautomator";
import { startFakeAdb } from "./fake-adb";

const screen = `<hierarchy>
  <node text="Café &amp; .." bounds="[2,4][12,16]" resource-id="demo:id/name"
        class="android.widget.EditText" focused="true" clickable="true" />
  <node text="Repeat" bounds="[20,20][40,40]" />
  <node text="Repeat" bounds="[40,20][60,40]" />
  <node text="Hidden" bounds="[0,0][0,0]" />
</hierarchy>`;
const phone = new Android("test");
const beforeInput = mock(async () => {});
function fakeRpc(reply: (method: string, params: unknown[]) => unknown) {
  return spyOn(UiAutomator.prototype, "call").mockImplementation(
    async <T>(method: string, params: unknown[] = []) => reply(method, params) as T,
  );
}

afterEach(() => {
  mock.restore();
  beforeInput.mockClear();
});

test("an exact label maps Android's emoji representation and XML entities to a unique control", async () => {
  fakeRpc(() => screen);
  const match = {
    text: "Café & ..",
    desc: "",
    id: "name",
    center: [7, 10],
    clickable: true,
    focused: true,
  };
  for (const selector of [{ text: "Café & 🌅" }, { id: "name" }, { id: "demo:id/name" }]) {
    expect(await phone.drive("find", [], selector, beforeInput)).toEqual(match);
  }
  for (const [label, message, count] of [
    ["Repeat", "ambiguous", 2],
    ["Hidden", "not_found", 0],
  ] as const) {
    await expect(phone.drive("tap", [], { text: label }, beforeInput)).rejects.toMatchObject({
      message,
      matches: count,
    });
  }
  expect(beforeInput).not.toHaveBeenCalled();
});

test("text input checks the live field bounds and sends Unicode exactly once", async () => {
  let moved = true;
  const rpc = fakeRpc((method) => {
    if (method === "dumpWindowHierarchy") return screen;
    if (method === "count") return 1;
    if (method === "objInfo")
      return { bounds: { left: moved ? 0 : 2, top: 4, right: 12, bottom: 16 } };
    if (method === "setText") throw new Error("unknown_delivery");
    throw new Error("Unexpected RPC: " + method);
  });
  const input = "--Café 🌅";
  await expect(phone.drive("set-text", [input], undefined, beforeInput)).rejects.toThrow(
    "target_moved",
  );
  expect(beforeInput).not.toHaveBeenCalled();
  moved = false;
  await expect(phone.drive("set-text", [input], { id: "name" }, beforeInput)).rejects.toThrow(
    "unknown_delivery",
  );
  expect(beforeInput).toHaveBeenCalledTimes(1);
  const attempts = rpc.mock.calls.filter(([method]) => method === "setText");
  expect(attempts).toEqual([
    ["setText", [expect.objectContaining({ resourceId: "demo:id/name", instance: 0 }), input]],
  ]);
});

test("wait succeeds when a matching control appears in a later hierarchy", async () => {
  let scans = 0;
  fakeRpc(() => (++scans === 1 ? "<hierarchy/>" : screen));
  expect(await phone.drive("wait", [], { id: "name" }, beforeInput)).toMatchObject({
    ms: expect.any(Number),
  });
  expect(scans).toBe(2);
  expect(beforeInput).not.toHaveBeenCalled();
});

test("parseFacts and diagnose extract Settings device_name, battery, temperature, and health problems", () => {
  const sample = [
    "1",
    "15",
    "device_name: Lab Pixel",
    "Current Battery Service state:",
    "  level: 84",
    "  temperature: 312",
  ].join("\n");
  const facts = parseFacts(sample);
  expect(facts).toEqual({
    booted: true,
    android: "15",
    name: "Lab Pixel",
    battery: 84,
    tempC: 31.2,
  });
  expect(diagnose("device", facts)).toBeNull();
  expect(diagnose("device", { ...facts, booted: false })).toBe("booting");
  expect(diagnose("device", { ...facts, tempC: 46 })).toBe("hot");
  expect(diagnose("device", { ...facts, battery: 12 })).toBe("battery_low");
  expect(diagnose("device", null)).toBe("no_answer");
  expect(diagnose("unauthorized", null)).toBe("unauthorized");
});

test("listDevices probes device_name, Android release, battery, and temperature over ADB", async () => {
  const fake = await startFakeAdb();
  const savedHost = process.env.AGENT_PHONE_ADB_HOST;
  const savedPort = process.env.AGENT_PHONE_ADB_PORT;
  process.env.AGENT_PHONE_ADB_HOST = "127.0.0.1";
  process.env.AGENT_PHONE_ADB_PORT = String(fake.port);
  try {
    fake.rows = [
      "0a1b2c3d device product:j7 model:SM_J730F",
      "emulator-5554 device product:sdk model:Pixel_8",
      "R58M9999 unauthorized",
    ];
    fake.shells["0a1b2c3d"] = [
      "1",
      "9",
      "device_name: Galaxy J7",
      "  level: 91",
      "  temperature: 295",
    ].join("\n");
    fake.shells["emulator-5554"] = [
      "1",
      "15",
      "device_name: Pixel 8",
      "  level: 100",
      "  temperature: 250",
    ].join("\n");
    expect(await listDevices()).toEqual([
      {
        serial: "0a1b2c3d",
        state: "device",
        model: "SM_J730F",
        platform: "android",
        kind: "usb",
        name: "Galaxy J7",
        android: "9",
        osVersion: "9",
        battery: 91,
        tempC: 29.5,
        problem: null,
      },
      {
        serial: "emulator-5554",
        state: "device",
        model: "Pixel_8",
        platform: "android",
        kind: "emulator",
        name: "Pixel 8",
        android: "15",
        osVersion: "15",
        battery: 100,
        tempC: 25,
        problem: null,
      },
      {
        serial: "R58M9999",
        state: "unauthorized",
        model: "",
        platform: "android",
        kind: "usb",
        name: "",
        android: "",
        osVersion: "",
        battery: null,
        tempC: null,
        problem: "unauthorized",
      },
    ]);
  } finally {
    await fake.close();
    if (savedHost === undefined) delete process.env.AGENT_PHONE_ADB_HOST;
    else process.env.AGENT_PHONE_ADB_HOST = savedHost;
    if (savedPort === undefined) delete process.env.AGENT_PHONE_ADB_PORT;
    else process.env.AGENT_PHONE_ADB_PORT = savedPort;
  }
});

test("key sends Android keycodes and optional meta bitmasks through UIAutomator", async () => {
  expect(resolveKey("wakeup")).toBe(224);
  expect(resolveKey("KEYCODE_SLEEP")).toBe(223);
  expect(resolveKey("recents")).toBe(187);
  expect(resolveKey("66")).toBe(66);
  expect(() => resolveKey("401")).toThrow("invalid_key");

  const rpc = fakeRpc(() => true);
  await phone.drive("key", ["WAKEUP"], undefined, beforeInput);
  await phone.drive("key", ["DEL"], undefined, beforeInput, { meta: 1 });
  expect(rpc.mock.calls).toEqual([
    ["pressKeyCode", [224]],
    ["pressKeyCode", [67, 1]],
  ]);
  expect(beforeInput).toHaveBeenCalledTimes(2);
});

test("open --fresh force-stops first, and push/pull stream bytes over ADB sync with optional scan", async () => {
  const fake = await startFakeAdb();
  const folder = await mkdtemp(join(tmpdir(), "agent-phone-sync-"));
  const savedHost = process.env.AGENT_PHONE_ADB_HOST;
  const savedPort = process.env.AGENT_PHONE_ADB_PORT;
  process.env.AGENT_PHONE_ADB_HOST = "127.0.0.1";
  process.env.AGENT_PHONE_ADB_PORT = String(fake.port);
  try {
    const serial = "0a1b2c3d";
    fake.shells[serial] = (cmd) => (cmd.startsWith("monkey ") ? "Events injected: 1\n" : "");
    const dev = new Android(serial);
    await dev.drive("open", ["com.android.settings"], undefined, beforeInput, { fresh: true });
    expect(fake.log).toEqual([
      `${serial} am force-stop com.android.settings`,
      `${serial} monkey -p com.android.settings -c android.intent.category.LAUNCHER 1`,
    ]);

    const srcFile = join(folder, "reel.mp4");
    const dstFile = join(folder, "pulled.mp4");
    const bytes = Buffer.from("fake-mp4-content-123456");
    await Bun.write(srcFile, bytes);

    const pushed = await dev.drive(
      "push",
      [srcFile, "/sdcard/DCIM/reel.mp4"],
      undefined,
      beforeInput,
      {
        scan: true,
      },
    );
    expect(pushed).toEqual({ path: "/sdcard/DCIM/reel.mp4", bytes: bytes.length });
    expect(fake.log.some((entry) => entry.includes("MEDIA_SCANNER_SCAN_FILE"))).toBe(true);

    const pulled = await dev.drive(
      "pull",
      ["/sdcard/DCIM/reel.mp4", dstFile],
      undefined,
      beforeInput,
    );
    expect(pulled).toEqual({ path: dstFile, bytes: bytes.length });
    expect(Buffer.from(await Bun.file(dstFile).bytes())).toEqual(bytes);
  } finally {
    await fake.close();
    await rm(folder, { recursive: true, force: true });
    if (savedHost === undefined) delete process.env.AGENT_PHONE_ADB_HOST;
    else process.env.AGENT_PHONE_ADB_HOST = savedHost;
    if (savedPort === undefined) delete process.env.AGENT_PHONE_ADB_PORT;
    else process.env.AGENT_PHONE_ADB_PORT = savedPort;
  }
});
