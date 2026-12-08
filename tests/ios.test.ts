import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as env from "../src/env";
import { buildIosCapabilities, IPhone, resolveIosKey, validateIosRemotePath } from "../src/ios";
import { encodeXmlPlist, parseXmlPlist } from "../src/usbmux";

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
  });
  expect(usbCaps).not.toHaveProperty("appium:shouldUseCompactResponses");
  expect(usbCaps).not.toHaveProperty("appium:elementResponseAttributes");
  expect(simCaps).toMatchObject({
    "appium:settings[shouldUseCompactResponses]": false,
    "appium:settings[elementResponseAttributes]":
      "type,rect,enabled,label,attribute/name,attribute/value,attribute/hittable",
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

async function startMockUsbmuxWda(
  socketPath: string,
  udid: string,
  handler?: (call: Call) => { status?: number; sessionId?: string | null; value: unknown },
): Promise<{ wdaCalls: Call[]; stop: () => Promise<void> }> {
  const wdaCalls: Call[] = [];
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
        const req = parseXmlPlist(buf.subarray(16, total).toString("utf8")) as Record<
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
          if (!wdaPort) {
            client.write(framePlist(encodeXmlPlist({ MessageType: "Result", Number: 3 }), tag));
            return;
          }
          const upstream = createConnection({ host: "127.0.0.1", port: wdaPort }, () => {
            tunneled = true;
            client.off("data", onData);
            client.write(framePlist(encodeXmlPlist({ MessageType: "Result", Number: 0 }), tag));
            if (trailing.length > 0) upstream.write(trailing);
            client.pipe(upstream);
            upstream.pipe(client);
          });
          upstream.on("error", () => {
            client.write(framePlist(encodeXmlPlist({ MessageType: "Result", Number: 3 }), tag));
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
    if (path === "/session/wda-warm-1/elements") {
      if (body.using === "class name" && body.value === "XCUIElementTypeKeyboard") {
        return { value: [{ [key]: "kb" }] };
      }
      return { value: [field, button] };
    }
    if (path === "/session/wda-warm-1/element/active") {
      return { status: 404, value: { error: "no such element", message: "none" } };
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

    await usbPhone.drive("tap", [], { id: "go" }, beforeInput);
    await usbPhone.close();

    // Zero Appium calls and zero DELETE /session calls to WDA.
    expect(calls).toHaveLength(0);
    expect(mockWda.wdaCalls.some((c) => c.method === "DELETE")).toBe(false);
    expect(mockWda.wdaCalls.filter((c) => c.path === "/session")).toHaveLength(1);
    expect(mockWda.wdaCalls.filter((c) => c.path.endsWith("/appium/settings"))).toHaveLength(1);
    expect(
      mockWda.wdaCalls.find(
        (c) => c.path === "/session/wda-warm-1/elements" && c.body.using === "predicate string",
      ),
    ).toBeDefined();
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
            c.path.includes("/wda/pressButton") ||
            c.path.endsWith("/wda/lock") ||
            c.path.endsWith("/wda/unlock"),
        )
        .map((c) => ({ path: c.path, body: c.body })),
    ).toEqual([
      { path: "/session/wda-warm-1/wda/pressButton", body: { name: "home" } },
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
      "POST /session/wda-warm-1/wda/pressButton",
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
