import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as env from "../src/env";
import {
  allocateIosPorts,
  buildIosCapabilities,
  IPhone,
  parseWdaSourceTree,
  parseWdaSourceXml,
  readImageDimensions,
  resolveIosKey,
  validateIosRemotePath,
} from "../src/ios";
import {
  DTX_MSG_DISPATCH,
  DTX_MSG_OK,
  DtxFrameReader,
  encodeDtxDispatch,
  encodeDtxMessage,
} from "../src/ios-ax";
import * as iosHid from "../src/ios-hid";
import type { IosHidClient, UiControl, WdaSourceNode } from "../src/types";
import * as usbmux from "../src/usbmux";

const key = "element-6066-11e4-a52e-4f735466cecf";
const field = {
  [key]: "field",
  type: "XCUIElementTypeTextField",
  label: "Search",
  "attribute/name": "query",
  "attribute/value": "Café",
  "attribute/hittable": true,
  enabled: true,
  rect: { x: 2, y: 4, width: 10, height: 12 },
};
const button = {
  ...field,
  [key]: "button",
  type: "XCUIElementTypeButton",
  label: "Search",
  "attribute/name": "go",
};

const envKeys = [
  "AGENT_PHONE_APPIUM_URL",
  "AGENT_PHONE_USBMUX_SOCKET",
  "AGENT_PHONE_WDA_SOCKET",
  "AGENT_PHONE_IOS_DIRECT",
  "AGENT_PHONE_IOS_MJPEG",
  "AGENT_PHONE_IOS_HID",
  "AGENT_PHONE_IOS_TAP_MS",
  "AGENT_PHONE_IOS_AUTOSTART",
  "XDG_CACHE_HOME",
  "AGENT_PHONE_IOS_TEAM_ID",
  "AGENT_PHONE_IOS_SIGNING_ID",
  "AGENT_PHONE_IOS_WDA_BUNDLE_ID",
  "DEVELOPER_DIR",
  "PATH",
] as const;
const savedEnv = Object.fromEntries(envKeys.map((name) => [name, process.env[name]]));

const beforeInput = mock(async () => {});
let cache: string;
let phone: IPhone;
let server: ReturnType<typeof Bun.serve> | undefined;

type Call = { path: string; method: string; body: Record<string, unknown> };
const calls: Call[] = [];

function value(data: unknown) {
  return Response.json({ value: data });
}

function failure(code: string, status: number) {
  return Response.json({ value: { error: code, message: code } }, { status });
}

function appium(reply: (call: Call) => Response) {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : {};
      const call: Call = {
        path: new URL(req.url).pathname,
        method: req.method,
        body,
      };
      calls.push(call);
      if (call.path === "/session") {
        const caps = (body.capabilities as { alwaysMatch: Record<string, unknown> } | undefined)
          ?.alwaysMatch;
        return value({ sessionId: caps?.["appium:udid"] });
      }
      if (call.method === "DELETE") return value(null);
      return reply(call);
    },
  });
  process.env.AGENT_PHONE_APPIUM_URL = server.url.href;
}

beforeEach(async () => {
  cache = await mkdtemp(join(tmpdir(), "iphone-client-test-"));
  process.env.XDG_CACHE_HOME = cache;
  process.env.AGENT_PHONE_IOS_HID = "0";
  phone = new IPhone("sim", false);
  beforeInput.mockClear();
  calls.length = 0;
  server = undefined;
});

afterEach(async () => {
  await phone.close();
  if (server) await server.stop(true);
  for (const name of envKeys) {
    const old = savedEnv[name];
    if (old === undefined) delete process.env[name];
    else process.env[name] = old;
  }
  await rm(cache, { recursive: true, force: true });
});

test("reads an exact XCUI name or label, refuses duplicate controls, and closes one session", async () => {
  appium(({ path }) => {
    if (path.endsWith("/element/active")) return value(field);
    if (path.endsWith("/elements")) return value([field, button]);
    throw new Error(path);
  });
  const matched = await phone.drive("find", [], { id: "query" }, beforeInput);
  expect(matched).toEqual({
    text: "Café",
    desc: "Search",
    id: "query",
    center: [7, 10],
    clickable: true,
    focused: true,
  });
  await expect(phone.drive("tap", [], { text: "Search" }, beforeInput)).rejects.toMatchObject({
    message: "ambiguous",
    matches: 2,
  });
  await expect(phone.drive("find", [], { text: "Missing" }, beforeInput)).rejects.toMatchObject({
    message: "not_found",
    matches: 0,
  });
  expect(beforeInput).not.toHaveBeenCalled();
  expect(calls.filter((x) => x.path === "/session")).toHaveLength(1);
  await phone.close();
  expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/session/sim" });
});

test("resolveIosKey maps supported keys, rejects unsupported keys and --meta before opening a session", async () => {
  expect(resolveIosKey("HOME")).toEqual({ kind: "button", name: "home" });
  expect(resolveIosKey("volume_up")).toEqual({ kind: "button", name: "volumeUp" });
  expect(resolveIosKey("VOLUME_DOWN")).toEqual({ kind: "button", name: "volumeDown" });
  expect(resolveIosKey("SLEEP")).toEqual({ kind: "lock" });
  expect(resolveIosKey("lock")).toEqual({ kind: "lock" });
  expect(resolveIosKey("WAKEUP")).toEqual({ kind: "unlock" });
  expect(resolveIosKey("unlock")).toEqual({ kind: "unlock" });
  expect(() => resolveIosKey("BACK")).toThrow("unsupported_ios_key: BACK");

  appium(({ path }) => (path.endsWith("/actions") ? failure("unknown error", 500) : value(null)));
  await expect(phone.drive("key", ["BACK"], undefined, beforeInput)).rejects.toThrow(
    "unsupported_ios_key",
  );
  await expect(phone.drive("key", ["HOME"], undefined, beforeInput, { meta: 1 })).rejects.toThrow(
    "unsupported_ios_key_meta",
  );
  expect(calls).toHaveLength(0);

  await phone.drive("key", ["home"], undefined, beforeInput);
  await phone.drive("key", ["VOLUME_UP"], undefined, beforeInput);
  await phone.drive("key", ["VOLUME_DOWN"], undefined, beforeInput);
  await phone.drive("key", ["SLEEP"], undefined, beforeInput);
  await phone.drive("key", ["WAKEUP"], undefined, beforeInput);
  await phone.drive("key", ["LOCK"], undefined, beforeInput);
  await phone.drive("key", ["UNLOCK"], undefined, beforeInput);
  await expect(phone.drive("swipe", ["2", "4", "6", "8"], undefined, beforeInput)).rejects.toThrow(
    "unknown error",
  );

  expect(beforeInput).toHaveBeenCalledTimes(8);
  expect(calls.filter((x) => x.path.endsWith("/actions"))).toHaveLength(1);
  expect(calls.filter((x) => x.path.endsWith("/execute/sync")).map((x) => x.body)).toEqual([
    { script: "mobile: pressButton", args: [{ name: "home" }] },
    { script: "mobile: pressButton", args: [{ name: "volumeUp" }] },
    { script: "mobile: pressButton", args: [{ name: "volumeDown" }] },
    { script: "mobile: lock", args: [] },
    { script: "mobile: unlock", args: [] },
    { script: "mobile: lock", args: [] },
    { script: "mobile: unlock", args: [] },
  ]);
});

test("open validates bundle ID before session and supports --fresh terminateApp before launchApp", async () => {
  appium(({ body }) => {
    if (body.script === "mobile: terminateApp") return failure("not running", 500);
    return value(null);
  });
  await expect(phone.drive("open", ["notabundle"], undefined, beforeInput)).rejects.toThrow(
    "invalid_bundle_id",
  );
  expect(calls).toHaveLength(0);

  await phone.drive("open", ["com.example.my-app"], undefined, beforeInput);
  await phone.drive("open", ["com.example.my-app"], undefined, beforeInput, { fresh: true });
  expect(beforeInput).toHaveBeenCalledTimes(2);
  expect(calls.filter((x) => x.path.endsWith("/execute/sync")).map((x) => x.body)).toEqual([
    { script: "mobile: launchApp", args: [{ bundleId: "com.example.my-app" }] },
    { script: "mobile: terminateApp", args: [{ bundleId: "com.example.my-app" }] },
    { script: "mobile: launchApp", args: [{ bundleId: "com.example.my-app" }] },
  ]);
});

test("push and pull validate remote paths, round-trip base64 via Appium, and scan Simulator media via simctl", async () => {
  validateIosRemotePath("/tmp/file.txt");
  validateIosRemotePath("@com.example.my-app:Documents/photo.jpg");
  expect(() => validateIosRemotePath("relative/path")).toThrow("invalid_remote_path");
  expect(() => validateIosRemotePath("/tmp/../secret")).toThrow("invalid_remote_path");
  expect(() => validateIosRemotePath("@com.example.app:../secret")).toThrow("invalid_remote_path");
  expect(() => validateIosRemotePath("@bad:Documents/a")).toThrow("invalid_remote_path");
  expect(() => validateIosRemotePath("@com.example.app:")).toThrow("invalid_remote_path");
  expect(() => validateIosRemotePath("/tmp/bad\nname")).toThrow("invalid_remote_path");

  const stored = new Map<string, string>();
  appium(({ body }) => {
    const args = (body.args as Record<string, string>[] | undefined)?.[0];
    if (body.script === "mobile: pushFile" && args?.remotePath && args?.payload !== undefined) {
      stored.set(args.remotePath, args.payload);
      return value(null);
    }
    if (body.script === "mobile: pullFile" && args?.remotePath) {
      return value(stored.get(args.remotePath) ?? "");
    }
    return failure("unexpected", 500);
  });

  await expect(
    phone.drive("push", [join(cache, "missing.bin"), "/tmp/a.bin"], undefined, beforeInput),
  ).rejects.toThrow("local_file_not_found");
  expect(calls).toHaveLength(0);

  const src = join(cache, "sample.bin");
  const dst = join(cache, "pulled.bin");
  const payload = Buffer.from("ios-roundtrip-payload-123");
  await writeFile(src, payload);

  const pushed = await phone.drive(
    "push",
    [src, "@com.example.my-app:Documents/sample.bin"],
    undefined,
    beforeInput,
  );
  expect(pushed).toEqual({
    path: src,
    remote: "@com.example.my-app:Documents/sample.bin",
    bytes: payload.length,
    scanned: false,
  });

  const pulled = await phone.drive(
    "pull",
    ["@com.example.my-app:Documents/sample.bin", dst],
    undefined,
    beforeInput,
  );
  expect(pulled).toEqual({
    remote: "@com.example.my-app:Documents/sample.bin",
    path: dst,
    bytes: payload.length,
  });
  expect(await readFile(dst)).toEqual(payload);

  // Simulator push --scan imports media via xcrun simctl addmedia
  const fakeXcode = join(cache, "xcode");
  const logFile = join(cache, "simctl.log");
  await mkdir(join(fakeXcode, "usr/bin"), { recursive: true });
  await writeFile(join(fakeXcode, "usr/bin/xcodebuild"), "");
  const fakeXcrun = join(fakeXcode, "xcrun");
  await writeFile(
    fakeXcrun,
    `#!/usr/bin/env bun
await Bun.write(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)));
`,
  );
  await chmod(fakeXcrun, 0o755);
  process.env.DEVELOPER_DIR = fakeXcode;
  process.env.PATH = `${fakeXcode}:${process.env.PATH}`;

  const scanned = await phone.drive("push", [src, "/tmp/ignored.jpg"], undefined, beforeInput, {
    scan: true,
  });
  expect(scanned).toEqual({
    path: src,
    remote: "/tmp/ignored.jpg",
    bytes: payload.length,
    scanned: true,
  });
  expect(JSON.parse(await readFile(logFile, "utf8"))).toEqual(["simctl", "addmedia", "sim", src]);
});

test("rechecks keyboard focus after clear and stops when another control now owns it", async () => {
  let active = field;
  appium(({ path }) => {
    if (path.endsWith("/element/active")) return value(active);
    if (path.endsWith("/clear")) {
      active = button;
      return value(null);
    }
    return failure("unexpected call", 500);
  });
  await expect(phone.drive("set-text", ["Café 🌅"], undefined, beforeInput)).rejects.toThrow(
    "target_moved",
  );
  expect(beforeInput).toHaveBeenCalledTimes(1);
  expect(calls.some((x) => x.path.endsWith("/value"))).toBe(false);
});

test("focuses the selected text field, guards each subsequent edit, and rejects non-editable controls", async () => {
  let active = button;
  appium(({ path }) => {
    if (path.endsWith("/elements")) return value([field]);
    if (path.endsWith("/element/active")) return value(active);
    if (path.endsWith("/click")) active = field;
    return value(null);
  });
  await expect(phone.drive("set-text", ["nope"], undefined, beforeInput)).rejects.toThrow(
    "not_editable",
  );

  await phone.drive("set-text", ["Café 🌅"], { id: "query" }, beforeInput);
  const edits = calls.filter((c) => /\/(click|clear|value)$/.test(c.path));
  expect(edits.map((c) => c.path)).toEqual(
    ["click", "clear", "value"].map((x) => `/session/sim/element/field/${x}`),
  );
  expect(edits.at(-1)?.body).toEqual({ text: "Café 🌅" });
  expect(beforeInput).toHaveBeenCalledTimes(3);
});

test("deletes failed screenshots without replacing an existing file", async () => {
  const path = join(cache, "screen.jpg");
  await writeFile(path, "old");
  let encoded = Buffer.from("bad").toString("base64");
  appium(({ path: p }) =>
    value(p.endsWith("/window/rect") ? { width: 390, height: 844 } : encoded),
  );
  await expect(phone.drive("screenshot", [path], undefined, beforeInput)).rejects.toThrow(
    "invalid screenshot",
  );
  expect(await readFile(path, "utf8")).toBe("old");
  encoded = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]).toString("base64");
  expect(await phone.drive("screenshot", [path], undefined, beforeInput)).toEqual({
    path,
    bytes: 6,
    points: { width: 390, height: 844 },
  });
  expect(beforeInput).not.toHaveBeenCalled();
});

test("concurrent physical and simulated devices get distinct WDA ports, derived data, and physical signing config", async () => {
  process.env.AGENT_PHONE_IOS_TEAM_ID = "TEAM123456";
  process.env.AGENT_PHONE_IOS_SIGNING_ID = "Apple Development";
  process.env.AGENT_PHONE_IOS_WDA_BUNDLE_ID = "com.example.wda";

  const simCaps = await buildIosCapabilities("sim", false);
  const usbCaps = await buildIosCapabilities("usb", true);
  expect(usbCaps).toMatchObject({
    "appium:wdaRemotePort": 8100,
    "appium:xcodeOrgId": "TEAM123456",
    "appium:allowProvisioningUpdates": true,
    "appium:xcodeSigningId": "Apple Development",
    "appium:updatedWDABundleId": "com.example.wda",
    "appium:settings[shouldUseCompactResponses]": false,
    "appium:settings[elementResponseAttributes]":
      "type,rect,enabled,label,attribute/name,attribute/value,attribute/hittable",
    "appium:settings[waitForIdleTimeout]": 0,
    "appium:settings[animationCoolOffTimeout]": 0,
    "appium:settings[snapshotMaxDepth]": 50,
  });
  expect(usbCaps).not.toHaveProperty("appium:shouldUseCompactResponses");
  expect(usbCaps).not.toHaveProperty("appium:elementResponseAttributes");
  expect(simCaps).toMatchObject({
    "appium:settings[shouldUseCompactResponses]": false,
    "appium:settings[elementResponseAttributes]":
      "type,rect,enabled,label,attribute/name,attribute/value,attribute/hittable",
    "appium:settings[waitForIdleTimeout]": 0,
    "appium:settings[animationCoolOffTimeout]": 0,
    "appium:settings[snapshotMaxDepth]": 50,
  });
  expect(simCaps).not.toHaveProperty("appium:xcodeOrgId");
  expect(simCaps).not.toHaveProperty("appium:wdaRemotePort");

  appium(() => value(null));
  const usb = new IPhone("usb", true);
  try {
    await Promise.all([
      usb.drive("key", ["HOME"], undefined, beforeInput),
      phone.drive("key", ["HOME"], undefined, beforeInput),
    ]);
    const caps = calls
      .filter((c) => c.path === "/session")
      .map((c) => (c.body.capabilities as { alwaysMatch: Record<string, unknown> }).alwaysMatch);
    expect(
      new Set(caps.flatMap((c) => [c["appium:wdaLocalPort"], c["appium:mjpegServerPort"]])).size,
    ).toBe(4);
    expect(new Set(caps.map((c) => c["appium:derivedDataPath"])).size).toBe(2);
    expect(caps.find((c) => c["appium:udid"] === "usb")).toMatchObject({
      "appium:wdaRemotePort": 8100,
      "appium:xcodeOrgId": "TEAM123456",
      "appium:noReset": true,
      "appium:autoLaunch": false,
    });
  } finally {
    await usb.close();
  }
});

test("reports iOS lock and keyboard state without claiming to know screen power", async () => {
  appium(({ body }) => {
    const answers: Record<string, unknown> = {
      "mobile: activeAppInfo": { bundleId: "com.apple.Preferences" },
      "mobile: isLocked": false,
      "mobile: isKeyboardShown": true,
    };
    return value(answers[String(body.script)]);
  });
  expect(await phone.drive("state", [], undefined, beforeInput)).toEqual({
    screenOn: null,
    locked: false,
    keyboard: true,
    app: "com.apple.Preferences",
  });
  expect(beforeInput).not.toHaveBeenCalled();
});

test("a rejected ownership check prevents the selected tap", async () => {
  appium(({ path }) =>
    path.endsWith("/element/active") ? failure("no such element", 404) : value([button]),
  );
  const deny = mock(async () => {
    throw new Error("lease_lost");
  });
  await expect(phone.drive("tap", [], { id: "go" }, deny)).rejects.toThrow("lease_lost");
  expect(calls.some((c) => c.path.endsWith("/click"))).toBe(false);
});

test("appiumUrl enforces loopback HTTP without credentials, query, or hash", () => {
  process.env.AGENT_PHONE_APPIUM_URL = "http://localhost:4723/";
  expect(env.appiumUrl()).toBe("http://localhost:4723");
  for (const bad of [
    "https://127.0.0.1:4723",
    "http://192.168.1.10:4723",
    "http://user:pass@127.0.0.1:4723",
    "http://127.0.0.1:4723?foo=bar",
    "http://127.0.0.1:4723#frag",
    "not-a-url",
  ]) {
    process.env.AGENT_PHONE_APPIUM_URL = bad;
    expect(() => env.appiumUrl()).toThrow(
      "AGENT_PHONE_APPIUM_URL must be a loopback HTTP address.",
    );
  }
});

test.skipIf(process.platform !== "darwin")(
  "converts a simulator fallback PNG into a true JPEG",
  async () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVQI12P8z8DAwMDAxMDAwMDAAAANHQEDK+mmyAAAAABJRU5ErkJggg==";
    appium(({ path }) => value(path.endsWith("/window/rect") ? { width: 1, height: 1 } : png));
    const path = join(cache, "screenshot.jpg");
    await phone.drive("screenshot", [path], undefined, beforeInput);
    const bytes = await readFile(path);
    expect(bytes.subarray(0, 2).toString("hex")).toBe("ffd8");
    expect(bytes.subarray(-2).toString("hex")).toBe("ffd9");
  },
);

function framePlist(xml: string, tag = 1): Buffer {
  const body = Buffer.from(xml, "utf8");
  const header = Buffer.alloc(16);
  header.writeUInt32LE(16 + body.length, 0);
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(8, 8);
  header.writeUInt32LE(tag, 12);
  return Buffer.concat([header, body]);
}

function ntohs(port: number): number {
  return ((port & 0xff) << 8) | ((port >> 8) & 0xff);
}

async function startMockUsbmuxWda(
  socketPath: string,
  udid: string,
  handler?: (call: Call) => { status?: number; sessionId?: string | null; value: unknown },
  options?: { mjpegRoutes?: Record<number, number> },
): Promise<{ wdaCalls: Call[]; connectPorts: number[]; stop: () => Promise<void> }> {
  const wdaCalls: Call[] = [];
  const connectPorts: number[] = [];
  let httpServer: HttpServer | undefined;
  let wdaPort: number | undefined;

  if (handler) {
    httpServer = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const call: Call = {
          path: req.url ?? "/",
          method: req.method ?? "GET",
          body,
        };
        wdaCalls.push(call);
        const reply = handler(call);
        const payload = JSON.stringify({
          ...(reply.sessionId !== undefined ? { sessionId: reply.sessionId } : {}),
          value: reply.value,
        });
        res.writeHead(reply.status ?? 200, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        });
        res.end(payload);
      });
    });
    await new Promise<void>((resolve) => httpServer?.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected address");
    wdaPort = addr.port;
  }

  const muxServer: Server = await new Promise((resolve, reject) => {
    const srv = createServer((client) => {
      let buf: Buffer = Buffer.alloc(0);
      let tunneled = false;

      const onData = (chunk: Buffer) => {
        if (tunneled) return;
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        if (buf.length < 16) return;
        const total = buf.readUInt32LE(0);
        if (buf.length < total) return;
        const tag = buf.readUInt32LE(12);
        const req = usbmux.parseXmlPlist(buf.subarray(16, total).toString("utf8")) as Record<
          string,
          unknown
        >;
        const trailing = buf.subarray(total);
        buf = Buffer.alloc(0);

        if (req.MessageType === "ListDevices") {
          const listXml = [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
            `<plist version="1.0"><dict><key>DeviceList</key><array><dict><key>DeviceID</key><integer>5</integer><key>Properties</key><dict><key>ConnectionType</key><string>USB</string><key>DeviceID</key><integer>5</integer><key>SerialNumber</key><string>${udid.replaceAll("-", "")}</string></dict></dict></array></dict></plist>`,
          ].join("\n");
          client.write(framePlist(listXml, tag));
          return;
        }
        if (req.MessageType === "Connect") {
          const devicePort = typeof req.PortNumber === "number" ? ntohs(req.PortNumber) : 0;
          connectPorts.push(devicePort);
          const targetPort = devicePort === 8100 ? wdaPort : options?.mjpegRoutes?.[devicePort];
          if (!targetPort) {
            client.write(
              framePlist(usbmux.encodeXmlPlist({ MessageType: "Result", Number: 3 }), tag),
            );
            return;
          }
          const upstream = createConnection({ host: "127.0.0.1", port: targetPort }, () => {
            tunneled = true;
            client.off("data", onData);
            client.write(
              framePlist(usbmux.encodeXmlPlist({ MessageType: "Result", Number: 0 }), tag),
            );
            if (trailing.length > 0) upstream.write(trailing);
            client.pipe(upstream);
            upstream.pipe(client);
          });
          upstream.on("error", () => {
            client.write(
              framePlist(usbmux.encodeXmlPlist({ MessageType: "Result", Number: 3 }), tag),
            );
            client.end();
          });
          client.on("close", () => upstream.destroy());
        }
      };
      client.on("data", onData);
    });
    srv.on("error", reject);
    srv.listen(socketPath, () => resolve(srv));
  });

  return {
    wdaCalls,
    connectPorts,
    stop: async () => {
      await new Promise<void>((resolve) => muxServer.close(() => resolve()));
      if (httpServer) {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
    },
  };
}

test("physical IPhone uses direct usbmuxd WDA without touching Appium and keeps the session warm on close", async () => {
  const udid = "00008110-001234567890001E";
  const sockPath = join(cache, "usbmuxd");
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]).toString("base64");
  let activeSid: string | null = null;

  const sourceXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<XCUIElementTypeApplication type="XCUIElementTypeApplication" enabled="false" x="0" y="0" width="393" height="852">',
    '  <XCUIElementTypeTextField type="XCUIElementTypeTextField" label="Search" name="query" value="Café" enabled="true" focused="true" x="2" y="4" width="10" height="12"/>',
    '  <XCUIElementTypeButton type="XCUIElementTypeButton" label="Search" name="go" enabled="true" focused="false" x="20" y="40" width="80" height="40"/>',
    "</XCUIElementTypeApplication>",
  ].join("\n");

  appium(() => {
    throw new Error("Appium should not be called while direct WDA is healthy");
  });

  const mockWda = await startMockUsbmuxWda(sockPath, udid, ({ method, path, body }) => {
    if (method === "GET" && path === "/status") {
      return { sessionId: activeSid, value: { ready: true } };
    }
    if (method === "POST" && path === "/session") {
      activeSid = "wda-warm-1";
      return { sessionId: activeSid, value: { sessionId: activeSid } };
    }
    if (path === "/session/wda-warm-1/appium/settings") return { value: {} };
    if (path === "/wda/activeAppInfo") return { value: { bundleId: "com.apple.Preferences" } };
    if (path === "/wda/locked") return { value: false };
    if (method === "GET" && path === "/source?format=xml&excluded_attributes=visible") {
      return { value: sourceXml };
    }
    if (path === "/session/wda-warm-1/elements") {
      if (body.using === "class name" && body.value === "XCUIElementTypeKeyboard") {
        return { value: [{ [key]: "kb" }] };
      }
      return { value: [field, button] };
    }
    if (path === "/session/wda-warm-1/wda/apps/terminate") {
      return { status: 500, value: { error: "unknown error", message: "not running" } };
    }
    if (path === "/session/wda-warm-1/window/size") return { value: { width: 393, height: 852 } };
    if (path === "/screenshot") return { value: jpeg };
    return { value: null };
  });

  process.env.AGENT_PHONE_USBMUX_SOCKET = sockPath;
  const usbPhone = new IPhone(udid, true);
  try {
    expect(await usbPhone.drive("state", [], undefined, beforeInput)).toEqual({
      screenOn: null,
      locked: false,
      app: "com.apple.Preferences",
      keyboard: true,
    });
    await usbPhone.drive("open", ["com.example.app"], undefined, beforeInput);
    await usbPhone.drive("open", ["com.example.app"], undefined, beforeInput, { fresh: true });
    await usbPhone.drive("key", ["HOME"], undefined, beforeInput);
    await usbPhone.drive("key", ["VOLUME_UP"], undefined, beforeInput);
    await usbPhone.drive("key", ["LOCK"], undefined, beforeInput);
    await usbPhone.drive("key", ["UNLOCK"], undefined, beforeInput);

    const shotPath = join(cache, "direct.jpg");
    expect(await usbPhone.drive("screenshot", [shotPath], undefined, beforeInput)).toEqual({
      path: shotPath,
      bytes: 6,
      points: { width: 393, height: 852 },
    });

    await usbPhone.drive("tap", ["100", "200"], undefined, beforeInput);
    const ui = (await usbPhone.drive("ui", [], undefined, beforeInput)) as {
      elements: Array<{ id: string }>;
    };
    expect(ui.elements.map((e) => e.id)).toEqual(["query", "go"]);

    const tapped = await usbPhone.drive("tap", [], { id: "go" }, beforeInput);
    expect(tapped).toEqual({
      text: "Search",
      desc: "",
      id: "go",
      center: [60, 60],
      clickable: true,
      focused: false,
    });
    await usbPhone.close();

    // Zero Appium calls and zero DELETE /session calls to WDA.
    expect(calls).toHaveLength(0);
    expect(mockWda.wdaCalls.some((c) => c.method === "DELETE")).toBe(false);
    expect(mockWda.wdaCalls.filter((c) => c.path === "/session")).toHaveLength(1);
    const settingsCalls = mockWda.wdaCalls.filter((c) => c.path.endsWith("/appium/settings"));
    expect(settingsCalls).toHaveLength(1);
    expect(settingsCalls[0]?.body).toMatchObject({
      settings: {
        waitForIdleTimeout: 0,
        animationCoolOffTimeout: 0,
        snapshotMaxDepth: 50,
      },
    });
    expect(
      mockWda.wdaCalls.filter(
        (c) => c.method === "GET" && c.path === "/source?format=xml&excluded_attributes=visible",
      ),
    ).toHaveLength(2);
    expect(
      mockWda.wdaCalls.some(
        (c) =>
          c.path === "/session/wda-warm-1/elements" &&
          String(c.body.value ?? "").includes("visible == 1"),
      ),
    ).toBe(false);
    expect(mockWda.wdaCalls.some((c) => c.path.endsWith("/element/active"))).toBe(false);
    const actionCalls = mockWda.wdaCalls.filter((c) => c.path === "/session/wda-warm-1/actions");
    expect(actionCalls).toHaveLength(2);
    expect(actionCalls[1]?.body).toEqual({
      actions: [
        {
          type: "pointer",
          id: "finger",
          parameters: { pointerType: "touch" },
          actions: [
            { type: "pointerMove", duration: 0, x: 60, y: 60 },
            { type: "pointerDown", button: 0 },
            { type: "pointerUp", button: 0 },
          ],
        },
      ],
    });
    expect(
      mockWda.wdaCalls.filter((c) => c.path.includes("/wda/apps/")).map((c) => c.path),
    ).toEqual([
      "/session/wda-warm-1/wda/apps/launch",
      "/session/wda-warm-1/wda/apps/terminate",
      "/session/wda-warm-1/wda/apps/launch",
    ]);
    expect(
      mockWda.wdaCalls
        .filter(
          (c) =>
            c.path === "/wda/homescreen" ||
            c.path.includes("/wda/pressButton") ||
            c.path.endsWith("/wda/lock") ||
            c.path.endsWith("/wda/unlock"),
        )
        .map((c) => ({ path: c.path, body: c.body })),
    ).toEqual([
      { path: "/wda/homescreen", body: {} },
      { path: "/session/wda-warm-1/wda/pressButton", body: { name: "volumeUp" } },
      { path: "/session/wda-warm-1/wda/lock", body: {} },
      { path: "/session/wda-warm-1/wda/unlock", body: {} },
    ]);

    // A second CLI invocation reuses the warm WDA session without POST /session or /appium/settings.
    const countBefore = mockWda.wdaCalls.length;
    const usbPhone2 = new IPhone(udid, true);
    try {
      await usbPhone2.drive("key", ["HOME"], undefined, beforeInput);
    } finally {
      await usbPhone2.close();
    }
    const secondRun = mockWda.wdaCalls.slice(countBefore);
    expect(secondRun.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /status",
      "POST /wda/homescreen",
    ]);
  } finally {
    await usbPhone.close();
    await mockWda.stop();
  }
});

test("falls back transparently to Appium when direct WDA is unreachable and routes push/pull via Appium", async () => {
  const udid = "00008110-001234567890001F";
  const sockPath = join(cache, "usbmuxd-down");

  appium(({ body }) => {
    if (body.script === "mobile: activeAppInfo")
      return value({ bundleId: "com.apple.springboard" });
    if (body.script === "mobile: isKeyboardShown") return value(false);
    if (body.script === "mobile: isLocked") return value(false);
    if (body.script === "mobile: pushFile") return value(null);
    return value(null);
  });

  // Mock usbmuxd returns Number=3 (WDA not running on port 8100).
  const muxDown = await startMockUsbmuxWda(sockPath, udid);
  process.env.AGENT_PHONE_USBMUX_SOCKET = sockPath;
  const usbPhone = new IPhone(udid, true);
  try {
    expect(await usbPhone.drive("state", [], undefined, beforeInput)).toEqual({
      screenOn: null,
      locked: false,
      app: "com.apple.springboard",
      keyboard: false,
    });
    expect(calls.filter((c) => c.path === "/session")).toHaveLength(1);
    await usbPhone.close();
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: `/session/${udid}` });
  } finally {
    await usbPhone.close();
    await muxDown.stop();
  }

  // Even when direct WDA is up, non-simctl push routes directly to Appium.
  calls.length = 0;
  const sockUp = join(cache, "usbmuxd-up");
  const muxUp = await startMockUsbmuxWda(sockUp, udid, ({ path }) => {
    if (path === "/status") return { sessionId: "warm-2", value: { ready: true } };
    return { value: null };
  });
  process.env.AGENT_PHONE_USBMUX_SOCKET = sockUp;
  const src = join(cache, "upload.bin");
  await writeFile(src, "hello-ios");
  const usbPhone2 = new IPhone(udid, true);
  try {
    await usbPhone2.drive("push", [src, "/tmp/upload.bin"], undefined, beforeInput);
    expect(muxUp.wdaCalls).toHaveLength(0);
    expect(calls.some((c) => c.body.script === "mobile: pushFile")).toBe(true);
  } finally {
    await usbPhone2.close();
    await muxUp.stop();
  }
});

test("parseWdaSourceTree parses iOS 18 Calculator and Settings WDA JSON trees accurately", () => {
  const calculatorTree: WdaSourceNode = {
    type: "Application",
    label: "Calculator",
    name: "Calculator",
    rawIdentifier: null,
    value: null,
    isEnabled: "1",
    isFocused: "0",
    rect: { x: 0, y: 0, width: 414, height: 896 },
    children: [
      {
        type: "Other",
        label: null,
        name: null,
        isEnabled: "0",
        rect: { x: 0, y: 0, width: 0, height: 0 },
        children: [
          {
            type: "StaticText",
            label: "Result",
            name: "Result",
            value: "0",
            isEnabled: "1",
            isFocused: "0",
            rect: { x: 24, y: 210, width: 366, height: 96 },
          },
          {
            type: "Button",
            label: "7",
            name: null,
            rawIdentifier: "calc.digit.7",
            value: null,
            isEnabled: "1",
            isFocused: "0",
            isHittable: "1",
            rect: { x: 16, y: 500, width: 88, height: 88 },
          },
          {
            type: "Button",
            label: "OffscreenLeft",
            name: "offscreen",
            isEnabled: "1",
            rect: { x: -100, y: 20, width: 80, height: 40 },
          },
          {
            type: "Button",
            label: "OffscreenTop",
            name: "offscreen-top",
            isEnabled: "1",
            rect: { x: 10, y: -40, width: 80, height: 40 },
          },
          {
            type: "Button",
            label: "NoRect",
            name: "no-rect",
            isEnabled: "1",
          },
          {
            type: "Button",
            label: "ZeroHeight",
            name: "zero-h",
            isEnabled: "1",
            rect: { x: 10, y: 10, width: 80, height: 0 },
          },
          {
            type: "Button",
            label: "Covered",
            name: "covered",
            isEnabled: "1",
            isHittable: "0",
            rect: { x: 20, y: 20, width: 40, height: 40 },
          },
        ],
      },
    ],
  };

  const calcControls = parseWdaSourceTree(calculatorTree);
  expect(calcControls).toEqual([
    {
      text: "Calculator",
      desc: "",
      id: "Calculator",
      center: [207, 448],
      clickable: true,
      focused: false,
      rawLabel: "Calculator",
      editable: false,
    },
    {
      text: "Result",
      desc: "",
      id: "Result",
      center: [207, 258],
      clickable: true,
      focused: false,
      rawLabel: "Result",
      editable: false,
    },
    {
      text: "7",
      desc: "",
      id: "calc.digit.7",
      center: [60, 544],
      clickable: true,
      focused: false,
      rawLabel: "7",
      editable: false,
    },
    {
      text: "Covered",
      desc: "",
      id: "covered",
      center: [40, 40],
      clickable: false,
      focused: false,
      rawLabel: "Covered",
      editable: false,
    },
  ]);

  const settingsTree: WdaSourceNode = {
    type: "XCUIElementTypeApplication",
    label: "Settings",
    name: "Settings",
    isEnabled: true,
    isFocused: false,
    rect: { x: 0, y: 0, width: 414, height: 896 },
    children: [
      {
        type: "SearchField",
        label: "Search",
        name: "settings.search",
        value: "Wi-Fi",
        isEnabled: true,
        isFocused: true,
        rect: { x: 16, y: 98, width: 382, height: 36 },
      },
      {
        type: "XCUIElementTypeTextField",
        label: "Proxy Host",
        name: "proxy.host",
        value: null,
        isEnabled: "1",
        isFocused: "0",
        rect: { x: 16, y: 150, width: 382, height: 44 },
      },
      {
        type: "Cell",
        label: "Wi-Fi",
        name: "WIFI",
        value: "HomeNet",
        isEnabled: "1",
        isFocused: "0",
        rect: { x: 0, y: 220, width: 414, height: 44 },
      },
      {
        type: "StaticText",
        label: null,
        name: null,
        value: 0,
        isEnabled: false,
        rect: { x: 16, y: 280, width: 60, height: 20 },
      },
    ],
  };

  expect(parseWdaSourceTree(settingsTree)).toEqual([
    {
      text: "Settings",
      desc: "",
      id: "Settings",
      center: [207, 448],
      clickable: true,
      focused: false,
      rawLabel: "Settings",
      editable: false,
    },
    {
      text: "Wi-Fi",
      desc: "Search",
      id: "settings.search",
      center: [207, 116],
      clickable: true,
      focused: true,
      rawLabel: "Search",
      editable: true,
    },
    {
      text: "Proxy Host",
      desc: "",
      id: "proxy.host",
      center: [207, 172],
      clickable: true,
      focused: false,
      rawLabel: "Proxy Host",
      editable: true,
    },
    {
      text: "Wi-Fi",
      desc: "",
      id: "WIFI",
      center: [207, 242],
      clickable: true,
      focused: false,
      rawLabel: "Wi-Fi",
      editable: false,
    },
    {
      text: "0",
      desc: "",
      id: "",
      center: [46, 290],
      clickable: false,
      focused: false,
      rawLabel: "",
      editable: false,
    },
  ]);
});

test("parseWdaSourceXml parses iOS 18 Calculator and Settings WDA XML trees accurately", () => {
  const calculatorXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Calculator" label="Calculator" enabled="true" accessible="false" x="0" y="0" width="414" height="896" index="0" traits="" processId="593" bundleId="com.apple.calculator">',
    '  <XCUIElementTypeScrollView type="XCUIElementTypeScrollView" name="StandardResultView" label="Result" enabled="true" accessible="false" x="16" y="210" width="382" height="44" index="0" traits="">',
    '    <XCUIElementTypeStaticText type="XCUIElementTypeStaticText" value="42" name="42" label="42" enabled="true" accessible="true" x="300" y="210" width="90" height="44" index="0"/>',
    "  </XCUIElementTypeScrollView>",
    '  <XCUIElementTypeOther enabled="false" x="0" y="0" width="0" height="0">',
    '    <XCUIElementTypeButton label="7" rawIdentifier="calc.digit.7" enabled="1" focused="0" hittable="1" x="16" y="500" width="88" height="88"/>',
    '    <XCUIElementTypeButton type="XCUIElementTypeButton" label="OffscreenLeft" name="offscreen" enabled="true" x="-100" y="20" width="80" height="40"/>',
    '    <XCUIElementTypeButton type="XCUIElementTypeButton" label="OffscreenTop" name="offscreen-top" enabled="true" x="10" y="-40" width="80" height="40"/>',
    '    <XCUIElementTypeButton type="XCUIElementTypeButton" label="NoRect" name="no-rect" enabled="true"/>',
    '    <XCUIElementTypeButton type="XCUIElementTypeButton" label="BadCoord" name="bad-coord" enabled="true" x="NaN" y="10" width="80" height="40"/>',
    '    <XCUIElementTypeButton type="XCUIElementTypeButton" label="ZeroHeight" name="zero-h" enabled="true" x="10" y="10" width="80" height="0"/>',
    '    <XCUIElementTypeButton type="XCUIElementTypeButton" label="Covered" name="covered" enabled="true" hittable="false" x="20" y="20" width="40" height="40"/>',
    "  </XCUIElementTypeOther>",
    "</XCUIElementTypeApplication>",
  ].join("\n");

  expect(parseWdaSourceXml(calculatorXml)).toEqual([
    {
      text: "Calculator",
      desc: "",
      id: "Calculator",
      center: [207, 448],
      clickable: true,
      focused: false,
      rawLabel: "Calculator",
      editable: false,
    },
    {
      text: "Result",
      desc: "",
      id: "StandardResultView",
      center: [207, 232],
      clickable: true,
      focused: false,
      rawLabel: "Result",
      editable: false,
    },
    {
      text: "42",
      desc: "",
      id: "42",
      center: [345, 232],
      clickable: true,
      focused: false,
      rawLabel: "42",
      editable: false,
    },
    {
      text: "7",
      desc: "",
      id: "calc.digit.7",
      center: [60, 544],
      clickable: true,
      focused: false,
      rawLabel: "7",
      editable: false,
    },
    {
      text: "Covered",
      desc: "",
      id: "covered",
      center: [40, 40],
      clickable: false,
      focused: false,
      rawLabel: "Covered",
      editable: false,
    },
  ]);

  const settingsXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Settings" label="Settings" enabled="true" focused="false" x="0" y="0" width="414" height="896">',
    '  <XCUIElementTypeSearchField label="Search &amp; Filter" name="settings.search" value="&quot;Wi-Fi&quot; &lt;5G&gt;" enabled="true" focused="true" x="16" y="98" width="382" height="36"/>',
    '  <XCUIElementTypeTextField type="XCUIElementTypeTextField" label="Proxy Host" name="proxy.host" enabled="1" focused="0" x="16" y="150" width="382" height="44"/>',
    '  <XCUIElementTypeCell type="XCUIElementTypeCell" label="Wi-Fi &amp; Network" name="WIFI" value="HomeNet" enabled="true" focused="false" x="0" y="220" width="414" height="44"/>',
    '  <XCUIElementTypeStaticText type="XCUIElementTypeStaticText" value="0" enabled="false" x="16" y="280" width="60" height="20"/>',
    "</XCUIElementTypeApplication>",
  ].join("\n");

  expect(parseWdaSourceXml(settingsXml)).toEqual([
    {
      text: "Settings",
      desc: "",
      id: "Settings",
      center: [207, 448],
      clickable: true,
      focused: false,
      rawLabel: "Settings",
      editable: false,
    },
    {
      text: '"Wi-Fi" <5G>',
      desc: "Search & Filter",
      id: "settings.search",
      center: [207, 116],
      clickable: true,
      focused: true,
      rawLabel: "Search & Filter",
      editable: true,
    },
    {
      text: "Proxy Host",
      desc: "",
      id: "proxy.host",
      center: [207, 172],
      clickable: true,
      focused: false,
      rawLabel: "Proxy Host",
      editable: true,
    },
    {
      text: "Wi-Fi & Network",
      desc: "",
      id: "WIFI",
      center: [207, 242],
      clickable: true,
      focused: false,
      rawLabel: "Wi-Fi & Network",
      editable: false,
    },
    {
      text: "0",
      desc: "",
      id: "",
      center: [46, 290],
      clickable: false,
      focused: false,
      rawLabel: "",
      editable: false,
    },
  ]);

  expect(parseWdaSourceXml("")).toEqual([]);
  expect(parseWdaSourceXml("   \n")).toEqual([]);
});

test("direct WDA uses single-shot XML /source for ui, find, wait, and selector tap with zero visible == 1 calls", async () => {
  const udid = "00008110-0012345678900020";
  const sockPath = join(cache, "usbmuxd-source");
  let sourcePollCount = 0;

  const calculatorEmptyXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<XCUIElementTypeApplication type="XCUIElementTypeApplication" label="Calculator" name="Calculator" enabled="true" x="0" y="0" width="414" height="896"/>',
  ].join("\n");

  const calculatorReadyXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<XCUIElementTypeApplication type="XCUIElementTypeApplication" label="Calculator" name="Calculator" enabled="true" focused="false" x="0" y="0" width="414" height="896">',
    '  <XCUIElementTypeButton type="XCUIElementTypeButton" label="7" name="digit-7" enabled="true" focused="false" x="16" y="500" width="88" height="88"/>',
    '  <XCUIElementTypeButton type="XCUIElementTypeButton" label="Plus" name="op-plus-1" enabled="true" focused="false" x="310" y="600" width="88" height="88"/>',
    '  <XCUIElementTypeButton type="XCUIElementTypeButton" label="Plus" name="op-plus-2" enabled="true" focused="false" x="310" y="700" width="88" height="88"/>',
    '  <XCUIElementTypeTextField type="XCUIElementTypeTextField" label="Formula" name="query" value="7+1" enabled="true" focused="true" x="20" y="120" width="374" height="48"/>',
    "</XCUIElementTypeApplication>",
  ].join("\n");

  let activeEl: typeof field | undefined;
  const mockWda = await startMockUsbmuxWda(sockPath, udid, ({ method, path, body }) => {
    if (method === "GET" && path === "/status") {
      return { sessionId: "wda-src-1", value: { ready: true } };
    }
    if (method === "GET" && path === "/source?format=xml&excluded_attributes=visible") {
      sourcePollCount += 1;
      // First wait poll returns tree without digit-7; second poll shows it.
      return { value: sourcePollCount === 1 ? calculatorEmptyXml : calculatorReadyXml };
    }
    if (path === "/session/wda-src-1/element/active") {
      return activeEl
        ? { value: activeEl }
        : { status: 404, value: { error: "no such element", message: "none" } };
    }
    if (path === "/session/wda-src-1/elements") {
      return { value: [field] };
    }
    if (path === "/session/wda-src-1/element/field/click") {
      activeEl = field;
      return { value: null };
    }
    if (
      path === "/session/wda-src-1/element/field/clear" ||
      path === "/session/wda-src-1/element/field/value"
    ) {
      return { value: null };
    }
    if (path === "/session/wda-src-1/actions") {
      return { value: null };
    }
    throw new Error(`Unexpected WDA call: ${method} ${path} ${JSON.stringify(body)}`);
  });

  process.env.AGENT_PHONE_USBMUX_SOCKET = sockPath;
  const usbPhone = new IPhone(udid, true);
  try {
    const waited = (await usbPhone.drive("wait", [], { id: "digit-7" }, beforeInput)) as {
      ms: number;
    };
    expect(waited.ms).toBeGreaterThanOrEqual(0);
    expect(sourcePollCount).toBe(2);

    const ui = (await usbPhone.drive("ui", [], undefined, beforeInput)) as {
      elements: UiControl[];
    };
    expect(ui.elements.map((e) => e.id)).toEqual([
      "Calculator",
      "digit-7",
      "op-plus-1",
      "op-plus-2",
      "query",
    ]);
    expect(ui.elements.at(-1)).toEqual({
      text: "7+1",
      desc: "Formula",
      id: "query",
      center: [207, 144],
      clickable: true,
      focused: true,
    });

    // find matches rawLabel ("Formula") as well as value ("7+1").
    expect(await usbPhone.drive("find", [], { text: "Formula" }, beforeInput)).toEqual({
      text: "7+1",
      desc: "Formula",
      id: "query",
      center: [207, 144],
      clickable: true,
      focused: true,
    });

    await expect(
      usbPhone.drive("find", [], { text: "Missing" }, beforeInput),
    ).rejects.toMatchObject({
      message: "not_found",
      matches: 0,
    });
    await expect(usbPhone.drive("tap", [], { text: "Plus" }, beforeInput)).rejects.toMatchObject({
      message: "ambiguous",
      matches: 2,
    });

    // A rejected beforeInput check prevents the W3C pointer tap.
    const deny = mock(async () => {
      throw new Error("lease_lost");
    });
    await expect(usbPhone.drive("tap", [], { id: "digit-7" }, deny)).rejects.toThrow("lease_lost");
    expect(mockWda.wdaCalls.some((c) => c.path.endsWith("/actions"))).toBe(false);

    // Valid selector tap sends W3C pointer actions to center [60, 544].
    const tapped = await usbPhone.drive("tap", [], { id: "digit-7" }, beforeInput);
    expect(tapped).toEqual({
      text: "7",
      desc: "",
      id: "digit-7",
      center: [60, 544],
      clickable: true,
      focused: false,
    });
    expect(mockWda.wdaCalls.filter((c) => c.path === "/session/wda-src-1/actions")).toEqual([
      {
        method: "POST",
        path: "/session/wda-src-1/actions",
        body: {
          actions: [
            {
              type: "pointer",
              id: "finger",
              parameters: { pointerType: "touch" },
              actions: [
                { type: "pointerMove", duration: 0, x: 60, y: 544 },
                { type: "pointerDown", button: 0 },
                { type: "pointerUp", button: 0 },
              ],
            },
          ],
        },
      },
    ]);

    // Zero /element/active or /elements calls occurred for wait/ui/find/tap.
    expect(
      mockWda.wdaCalls.filter(
        (c) => c.method === "GET" && c.path === "/source?format=xml&excluded_attributes=visible",
      ),
    ).toHaveLength(8);
    expect(mockWda.wdaCalls.some((c) => c.path.endsWith("/element/active"))).toBe(false);
    expect(mockWda.wdaCalls.some((c) => c.path.endsWith("/elements"))).toBe(false);

    // set-text by id uses narrow predicate WITHOUT visible == 1.
    await usbPhone.drive("set-text", ["42"], { id: "query" }, beforeInput);
    const elementQueries = mockWda.wdaCalls.filter((c) => c.path === "/session/wda-src-1/elements");
    expect(elementQueries).toEqual([
      {
        method: "POST",
        path: "/session/wda-src-1/elements",
        body: { using: "predicate string", value: 'name == "query"' },
      },
    ]);
    expect(mockWda.wdaCalls.some((c) => String(c.body.value ?? "").includes("visible == 1"))).toBe(
      false,
    );
  } finally {
    await usbPhone.close();
    await mockWda.stop();
  }
});

test("direct WDA falls back cleanly to parseWdaSourceTree when /source returns a JSON object", async () => {
  const udid = "00008110-0012345678900023";
  const sockPath = join(cache, "usbmuxd-json-fallback");
  const jsonTree: WdaSourceNode = {
    type: "Application",
    label: "Calculator",
    name: "Calculator",
    isEnabled: "1",
    rect: { x: 0, y: 0, width: 414, height: 896 },
    children: [
      {
        type: "Button",
        label: "Equals",
        name: "op-eq",
        isEnabled: "1",
        rect: { x: 310, y: 780, width: 88, height: 88 },
      },
    ],
  };

  const mockWda = await startMockUsbmuxWda(sockPath, udid, ({ method, path }) => {
    if (method === "GET" && path === "/status") {
      return { sessionId: "wda-json-1", value: { ready: true } };
    }
    if (method === "GET" && path === "/source?format=xml&excluded_attributes=visible") {
      return { value: jsonTree };
    }
    throw new Error(`Unexpected WDA call: ${method} ${path}`);
  });

  process.env.AGENT_PHONE_USBMUX_SOCKET = sockPath;
  const usbPhone = new IPhone(udid, true);
  try {
    expect(await usbPhone.drive("find", [], { id: "op-eq" }, beforeInput)).toEqual({
      text: "Equals",
      desc: "",
      id: "op-eq",
      center: [354, 824],
      clickable: true,
      focused: false,
    });
  } finally {
    await usbPhone.close();
    await mockWda.stop();
  }
});

test("direct WDA falls back cleanly to /elements when /source returns 404", async () => {
  const udid = "00008110-0012345678900021";
  const sockPath = join(cache, "usbmuxd-fallback");

  const mockWda = await startMockUsbmuxWda(sockPath, udid, ({ method, path }) => {
    if (method === "GET" && path === "/status") {
      return { sessionId: "wda-fb-1", value: { ready: true } };
    }
    if (method === "GET" && path === "/source?format=xml&excluded_attributes=visible") {
      return { status: 404, value: { error: "unknown command", message: "not supported" } };
    }
    if (path === "/session/wda-fb-1/elements") {
      return { value: [field, button] };
    }
    if (path === "/session/wda-fb-1/element/active") {
      return { value: field };
    }
    if (path === "/session/wda-fb-1/element/button/click") {
      return { value: null };
    }
    return { value: null };
  });

  process.env.AGENT_PHONE_USBMUX_SOCKET = sockPath;
  const usbPhone = new IPhone(udid, true);
  try {
    const ui = (await usbPhone.drive("ui", [], undefined, beforeInput)) as {
      elements: Array<{ id: string }>;
    };
    expect(ui.elements.map((e) => e.id)).toEqual(["query", "go"]);

    const tapped = await usbPhone.drive("tap", [], { id: "go" }, beforeInput);
    expect(tapped).toMatchObject({ id: "go", text: "Search" });

    // /source was probed once, cached as unsupported, and /elements handled both commands.
    expect(
      mockWda.wdaCalls.filter((c) => c.path === "/source?format=xml&excluded_attributes=visible"),
    ).toHaveLength(1);
    expect(mockWda.wdaCalls.filter((c) => c.path === "/session/wda-fb-1/elements")).toHaveLength(2);
    expect(mockWda.wdaCalls.some((c) => c.path === "/session/wda-fb-1/element/button/click")).toBe(
      true,
    );
  } finally {
    await usbPhone.close();
    await mockWda.stop();
  }
});

function makeJpegWithDimensions(width: number, height: number): Buffer<ArrayBuffer> {
  // Minimal valid JPEG with APP0 + SOF0 carrying width/height and SOI/EOI markers.
  return Buffer.from([
    0xff,
    0xd8, // SOI
    0xff,
    0xe0, // APP0
    0x00,
    0x04,
    0x00,
    0x00,
    0xff,
    0xc0, // SOF0
    0x00,
    0x0b, // length = 11
    0x08, // precision
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x01,
    0x01,
    0x11,
    0x00,
    0xff,
    0xd9, // EOI
  ]);
}

test("direct WDA screenshot caches window points per session and pixel dimensions and invalidates on rotation or new session", async () => {
  const portraitJpeg = makeJpegWithDimensions(828, 1792);
  const landscapeJpeg = makeJpegWithDimensions(1792, 828);
  const samplePng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVQI12P8z8DAwMDAxMDAwMDAAAANHQEDK+mmyAAAAABJRU5ErkJggg==",
    "base64",
  );

  expect(readImageDimensions(portraitJpeg)).toEqual({ width: 828, height: 1792 });
  expect(readImageDimensions(landscapeJpeg)).toEqual({ width: 1792, height: 828 });
  expect(readImageDimensions(samplePng)).toEqual({ width: 2, height: 2 });
  expect(readImageDimensions(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]))).toBeUndefined();

  const udid = "00008110-0012345678900022";
  const sockPath = join(cache, "usbmuxd-shot-cache");
  let sessionId = "wda-shot-1";
  let currentShot = portraitJpeg;
  let currentPoints = { width: 414, height: 896 };

  const mockWda = await startMockUsbmuxWda(sockPath, udid, ({ method, path }) => {
    if (method === "GET" && path === "/status") {
      return { sessionId, value: { ready: true } };
    }
    if (method === "GET" && path === "/screenshot") {
      return { value: currentShot.toString("base64") };
    }
    if (method === "GET" && path === `/session/${sessionId}/window/size`) {
      return { value: currentPoints };
    }
    throw new Error(`Unexpected WDA call: ${method} ${path}`);
  });

  process.env.AGENT_PHONE_USBMUX_SOCKET = sockPath;
  const windowSizeCalls = () => mockWda.wdaCalls.filter((c) => c.path.endsWith("/window/size"));

  try {
    // 1. First CLI invocation fetches /window/size and populates the cache.
    const shot1 = join(cache, "shot1.jpg");
    const p1 = new IPhone(udid, true);
    try {
      expect(await p1.drive("screenshot", [shot1], undefined, beforeInput)).toEqual({
        path: shot1,
        bytes: portraitJpeg.length,
        points: { width: 414, height: 896 },
      });
    } finally {
      await p1.close();
    }
    expect(windowSizeCalls()).toHaveLength(1);

    // 2. Second IPhone instance with same sessionId & pixel dims skips /window/size completely.
    const shot2 = join(cache, "shot2.jpg");
    const p2 = new IPhone(udid, true);
    try {
      expect(await p2.drive("screenshot", [shot2], undefined, beforeInput)).toEqual({
        path: shot2,
        bytes: portraitJpeg.length,
        points: { width: 414, height: 896 },
      });
    } finally {
      await p2.close();
    }
    expect(windowSizeCalls()).toHaveLength(1);

    // 3. Screen rotation changes pixel dimensions -> cache misses and re-fetches /window/size.
    currentShot = landscapeJpeg;
    currentPoints = { width: 896, height: 414 };
    const shot3 = join(cache, "shot3.jpg");
    const p3 = new IPhone(udid, true);
    try {
      expect(await p3.drive("screenshot", [shot3], undefined, beforeInput)).toEqual({
        path: shot3,
        bytes: landscapeJpeg.length,
        points: { width: 896, height: 414 },
      });
    } finally {
      await p3.close();
    }
    expect(windowSizeCalls()).toHaveLength(2);

    // 4. Subsequent landscape call hits the updated cache.
    const shot4 = join(cache, "shot4.jpg");
    const p4 = new IPhone(udid, true);
    try {
      expect(await p4.drive("screenshot", [shot4], undefined, beforeInput)).toEqual({
        path: shot4,
        bytes: landscapeJpeg.length,
        points: { width: 896, height: 414 },
      });
    } finally {
      await p4.close();
    }
    expect(windowSizeCalls()).toHaveLength(2);

    // 5. New WDA sessionId invalidates the cache even with identical pixel dimensions.
    sessionId = "wda-shot-2";
    const shot5 = join(cache, "shot5.jpg");
    const p5 = new IPhone(udid, true);
    try {
      expect(await p5.drive("screenshot", [shot5], undefined, beforeInput)).toEqual({
        path: shot5,
        bytes: landscapeJpeg.length,
        points: { width: 896, height: 414 },
      });
    } finally {
      await p5.close();
    }
    expect(windowSizeCalls()).toHaveLength(3);
  } finally {
    await mockWda.stop();
  }
});

test("direct WDA screenshot grabs native JPEG over usbmuxd MJPEG without hitting GET /screenshot, and falls back cleanly", async () => {
  const udid = "00008110-0012345678900024";
  const { mjpegServerPort } = await allocateIosPorts(udid);
  const mjpegFrame = makeJpegWithDimensions(828, 1792);
  const fallbackFrame = makeJpegWithDimensions(640, 1136);

  const mjpegTcp = createServer((conn) => {
    conn.once("data", () => {
      conn.write(
        Buffer.concat([
          Buffer.from(
            "HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=BoundaryString\r\n\r\n",
          ),
          Buffer.from(
            `--BoundaryString\r\nContent-Type: image/jpeg\r\nContent-Length: ${mjpegFrame.length}\r\n\r\n`,
          ),
          mjpegFrame,
          Buffer.from("\r\n"),
        ]),
      );
    });
  });
  await new Promise<void>((resolve) => mjpegTcp.listen(0, "127.0.0.1", resolve));
  const mjpegAddr = mjpegTcp.address();
  if (!mjpegAddr || typeof mjpegAddr === "string") throw new Error("unexpected address");

  const sockMjpeg = join(cache, "usbmuxd-mjpeg");
  const mockWithMjpeg = await startMockUsbmuxWda(
    sockMjpeg,
    udid,
    ({ method, path }) => {
      if (method === "GET" && path === "/status") {
        return { sessionId: "wda-mjpeg-1", value: { ready: true } };
      }
      if (method === "GET" && path === "/session/wda-mjpeg-1/window/size") {
        return { value: { width: 414, height: 896 } };
      }
      if (method === "GET" && path === "/screenshot") {
        return { value: fallbackFrame.toString("base64") };
      }
      throw new Error(`Unexpected WDA call: ${method} ${path}`);
    },
    { mjpegRoutes: { [mjpegServerPort]: mjpegAddr.port } },
  );

  try {
    process.env.AGENT_PHONE_USBMUX_SOCKET = sockMjpeg;
    const p1 = new IPhone(udid, true);
    const shot1 = join(cache, "mjpeg1.jpg");
    try {
      expect(await p1.drive("screenshot", [shot1], undefined, beforeInput)).toEqual({
        path: shot1,
        bytes: mjpegFrame.length,
        points: { width: 414, height: 896 },
      });
      expect(await readFile(shot1)).toEqual(mjpegFrame);
    } finally {
      await p1.close();
    }
    expect(mockWithMjpeg.wdaCalls.some((c) => c.path === "/screenshot")).toBe(false);
    expect(mockWithMjpeg.connectPorts).toContain(mjpegServerPort);

    // Second screenshot hits both MJPEG and screen cache (zero /screenshot and zero extra /window/size).
    const p2 = new IPhone(udid, true);
    const shot2 = join(cache, "mjpeg2.jpg");
    try {
      expect(await p2.drive("screenshot", [shot2], undefined, beforeInput)).toEqual({
        path: shot2,
        bytes: mjpegFrame.length,
        points: { width: 414, height: 896 },
      });
    } finally {
      await p2.close();
    }
    expect(mockWithMjpeg.wdaCalls.filter((c) => c.path.endsWith("/window/size"))).toHaveLength(1);
    expect(mockWithMjpeg.wdaCalls.some((c) => c.path === "/screenshot")).toBe(false);

    // AGENT_PHONE_IOS_MJPEG=0 bypasses MJPEG and uses GET /screenshot directly.
    process.env.AGENT_PHONE_IOS_MJPEG = "0";
    const p3 = new IPhone(udid, true);
    const shot3 = join(cache, "mjpeg-disabled.jpg");
    try {
      expect(await p3.drive("screenshot", [shot3], undefined, beforeInput)).toEqual({
        path: shot3,
        bytes: fallbackFrame.length,
        points: { width: 414, height: 896 },
      });
      expect(await readFile(shot3)).toEqual(fallbackFrame);
    } finally {
      await p3.close();
    }
    expect(mockWithMjpeg.wdaCalls.filter((c) => c.path === "/screenshot")).toHaveLength(1);
    delete process.env.AGENT_PHONE_IOS_MJPEG;

    // When MJPEG port is refused on usbmuxd, screenshot falls back seamlessly to GET /screenshot.
    const sockNoMjpeg = join(cache, "usbmuxd-no-mjpeg");
    const mockNoMjpeg = await startMockUsbmuxWda(sockNoMjpeg, udid, ({ method, path }) => {
      if (method === "GET" && path === "/status") {
        return { sessionId: "wda-mjpeg-fb", value: { ready: true } };
      }
      if (method === "GET" && path === "/session/wda-mjpeg-fb/window/size") {
        return { value: { width: 414, height: 896 } };
      }
      if (method === "GET" && path === "/screenshot") {
        return { value: fallbackFrame.toString("base64") };
      }
      throw new Error(`Unexpected WDA call: ${method} ${path}`);
    });
    try {
      process.env.AGENT_PHONE_USBMUX_SOCKET = sockNoMjpeg;
      const p4 = new IPhone(udid, true);
      const shot4 = join(cache, "mjpeg-fallback.jpg");
      try {
        expect(await p4.drive("screenshot", [shot4], undefined, beforeInput)).toEqual({
          path: shot4,
          bytes: fallbackFrame.length,
          points: { width: 414, height: 896 },
        });
        expect(await readFile(shot4)).toEqual(fallbackFrame);
      } finally {
        await p4.close();
      }
      expect(mockNoMjpeg.connectPorts).toEqual([8100, mjpegServerPort, 9100]);
      expect(mockNoMjpeg.wdaCalls.filter((c) => c.path === "/screenshot")).toHaveLength(1);
    } finally {
      await mockNoMjpeg.stop();
    }
  } finally {
    await mockWithMjpeg.stop();
    await new Promise<void>((resolve) => mjpegTcp.close(() => resolve()));
  }
});

test("physical CLI key, selector tap, coordinate tap, and swipe use IndigoHID when available and fall back to WDA", async () => {
  const udid = "00008110-00123456789000H9";
  const sockPath = join(cache, "usbmuxd-cli-hid");
  process.env.AGENT_PHONE_USBMUX_SOCKET = sockPath;
  process.env.AGENT_PHONE_IOS_HID = "1";

  const hidActions: Array<Record<string, unknown>> = [];
  let failHidConnect = false;
  const hidConnectSpy = spyOn(iosHid, "connect").mockImplementation(async () => {
    if (failHidConnect) throw new Error("hid_unavailable");
    const mockClient: IosHidClient = {
      endpoint: { host: "::1", rsdPort: 58783, indigoPort: 58901 },
      isOpen: true,
      sendDigitizer() {},
      sendButton() {},
      async tap(normalizedX, normalizedY, holdMs) {
        hidActions.push({ kind: "tap", x: normalizedX, y: normalizedY, holdMs });
      },
      async drag(startX, startY, endX, endY, options) {
        hidActions.push({
          kind: "drag",
          startX,
          startY,
          endX,
          endY,
          steps: options?.steps,
          durationMs: options?.durationMs,
        });
      },
      async pressButton() {},
      async pressHome() {
        hidActions.push({ kind: "button", name: "home" });
      },
      async pressAppSwitcher() {
        hidActions.push({ kind: "button", name: "appSwitcher" });
      },
      async pressVolumeUp() {
        hidActions.push({ kind: "button", name: "volumeUp" });
      },
      async pressVolumeDown() {
        hidActions.push({ kind: "button", name: "volumeDown" });
      },
      async pressLock() {
        hidActions.push({ kind: "button", name: "lock" });
      },
      async flushAndClose(drainMs) {
        hidActions.push({ kind: "flushAndClose", drainMs });
      },
      close() {},
    };
    return mockClient;
  });

  const mockMux = await startMockUsbmuxWda(sockPath, udid, ({ method, path }) => {
    if (method === "GET" && path === "/status") {
      return { sessionId: "cli-hid-1", value: { ready: true } };
    }
    if (method === "GET" && path === "/source?format=xml&excluded_attributes=visible") {
      return {
        value:
          '<XCUIElementTypeApplication x="0" y="0" width="400" height="800"><XCUIElementTypeButton label="Settings" name="settings" enabled="true" hittable="true" x="100" y="200" width="200" height="100" /></XCUIElementTypeApplication>',
      };
    }
    return { value: null };
  });

  try {
    const firstPhone = new IPhone(udid, true);
    try {
      await firstPhone.drive("key", ["HOME"], undefined, beforeInput);
      expect(mockMux.wdaCalls).toHaveLength(0);
    } finally {
      await firstPhone.close();
    }

    const secondPhone = new IPhone(udid, true);
    try {
      const control = await secondPhone.drive("tap", [], { text: "Settings" }, beforeInput);
      expect(control).toMatchObject({ text: "Settings", center: [200, 250] });
    } finally {
      await secondPhone.close();
    }
    expect(mockMux.wdaCalls.some((call) => call.path.endsWith("/actions"))).toBe(false);

    const wdaCallsBeforeCoords = mockMux.wdaCalls.length;
    const thirdPhone = new IPhone(udid, true);
    try {
      await thirdPhone.drive("tap", ["100", "400"], undefined, beforeInput);
      await thirdPhone.drive("swipe", ["100", "600", "100", "200"], undefined, beforeInput);
    } finally {
      await thirdPhone.close();
    }
    expect(mockMux.wdaCalls.length).toBe(wdaCallsBeforeCoords);

    expect(hidActions).toEqual([
      { kind: "button", name: "home" },
      { kind: "flushAndClose", drainMs: 60 },
      { kind: "tap", x: 0.5, y: 250 / 800, holdMs: 80 },
      { kind: "flushAndClose", drainMs: 60 },
      { kind: "tap", x: 0.25, y: 0.5, holdMs: 80 },
      {
        kind: "drag",
        startX: 0.25,
        startY: 0.75,
        endX: 0.25,
        endY: 0.25,
        steps: 12,
        durationMs: 250,
      },
      { kind: "flushAndClose", drainMs: 60 },
    ]);
    expect(hidConnectSpy).toHaveBeenCalledTimes(3);

    failHidConnect = true;
    const fallbackPhone = new IPhone(udid, true);
    try {
      await fallbackPhone.drive("key", ["HOME"], undefined, beforeInput);
      await fallbackPhone.drive("tap", ["100", "400"], undefined, beforeInput);
    } finally {
      await fallbackPhone.close();
    }
    expect(mockMux.wdaCalls.some((call) => call.path === "/wda/homescreen")).toBe(true);
    expect(mockMux.wdaCalls.some((call) => call.path === "/session/cli-hid-1/actions")).toBe(true);
  } finally {
    hidConnectSpy.mockRestore();
    await mockMux.stop();
  }
});

test("physical CLI open, screenshot, tap X Y, swipe, and key run 100% zero-WDA via CoreDevice and fall back to WDA on failure", async () => {
  const udid = "00008110-00123456789000Z0";
  const missingUsbmuxSocket = join(cache, "missing-usbmuxd");
  process.env.AGENT_PHONE_USBMUX_SOCKET = missingUsbmuxSocket;
  process.env.AGENT_PHONE_APPIUM_URL = "http://127.0.0.1:1";
  process.env.AGENT_PHONE_IOS_DIRECT = "1";
  process.env.AGENT_PHONE_IOS_HID = "1";
  process.env.AGENT_PHONE_IOS_AUTOSTART = "0";

  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVQI12P8z8DAwMDAxMDAwMDAAAANHQEDK+mmyAAAAABJRU5ErkJggg==",
    "base64",
  );
  const launched: Array<{ udid: string; bundleId: string; fresh?: boolean }> = [];
  const hidActions: Array<Record<string, unknown>> = [];
  let failLaunch = false;
  let failCapture = false;
  let failDisplayInfo = false;
  let displayInfoCalls = 0;

  const launchSpy = spyOn(iosHid, "launchApp").mockImplementation(
    async (targetUdid, bundleId, options) => {
      if (failLaunch) throw new Error("coredevice_launch_unavailable");
      launched.push({ udid: targetUdid, bundleId, fresh: options?.fresh });
    },
  );
  const captureSpy = spyOn(iosHid, "captureScreenshot").mockImplementation(async () => {
    if (failCapture) throw new Error("coredevice_capture_unavailable");
    return new Uint8Array(tinyPng);
  });
  const displaySpy = spyOn(iosHid, "getDisplayInfo").mockImplementation(async () => {
    displayInfoCalls += 1;
    if (failDisplayInfo) throw new Error("coredevice_displayinfo_unavailable");
    return {
      nativeWidth: 828,
      nativeHeight: 1792,
      width: 414,
      height: 896,
      pointScale: 2,
      screenOn: true,
    };
  });
  const hidConnectSpy = spyOn(iosHid, "connect").mockImplementation(async () => {
    const mockClient: IosHidClient = {
      endpoint: { host: "::1", rsdPort: 58783, indigoPort: 58901 },
      isOpen: true,
      sendDigitizer() {},
      sendButton() {},
      async tap(normalizedX, normalizedY, holdMs) {
        hidActions.push({ kind: "tap", x: normalizedX, y: normalizedY, holdMs });
      },
      async drag(startX, startY, endX, endY, options) {
        hidActions.push({
          kind: "drag",
          startX,
          startY,
          endX,
          endY,
          steps: options?.steps,
          durationMs: options?.durationMs,
        });
      },
      async pressButton() {},
      async pressHome() {
        hidActions.push({ kind: "button", name: "home" });
      },
      async pressAppSwitcher() {
        hidActions.push({ kind: "button", name: "appSwitcher" });
      },
      async pressVolumeUp() {
        hidActions.push({ kind: "button", name: "volumeUp" });
      },
      async pressVolumeDown() {
        hidActions.push({ kind: "button", name: "volumeDown" });
      },
      async pressLock() {
        hidActions.push({ kind: "button", name: "lock" });
      },
      async flushAndClose(drainMs) {
        hidActions.push({ kind: "flushAndClose", drainMs });
      },
      close() {},
    };
    return mockClient;
  });

  try {
    const coordPhone = new IPhone(udid, true);
    try {
      await coordPhone.drive("tap", ["207", "448"], undefined, beforeInput);
      await coordPhone.drive("swipe", ["100", "600", "100", "200"], undefined, beforeInput);
      await coordPhone.drive("key", ["HOME"], undefined, beforeInput);
      await coordPhone.drive("key", ["LOCK"], undefined, beforeInput);
    } finally {
      await coordPhone.close();
    }
    expect(displayInfoCalls).toBe(1);
    expect(hidConnectSpy).toHaveBeenCalledTimes(1);
    expect(hidActions).toEqual([
      { kind: "tap", x: 0.5, y: 0.5, holdMs: 80 },
      {
        kind: "drag",
        startX: 100 / 414,
        startY: 600 / 896,
        endX: 100 / 414,
        endY: 200 / 896,
        steps: 12,
        durationMs: 250,
      },
      { kind: "button", name: "home" },
      { kind: "button", name: "lock" },
      { kind: "flushAndClose", drainMs: 60 },
    ]);

    const openPhone = new IPhone(udid, true);
    try {
      expect(
        await openPhone.drive("open", ["com.apple.Preferences"], undefined, beforeInput),
      ).toBeNull();
      expect(
        await openPhone.drive("open", ["com.apple.mobilesafari"], undefined, beforeInput, {
          fresh: true,
        }),
      ).toBeNull();
    } finally {
      await openPhone.close();
    }
    expect(launched).toEqual([
      { udid, bundleId: "com.apple.Preferences", fresh: undefined },
      { udid, bundleId: "com.apple.mobilesafari", fresh: true },
    ]);

    const shotPath = join(cache, "coredevice-shot.jpg");
    const shotPhone = new IPhone(udid, true);
    try {
      const shot = (await shotPhone.drive("screenshot", [shotPath], undefined, beforeInput)) as {
        path: string;
        bytes: number;
        points: { width: number; height: number };
      };
      expect(shot.path).toBe(shotPath);
      expect(shot.points).toEqual({ width: 414, height: 896 });
      const written = await readFile(shotPath);
      expect(written.length).toBe(shot.bytes);
      expect(written[0]).toBe(0xff);
      expect(written[1]).toBe(0xd8);
    } finally {
      await shotPhone.close();
    }

    failLaunch = true;
    failCapture = true;
    failDisplayInfo = true;
    const fallbackJpeg = makeJpegWithDimensions(828, 1792);
    const sockPath = join(cache, "usbmuxd-zero-wda-fallback");
    const mockMux = await startMockUsbmuxWda(sockPath, udid, ({ method, path }) => {
      if (method === "GET" && path === "/status") {
        return { sessionId: "wda-fb-1", value: { ready: true } };
      }
      if (method === "GET" && path === "/screenshot") {
        return { value: fallbackJpeg.toString("base64") };
      }
      if (method === "GET" && path === "/session/wda-fb-1/window/size") {
        return { value: { width: 414, height: 896 } };
      }
      return { value: null };
    });
    try {
      process.env.AGENT_PHONE_USBMUX_SOCKET = sockPath;
      process.env.AGENT_PHONE_IOS_MJPEG = "0";
      const fallbackPhone = new IPhone(udid, true);
      const fallbackShotPath = join(cache, "wda-fallback-shot.jpg");
      try {
        await fallbackPhone.drive("open", ["com.apple.Preferences"], undefined, beforeInput, {
          fresh: true,
        });
        const shot = await fallbackPhone.drive(
          "screenshot",
          [fallbackShotPath],
          undefined,
          beforeInput,
        );
        expect(shot).toEqual({
          path: fallbackShotPath,
          bytes: fallbackJpeg.length,
          points: { width: 414, height: 896 },
        });
      } finally {
        await fallbackPhone.close();
      }
      expect(
        mockMux.wdaCalls.some((call) => call.path === "/session/wda-fb-1/wda/apps/terminate"),
      ).toBe(true);
      expect(
        mockMux.wdaCalls.some((call) => call.path === "/session/wda-fb-1/wda/apps/launch"),
      ).toBe(true);
      expect(mockMux.wdaCalls.some((call) => call.path === "/screenshot")).toBe(true);
    } finally {
      await mockMux.stop();
    }
  } finally {
    launchSpy.mockRestore();
    captureSpy.mockRestore();
    displaySpy.mockRestore();
    hidConnectSpy.mockRestore();
  }
});

function frameRsdPlist(xml: string): Uint8Array {
  const body = new TextEncoder().encode(xml);
  const out = new Uint8Array(4 + body.byteLength);
  new DataView(out.buffer).setUint32(0, body.byteLength, false);
  out.set(body, 4);
  return out;
}

async function startMockAxAuditServer(
  getFocuses: (connectionIndex: number) => Array<Record<string, unknown>>,
): Promise<{ port: number; connections: number; stop: () => Promise<void> }> {
  let connections = 0;
  const sockets = new Set<import("node:net").Socket>();

  const srv = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const connIdx = connections++;
    const focuses = getFocuses(connIdx);
    const reader = new DtxFrameReader();
    let rsdDone = false;
    let rsdBuf: Uint8Array = new Uint8Array(0);
    let focusIndex = -1;
    let serverMessageId = 100;

    const handleDtx = (bytes: Uint8Array) => {
      for (const msg of reader.push(bytes)) {
        if (msg.msgType === DTX_MSG_OK || msg.conversationIndex >= 1) continue;
        if (msg.msgType !== DTX_MSG_DISPATCH || !msg.selector) continue;
        if (msg.selector === "deviceSetAppMonitoringEnabled:") {
          socket.write(
            encodeDtxDispatch(
              serverMessageId++,
              0,
              "deviceFrontmostAppPidDidUpdate:frontmostAppPid:",
              [{ ObjectType: "passthrough", Value: "com.apple.Preferences" }, 101],
              false,
            ),
          );
          continue;
        }
        if (msg.selector === "deviceInspectorMoveWithOptions:") {
          if (focuses.length === 0) continue;
          focusIndex = (focusIndex + 1) % focuses.length;
          socket.write(
            encodeDtxDispatch(
              serverMessageId++,
              0,
              "hostInspectorCurrentElementChanged:",
              [focuses[focusIndex]],
              false,
            ),
          );
          continue;
        }
        if (msg.expectsReply) {
          socket.write(
            encodeDtxMessage({
              identifier: msg.identifier,
              conversationIndex: 1,
              channelCode: msg.channelCode,
              msgType: DTX_MSG_OK,
            }),
          );
        }
      }
    };

    socket.on("data", (chunk: Buffer) => {
      const incoming = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (!rsdDone) {
        const merged = new Uint8Array(rsdBuf.byteLength + incoming.byteLength);
        merged.set(rsdBuf, 0);
        merged.set(incoming, rsdBuf.byteLength);
        rsdBuf = merged;
        if (rsdBuf.byteLength < 4) return;
        const len = new DataView(rsdBuf.buffer, rsdBuf.byteOffset, rsdBuf.byteLength).getUint32(
          0,
          false,
        );
        if (rsdBuf.byteLength < 4 + len) return;
        const trailing = rsdBuf.subarray(4 + len);
        rsdDone = true;

        const rsdAck = frameRsdPlist(
          '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>MessageType</key><string>RSDCheckin</string></dict></plist>',
        );
        const startAck = frameRsdPlist(
          '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>MessageType</key><string>StartService</string></dict></plist>',
        );
        const caps = encodeDtxDispatch(
          serverMessageId++,
          0,
          "_notifyOfPublishedCapabilities:",
          [{ "com.apple.private.DTXConnection": 1 }],
          true,
        );
        const apiVersion = encodeDtxDispatch(serverMessageId++, 0, "hostApiVersion", [], true);
        const parts = [rsdAck, startAck, caps, apiVersion];
        const totalBytes = parts.reduce((sum, part) => sum + part.byteLength, 0);
        const combined = new Uint8Array(totalBytes);
        let offset = 0;
        for (const part of parts) {
          combined.set(part, offset);
          offset += part.byteLength;
        }
        socket.write(combined);
        if (trailing.byteLength > 0) handleDtx(trailing);
        return;
      }
      handleDtx(incoming);
    });
  });

  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      srv.off("error", reject);
      resolve();
    });
  });
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected address");
  return {
    port: addr.port,
    get connections() {
      return connections;
    },
    stop: async () => {
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    },
  };
}

test("IPhone reuses persistent HID client across commands, reconnects if closed, and closes safely", async () => {
  const udid = "00008110-00123456789000H1";
  process.env.AGENT_PHONE_USBMUX_SOCKET = join(cache, "missing-usbmuxd");
  process.env.AGENT_PHONE_IOS_HID = "1";
  process.env.AGENT_PHONE_IOS_AUTOSTART = "0";

  let openState = true;
  let connectCount = 0;
  const events: string[] = [];

  const displaySpy = spyOn(iosHid, "getDisplayInfo").mockResolvedValue({
    nativeWidth: 828,
    nativeHeight: 1792,
    width: 414,
    height: 896,
    pointScale: 2,
    screenOn: true,
  });
  const connectSpy = spyOn(iosHid, "connect").mockImplementation(async () => {
    const id = ++connectCount;
    openState = true;
    events.push(`connect:${id}`);
    const client: IosHidClient = {
      endpoint: { host: "::1", rsdPort: 58783, indigoPort: 58901 },
      get isOpen() {
        return openState;
      },
      sendDigitizer() {},
      sendButton() {},
      async tap(x, y, holdMs) {
        events.push(`tap:${id}:${x}:${y}:${holdMs}`);
      },
      async drag() {
        events.push(`drag:${id}`);
      },
      async pressButton() {},
      async pressHome() {
        events.push(`home:${id}`);
      },
      async pressAppSwitcher() {},
      async pressVolumeUp() {},
      async pressVolumeDown() {},
      async pressLock() {},
      async flushAndClose(drainMs) {
        openState = false;
        events.push(`flush:${id}:${drainMs}`);
      },
      close() {
        openState = false;
        events.push(`close:${id}`);
      },
    };
    return client;
  });

  try {
    const p = new IPhone(udid, true);
    await p.drive("tap", ["207", "448"], undefined, beforeInput);
    await p.drive("key", ["HOME"], undefined, beforeInput);
    openState = false;
    await p.drive("tap", ["207", "448"], undefined, beforeInput);
    await p.close();
    await p.close();

    expect(connectCount).toBe(2);
    expect(events).toEqual([
      "connect:1",
      "tap:1:0.5:0.5:80",
      "home:1",
      "connect:2",
      "tap:2:0.5:0.5:80",
      "flush:2:60",
    ]);
  } finally {
    displaySpy.mockRestore();
    connectSpy.mockRestore();
  }
});

test("Zero-WDA state uses getLockState and getDisplayInfo without Appium, and locked phone throws device_locked", async () => {
  const udid = "00008110-00123456789000L1";
  process.env.AGENT_PHONE_USBMUX_SOCKET = join(cache, "missing-usbmuxd");
  process.env.AGENT_PHONE_APPIUM_URL = "http://127.0.0.1:1";
  process.env.AGENT_PHONE_IOS_DIRECT = "1";
  process.env.AGENT_PHONE_IOS_HID = "1";
  process.env.AGENT_PHONE_IOS_AUTOSTART = "0";

  let lockReply:
    | { locked: boolean; passcodeRequired: boolean; unlockedSinceBoot: boolean | null }
    | Error = {
    locked: false,
    passcodeRequired: false,
    unlockedSinceBoot: true,
  };
  let displayReply:
    | {
        nativeWidth: number;
        nativeHeight: number;
        width: number;
        height: number;
        pointScale: number;
        screenOn: boolean | null;
      }
    | Error = {
    nativeWidth: 828,
    nativeHeight: 1792,
    width: 414,
    height: 896,
    pointScale: 2,
    screenOn: true,
  };

  const lockSpy = spyOn(iosHid, "getLockState").mockImplementation(async () => {
    if (lockReply instanceof Error) throw lockReply;
    return lockReply;
  });
  const displaySpy = spyOn(iosHid, "getDisplayInfo").mockImplementation(async () => {
    if (displayReply instanceof Error) throw displayReply;
    return displayReply;
  });
  const resolveSpy = spyOn(iosHid, "resolveEndpoint").mockRejectedValue(
    new Error("no_ax_endpoint"),
  );

  try {
    const p1 = new IPhone(udid, true);
    try {
      expect(await p1.drive("state", [], undefined, beforeInput)).toEqual({
        screenOn: true,
        locked: false,
        app: null,
        keyboard: false,
      });

      displayReply = new Error("display_unavailable");
      lockReply = { locked: true, passcodeRequired: true, unlockedSinceBoot: true };
      expect(await p1.drive("state", [], undefined, beforeInput)).toEqual({
        screenOn: null,
        locked: true,
        app: null,
        keyboard: false,
      });

      await expect(p1.drive("ui", [], undefined, beforeInput)).rejects.toThrow(
        "device_locked: Unlock the iPhone before sending input.",
      );
      await expect(p1.drive("wait", [], { text: "Settings" }, beforeInput)).rejects.toThrow(
        "device_locked: Unlock the iPhone before sending input.",
      );
      await expect(p1.drive("set-text", ["hello"], undefined, beforeInput)).rejects.toThrow(
        "device_locked: Unlock the iPhone before sending input.",
      );
    } finally {
      await p1.close();
    }
  } finally {
    lockSpy.mockRestore();
    displaySpy.mockRestore();
    resolveSpy.mockRestore();
  }
});

test("Zero-WDA ui, find, wait, and selector tap run over CoreDevice AXAuditDaemon DTX server", async () => {
  const udid = "00008110-00123456789000A1";
  process.env.AGENT_PHONE_USBMUX_SOCKET = join(cache, "missing-usbmuxd");
  process.env.AGENT_PHONE_APPIUM_URL = "http://127.0.0.1:1";
  process.env.AGENT_PHONE_IOS_DIRECT = "1";
  process.env.AGENT_PHONE_IOS_HID = "1";
  process.env.AGENT_PHONE_IOS_AUTOSTART = "0";

  const pe1 = new Uint8Array([1, 2, 3, 4]);
  const pe2 = new Uint8Array([5, 6, 7, 8]);
  const initialFocuses = [
    {
      ObjectType: "AXAuditInspectorFocus_v1",
      Value: {
        CaptionTextValue_v1: "Loading, Static text",
        SpokenDescriptionValue_v1: "Loading screen",
        ElementValue_v1: {
          ObjectType: "AXAuditElement_v1",
          Value: { PlatformElementValue_v1: pe1, AccessibilityIdentifier_v1: "loading_lbl" },
        },
        Frame: "{{20, 40}, {200, 30}}",
      },
    },
  ];
  const readyFocuses = [
    {
      ObjectType: "AXAuditInspectorFocus_v1",
      Value: {
        CaptionTextValue_v1: "Sign In, Button",
        SpokenDescriptionValue_v1: "Sign In to account",
        ElementValue_v1: {
          ObjectType: "AXAuditElement_v1",
          Value: { PlatformElementValue_v1: pe1, AccessibilityIdentifier_v1: "sign_in_btn" },
        },
        Frame: "{{100, 200}, {200, 100}}",
        Traits: ["Button"],
      },
    },
    {
      ObjectType: "AXAuditInspectorFocus_v1",
      Value: {
        CaptionTextValue_v1: "Settings, Heading",
        SpokenDescriptionValue_v1: "Settings header",
        ElementValue_v1: {
          ObjectType: "AXAuditElement_v1",
          Value: { PlatformElementValue_v1: pe2, AccessibilityIdentifier_v1: "settings_hdr" },
        },
        Frame: "{{0, 44}, {400, 40}}",
        Traits: ["Header"],
      },
    },
    {
      ObjectType: "AXAuditInspectorFocus_v1",
      Value: {
        CaptionTextValue_v1: "Share, Button",
        SpokenDescriptionValue_v1: "Share, Button",
        ElementValue_v1: {
          ObjectType: "AXAuditElement_v1",
          Value: {
            PlatformElementValue_v1: new Uint8Array([9, 10, 11, 12]),
            AccessibilityIdentifier_v1: "share_no_bounds",
          },
        },
      },
    },
  ];

  const axServer = await startMockAxAuditServer((connIdx) =>
    connIdx === 0 ? initialFocuses : readyFocuses,
  );

  let resolveCalls = 0;
  const tapCalls: Array<{ x: number; y: number; holdMs?: number }> = [];
  const lockSpy = spyOn(iosHid, "getLockState").mockResolvedValue({
    locked: false,
    passcodeRequired: false,
    unlockedSinceBoot: true,
  });
  const resolveSpy = spyOn(iosHid, "resolveEndpoint").mockImplementation(async (_u, options) => {
    resolveCalls += 1;
    if (!options?.forceRefresh && resolveCalls === 1) {
      return { host: "127.0.0.1", rsdPort: 58783, indigoPort: 58901 };
    }
    return { host: "127.0.0.1", rsdPort: 58783, indigoPort: 58901, axAuditPort: axServer.port };
  });
  const displaySpy = spyOn(iosHid, "getDisplayInfo").mockResolvedValue({
    nativeWidth: 800,
    nativeHeight: 1600,
    width: 400,
    height: 800,
    pointScale: 2,
    screenOn: true,
  });
  const hidConnectSpy = spyOn(iosHid, "connect").mockResolvedValue({
    endpoint: { host: "127.0.0.1", rsdPort: 58783, indigoPort: 58901, axAuditPort: axServer.port },
    isOpen: true,
    sendDigitizer() {},
    sendButton() {},
    async tap(x, y, holdMs) {
      tapCalls.push({ x, y, holdMs });
    },
    async drag() {},
    async pressButton() {},
    async pressHome() {},
    async pressAppSwitcher() {},
    async pressVolumeUp() {},
    async pressVolumeDown() {},
    async pressLock() {},
    async flushAndClose() {},
    close() {},
  });

  try {
    const p = new IPhone(udid, true);
    try {
      const waited = (await p.drive("wait", [], { id: "sign_in_btn" }, beforeInput)) as {
        ms: number;
      };
      expect(waited.ms).toBeGreaterThanOrEqual(0);
      expect(resolveCalls).toBe(2);
      expect(axServer.connections).toBe(2);

      const snap = (await p.drive("ui", [], undefined, beforeInput)) as { elements: UiControl[] };
      expect(snap.elements).toEqual([
        {
          text: "Sign In",
          desc: "Sign In to account",
          id: "sign_in_btn",
          center: [200, 250],
          clickable: true,
          focused: false,
        },
        {
          text: "Settings",
          desc: "Settings header",
          id: "settings_hdr",
          center: [200, 64],
          clickable: false,
          focused: false,
        },
        {
          text: "Share",
          desc: "Share, Button",
          id: "share_no_bounds",
          center: [0, 0],
          clickable: true,
          focused: false,
        },
      ]);

      expect(await p.drive("find", [], { text: "Sign In" }, beforeInput)).toMatchObject({
        id: "sign_in_btn",
      });
      expect(await p.drive("find", [], { text: "Sign In to account" }, beforeInput)).toMatchObject({
        id: "sign_in_btn",
      });
      await expect(p.drive("find", [], { text: "Missing" }, beforeInput)).rejects.toMatchObject({
        message: "not_found",
        matches: 0,
      });

      const tapped = await p.drive("tap", [], { id: "sign_in_btn" }, beforeInput);
      expect(tapped).toMatchObject({ id: "sign_in_btn", center: [200, 250] });
      expect(tapCalls).toEqual([{ x: 0.5, y: 250 / 800, holdMs: 80 }]);

      await expect(p.drive("tap", [], { id: "share_no_bounds" }, beforeInput)).rejects.toThrow(
        "omitted frame bounds",
      );
      expect(tapCalls).toHaveLength(1);
    } finally {
      await p.close();
    }
  } finally {
    lockSpy.mockRestore();
    resolveSpy.mockRestore();
    displaySpy.mockRestore();
    hidConnectSpy.mockRestore();
    await axServer.stop();
  }
});

test("Zero-WDA paste and open URL / --url route through CoreDevice PasteboardService and AppService", async () => {
  const udid = "00008110-00123456789000P1";
  process.env.AGENT_PHONE_USBMUX_SOCKET = join(cache, "missing-usbmuxd");
  process.env.AGENT_PHONE_APPIUM_URL = "http://127.0.0.1:1";
  process.env.AGENT_PHONE_IOS_HID = "1";
  process.env.AGENT_PHONE_IOS_AUTOSTART = "0";

  const pasted: Array<{ udid: string; text: string }> = [];
  const launched: Array<{ udid: string; bundleId: string; fresh?: boolean; url?: string }> = [];

  const pasteSpy = spyOn(iosHid, "setPasteboardText").mockImplementation(async (u, text) => {
    pasted.push({ udid: u, text });
  });
  const launchSpy = spyOn(iosHid, "launchApp").mockImplementation(async (u, bundleId, options) => {
    launched.push({ udid: u, bundleId, fresh: options?.fresh, url: options?.url });
  });

  try {
    const p = new IPhone(udid, true);
    try {
      const res = await p.drive("paste", ["Café 🌅"], undefined, beforeInput);
      expect(res).toEqual({ bytes: Buffer.byteLength("Café 🌅", "utf8") });
      expect(pasted).toEqual([{ udid, text: "Café 🌅" }]);

      await p.drive("open", ["https://example.com/hello?x=1"], undefined, beforeInput);
      await p.drive("open", ["com.reddit.Reddit"], undefined, beforeInput, {
        fresh: true,
        url: "https://reddit.com/r/ios",
      });
      expect(launched).toEqual([
        {
          udid,
          bundleId: "com.apple.mobilesafari",
          fresh: undefined,
          url: "https://example.com/hello?x=1",
        },
        {
          udid,
          bundleId: "com.reddit.Reddit",
          fresh: true,
          url: "https://reddit.com/r/ios",
        },
      ]);

      await expect(p.drive("open", ["https://"], undefined, beforeInput)).rejects.toThrow(
        "invalid_url",
      );
      await expect(
        p.drive("open", ["com.reddit.Reddit"], undefined, beforeInput, {
          url: "ftp://example.com",
        }),
      ).rejects.toThrow("invalid_url");
    } finally {
      await p.close();
    }

    const sim = new IPhone("sim-paste", false);
    try {
      await expect(sim.drive("paste", ["hello"], undefined, beforeInput)).rejects.toThrow(
        "paste_requires_coredevice",
      );
    } finally {
      await sim.close();
    }
  } finally {
    pasteSpy.mockRestore();
    launchSpy.mockRestore();
  }
});

test("AGENT_PHONE_IOS_TAP_MS configures HID hold duration and .png screenshot writes PNG directly over live WDA", async () => {
  const udid = "00008101-0001234500000999";
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVQI12P8z8DAwMDAxMDAwMDAAAANHQEDK+mmyAAAAABJRU5ErkJggg==",
    "base64",
  );
  const sockPath = join(cache, "usbmuxd-hybrid-shot");
  let coreDeviceCaptureCalls = 0;
  const tapHolds: Array<number | undefined> = [];

  const mockMux = await startMockUsbmuxWda(sockPath, udid, ({ method, path }) => {
    if (method === "GET" && path === "/status") {
      return { sessionId: "wda-hybrid-1", value: { ready: true } };
    }
    if (method === "GET" && path === "/screenshot") {
      return { value: pngBytes.toString("base64") };
    }
    if (method === "GET" && path === "/session/wda-hybrid-1/window/size") {
      return { value: { width: 414, height: 896 } };
    }
    return { value: null };
  });

  const captureSpy = spyOn(iosHid, "captureScreenshot").mockImplementation(async () => {
    coreDeviceCaptureCalls++;
    return pngBytes;
  });
  const displaySpy = spyOn(iosHid, "getDisplayInfo").mockImplementation(async () => ({
    nativeWidth: 828,
    nativeHeight: 1792,
    width: 414,
    height: 896,
    pointScale: 2,
    screenOn: true,
  }));
  const connectSpy = spyOn(iosHid, "connect").mockImplementation(async () => ({
    endpoint: { host: "fd00::1", rsdPort: 58783, indigoPort: 49152 },
    isOpen: true,
    sendDigitizer() {},
    sendButton() {},
    async tap(_x, _y, holdMs) {
      tapHolds.push(holdMs);
    },
    async drag() {},
    async pressButton() {},
    async pressHome() {},
    async pressAppSwitcher() {},
    async pressVolumeUp() {},
    async pressVolumeDown() {},
    async pressLock() {},
    async flushAndClose() {},
    close() {},
  }));

  try {
    process.env.AGENT_PHONE_IOS_HID = "1";
    process.env.AGENT_PHONE_IOS_TAP_MS = "110";
    process.env.AGENT_PHONE_USBMUX_SOCKET = sockPath;
    process.env.AGENT_PHONE_IOS_MJPEG = "0";

    const p = new IPhone(udid, true);
    try {
      await p.drive("tap", ["200", "400"], undefined, beforeInput);
      expect(tapHolds).toEqual([110]);

      const pngPath = join(cache, "hybrid.png");
      const result = (await p.drive("screenshot", [pngPath], undefined, beforeInput)) as {
        path: string;
        bytes: number;
        points: { width: number; height: number };
      };
      expect(result).toEqual({
        path: pngPath,
        bytes: pngBytes.length,
        points: { width: 414, height: 896 },
      });
      const written = await readFile(pngPath);
      expect(Buffer.compare(written, pngBytes)).toBe(0);
      expect(coreDeviceCaptureCalls).toBe(0);
      expect(mockMux.wdaCalls.filter((call) => call.path === "/screenshot")).toHaveLength(1);
    } finally {
      await p.close();
    }
  } finally {
    captureSpy.mockRestore();
    displaySpy.mockRestore();
    connectSpy.mockRestore();
    await mockMux.stop();
  }
});
