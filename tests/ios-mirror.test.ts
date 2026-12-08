import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ios from "../src/ios";
import * as iosCapture from "../src/ios-capture";
import * as iosHid from "../src/ios-hid";
import * as iosMirror from "../src/ios-mirror";
import type { IosHidClient, MirrorEvent, MirrorPacket } from "../src/types";
import * as usbmux from "../src/usbmux";
import * as wdaRunner from "../src/wda-runner";

const ELEMENT_ID_KEY = "element-6066-11e4-a52e-4f735466cecf";
const PACKET_FLAG_CONFIG = 1n << 63n;
const PACKET_FLAG_KEY_FRAME = 1n << 62n;
const JPEG_FRAME_1 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0x11, 0xff, 0xd9]);
const JPEG_FRAME_2 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0x22, 0x33, 0xff, 0xd9]);
const PNG_FRAME = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVQI12P8z8DAwMDAxMDAwMDAAAANHQEDK+mmyAAAAABJRU5ErkJggg==",
  "base64",
);

const savedEnv = {
  appiumUrl: process.env.AGENT_PHONE_APPIUM_URL,
  xdgCache: process.env.XDG_CACHE_HOME,
  usbmuxSocket: process.env.AGENT_PHONE_USBMUX_SOCKET,
  wdaSocket: process.env.AGENT_PHONE_WDA_SOCKET,
  iosDirect: process.env.AGENT_PHONE_IOS_DIRECT,
  iosCapture: process.env.AGENT_PHONE_IOS_CAPTURE,
  iosAutostart: process.env.AGENT_PHONE_IOS_AUTOSTART,
  iosHid: process.env.AGENT_PHONE_IOS_HID,
  tunneldUrl: process.env.AGENT_PHONE_IOS_TUNNELD_URL,
};

type Call = { method: string; path: string; body: Record<string, unknown> };

let cacheDir: string;
let appiumServer: ReturnType<typeof Bun.serve> | undefined;
let mjpegServer: ReturnType<typeof Bun.serve> | undefined;
let calls: Call[];

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for condition.");
}

function startFakeAppium(reply: (call: Call) => Response) {
  appiumServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : {};
      const call: Call = {
        method: req.method,
        path: new URL(req.url).pathname,
        body,
      };
      calls.push(call);
      if (call.method === "POST" && call.path === "/session") {
        const caps = (body.capabilities as { alwaysMatch?: Record<string, unknown> } | undefined)
          ?.alwaysMatch;
        return Response.json({
          value: { sessionId: String(caps?.["appium:udid"] ?? "ios-session") },
        });
      }
      if (call.method === "DELETE") {
        return Response.json({ value: null });
      }
      return reply(call);
    },
  });
  process.env.AGENT_PHONE_APPIUM_URL = appiumServer.url.href;
}

function mjpegPart(jpeg: Uint8Array): Uint8Array {
  const head = new TextEncoder().encode(
    `--BoundaryString\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.byteLength}\r\n\r\n`,
  );
  const tail = new TextEncoder().encode("\r\n");
  const out = new Uint8Array(head.byteLength + jpeg.byteLength + tail.byteLength);
  out.set(head, 0);
  out.set(jpeg, head.byteLength);
  out.set(tail, head.byteLength + jpeg.byteLength);
  return out;
}

beforeEach(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "agent-phone-ios-mirror-"));
  process.env.XDG_CACHE_HOME = cacheDir;
  process.env.AGENT_PHONE_IOS_CAPTURE = "0";
  process.env.AGENT_PHONE_IOS_HID = "0";
  calls = [];
  appiumServer = undefined;
  mjpegServer = undefined;
});

afterEach(async () => {
  iosMirror.stopAll();
  if (mjpegServer) await mjpegServer.stop(true);
  if (appiumServer) await appiumServer.stop(true);
  if (savedEnv.appiumUrl === undefined) delete process.env.AGENT_PHONE_APPIUM_URL;
  else process.env.AGENT_PHONE_APPIUM_URL = savedEnv.appiumUrl;
  if (savedEnv.xdgCache === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = savedEnv.xdgCache;
  if (savedEnv.usbmuxSocket === undefined) delete process.env.AGENT_PHONE_USBMUX_SOCKET;
  else process.env.AGENT_PHONE_USBMUX_SOCKET = savedEnv.usbmuxSocket;
  if (savedEnv.wdaSocket === undefined) delete process.env.AGENT_PHONE_WDA_SOCKET;
  else process.env.AGENT_PHONE_WDA_SOCKET = savedEnv.wdaSocket;
  if (savedEnv.iosDirect === undefined) delete process.env.AGENT_PHONE_IOS_DIRECT;
  else process.env.AGENT_PHONE_IOS_DIRECT = savedEnv.iosDirect;
  if (savedEnv.iosCapture === undefined) delete process.env.AGENT_PHONE_IOS_CAPTURE;
  else process.env.AGENT_PHONE_IOS_CAPTURE = savedEnv.iosCapture;
  if (savedEnv.iosAutostart === undefined) delete process.env.AGENT_PHONE_IOS_AUTOSTART;
  else process.env.AGENT_PHONE_IOS_AUTOSTART = savedEnv.iosAutostart;
  if (savedEnv.iosHid === undefined) delete process.env.AGENT_PHONE_IOS_HID;
  else process.env.AGENT_PHONE_IOS_HID = savedEnv.iosHid;
  if (savedEnv.tunneldUrl === undefined) delete process.env.AGENT_PHONE_IOS_TUNNELD_URL;
  else process.env.AGENT_PHONE_IOS_TUNNELD_URL = savedEnv.tunneldUrl;
  await rm(cacheDir, { recursive: true, force: true });
});

test("createMjpegParser extracts JPEG frames split across arbitrary chunk boundaries", () => {
  const frames: Uint8Array[] = [];
  const feed = iosMirror.createMjpegParser((frame) => frames.push(frame));

  const combined = Buffer.concat([mjpegPart(JPEG_FRAME_1), mjpegPart(JPEG_FRAME_2)]);
  // Feed in tiny 3-byte slices to split SOI, payload, and EOI markers across boundaries.
  for (let i = 0; i < combined.byteLength; i += 3) {
    feed(combined.subarray(i, i + 3));
  }
  expect(frames).toHaveLength(2);
  expect(frames[0]).toEqual(JPEG_FRAME_1);
  expect(frames[1]).toEqual(JPEG_FRAME_2);
});

test("streams MJPEG frames, shares one hub, replays latest frame, translates all inputs, and deletes session on close", async () => {
  const udid = "SIM-MJPEG-0001";
  const serial = `ios-sim:${udid}`;
  const { mjpegServerPort } = await ios.allocateIosPorts(udid);

  let activeElement: Record<string, unknown> | null = { [ELEMENT_ID_KEY]: "el-input" };
  startFakeAppium((call) => {
    if (call.path.endsWith("/window/rect")) {
      return Response.json({ value: { x: 0, y: 0, width: 390, height: 844 } });
    }
    if (call.path.endsWith("/element/active")) {
      if (!activeElement) {
        return Response.json(
          { value: { error: "no such element", message: "no active element" } },
          { status: 404 },
        );
      }
      return Response.json({ value: activeElement });
    }
    return Response.json({ value: null });
  });

  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  mjpegServer = Bun.serve({
    hostname: "127.0.0.1",
    port: mjpegServerPort,
    fetch() {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          controller.enqueue(mjpegPart(JPEG_FRAME_1));
        },
      });
      return new Response(stream, {
        headers: { "Content-Type": "multipart/x-mixed-replace; boundary=BoundaryString" },
      });
    },
  });

  const viewer1: MirrorEvent[] = [];
  const unsub1 = iosMirror.subscribe(serial, (ev) => viewer1.push(ev));
  await waitFor(() => viewer1.length >= 2);

  expect(viewer1[0]).toEqual({
    kind: "meta",
    codec: "jpeg",
    width: 390,
    height: 844,
    deviceWidth: 390,
    deviceHeight: 844,
  });
  const firstFrame = viewer1[1];
  expect(firstFrame?.kind).toBe("frame");
  if (firstFrame?.kind === "frame") {
    expect(firstFrame.config).toBe(false);
    expect(firstFrame.keyframe).toBe(true);
    expect(firstFrame.payload).toEqual(JPEG_FRAME_1);
    const view = new DataView(firstFrame.header.buffer, firstFrame.header.byteOffset, 12);
    expect((view.getBigUint64(0, false) & PACKET_FLAG_KEY_FRAME) !== 0n).toBe(true);
    expect(view.getUint32(8, false)).toBe(JPEG_FRAME_1.byteLength);
  }

  // Push a second frame and verify late viewer immediately gets meta + latest frame (frame 2).
  streamController?.enqueue(mjpegPart(JPEG_FRAME_2));
  await waitFor(() => viewer1.length >= 3);

  const viewer2: MirrorEvent[] = [];
  const unsub2 = iosMirror.subscribe(serial, (ev) => viewer2.push(ev));
  expect(iosMirror.activeCount()).toBe(1);
  expect(viewer2).toHaveLength(2);
  expect(viewer2[0]).toEqual(viewer1[0]);
  expect(viewer2[1]?.kind === "frame" ? viewer2[1].payload : null).toEqual(JPEG_FRAME_2);
  expect(calls.filter((c) => c.method === "POST" && c.path === "/session")).toHaveLength(1);

  // Touch tap (scaled from 3x retina coordinates 1170x2532 -> 390x844 points).
  expect(
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "down",
      x: 585,
      y: 1266,
      width: 1170,
      height: 2532,
    }),
  ).toBe(true);
  expect(
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "move",
      x: 590,
      y: 1270,
      width: 1170,
      height: 2532,
    }),
  ).toBe(true);
  expect(
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "up",
      x: 585,
      y: 1266,
      width: 1170,
      height: 2532,
    }),
  ).toBe(true);

  // Touch drag (> 10 pt movement).
  iosMirror.sendInput(serial, {
    kind: "touch",
    action: "down",
    x: 100,
    y: 600,
    width: 390,
    height: 844,
  });
  iosMirror.sendInput(serial, {
    kind: "touch",
    action: "up",
    x: 100,
    y: 200,
    width: 390,
    height: 844,
  });

  // Scroll centered at (195, 422).
  iosMirror.sendInput(serial, {
    kind: "scroll",
    x: 195,
    y: 422,
    width: 390,
    height: 844,
    hScroll: 0,
    vScroll: -2,
  });

  // Hardware keys (HOME, VOL+, VOL-, SLEEP, WAKEUP) + BACK swipe-back + ignored RECENTS + printable key.
  for (const keycode of [3, 24, 25, 223, 224, 4, 187]) {
    iosMirror.sendInput(serial, { kind: "key", action: "down", keycode, meta: 0 });
    iosMirror.sendInput(serial, { kind: "key", action: "up", keycode, meta: 0 });
  }
  iosMirror.sendInput(serial, { kind: "key", action: "down", keycode: 29, meta: 1 }); // 'A'
  await waitFor(() =>
    calls.some((c) => c.path.endsWith("/element/el-input/value") && c.body.text === "A"),
  );

  // Paste while an element is active -> /element/:id/value.
  iosMirror.sendInput(serial, { kind: "paste", text: "Hello iOS" });
  await waitFor(() =>
    calls.some((c) => c.path.endsWith("/element/el-input/value") && c.body.text === "Hello iOS"),
  );

  // Paste with no active element -> mobile: setPasteboard fallback.
  activeElement = null;
  iosMirror.sendInput(serial, { kind: "paste", text: "Clipboard text" });
  await waitFor(() =>
    calls.some(
      (c) => c.path.endsWith("/execute/sync") && c.body.script === "mobile: setPasteboard",
    ),
  );

  // Verify pointer actions: tap, drag (250 ms), and scroll (140 ms) all use fast /actions.
  const actionBodies = calls
    .filter((call) => call.path.endsWith("/actions"))
    .map((call) => (call.body.actions as { actions: Record<string, unknown>[] }[])[0]?.actions);
  expect(actionBodies).toEqual([
    [
      { type: "pointerMove", duration: 0, x: 195, y: 422 },
      { type: "pointerDown", button: 0 },
      { type: "pointerUp", button: 0 },
    ],
    [
      { type: "pointerMove", duration: 0, x: 100, y: 600, origin: "viewport" },
      { type: "pointerDown", button: 0 },
      { type: "pause", duration: 25 },
      { type: "pointerMove", duration: 250, x: 100, y: 200, origin: "viewport" },
      { type: "pointerUp", button: 0 },
    ],
    [
      { type: "pointerMove", duration: 0, x: 195, y: 542, origin: "viewport" },
      { type: "pointerDown", button: 0 },
      { type: "pause", duration: 25 },
      { type: "pointerMove", duration: 140, x: 195, y: 302, origin: "viewport" },
      { type: "pointerUp", button: 0 },
    ],
  ]);

  // Verify execute/sync calls: hardware buttons, BACK edge-drag, RECENTS app switcher, and setPasteboard.
  const execBodies = calls
    .filter((call) => call.path.endsWith("/execute/sync"))
    .map((call) => call.body);
  expect(execBodies).toEqual([
    { script: "mobile: pressButton", args: [{ name: "home" }] },
    { script: "mobile: pressButton", args: [{ name: "volumeUp" }] },
    { script: "mobile: pressButton", args: [{ name: "volumeDown" }] },
    { script: "mobile: lock", args: [] },
    { script: "mobile: unlock", args: [] },
    {
      script: "mobile: dragFromToForDuration",
      args: [{ fromX: 0, fromY: 422, toX: 293, toY: 422, duration: 0.05 }],
    },
    {
      script: "mobile: dragFromToForDuration",
      args: [{ fromX: 195, fromY: 843, toX: 195, toY: 574, duration: 0.05, holdDuration: 0.5 }],
    },
    {
      script: "mobile: setPasteboard",
      args: [{ content: "Clipboard text", contentType: "plaintext" }],
    },
  ]);

  // Verify printable key 'A' was sent to active element.
  const valueCalls = calls
    .filter((c) => c.path.endsWith("/element/el-input/value"))
    .map((c) => c.body);
  expect(valueCalls).toEqual([{ text: "A" }, { text: "Hello iOS" }]);

  // Refcount: unsubscribing 1 of 2 keeps hub alive; unsubscribing last stops hub and deletes session.
  unsub1();
  expect(iosMirror.activeCount()).toBe(1);
  unsub2();
  expect(iosMirror.activeCount()).toBe(0);
  await waitFor(() => calls.some((c) => c.method === "DELETE" && c.path === `/session/${udid}`));
});

test("falls back automatically to WDA /screenshot polling when MJPEG server is unreachable", async () => {
  const udid = "SIM-FALLBACK-0002";
  const serial = `ios-sim:${udid}`;
  let screenshotCount = 0;

  startFakeAppium((call) => {
    if (call.path.endsWith("/window/rect")) {
      return Response.json({ value: { x: 0, y: 0, width: 393, height: 852 } });
    }
    if (call.path.endsWith("/screenshot")) {
      screenshotCount += 1;
      const bytes = screenshotCount === 1 ? JPEG_FRAME_1 : PNG_FRAME;
      return Response.json({ value: Buffer.from(bytes).toString("base64") });
    }
    return Response.json({ value: null });
  });

  const events: MirrorEvent[] = [];
  const unsub = iosMirror.subscribe(serial, (ev) => events.push(ev));
  await waitFor(() => events.filter((e) => e.kind === "frame").length >= 2);

  expect(events[0]).toEqual({
    kind: "meta",
    codec: "jpeg",
    width: 393,
    height: 852,
    deviceWidth: 393,
    deviceHeight: 852,
  });
  const frames = events.filter((e) => e.kind === "frame");
  expect(frames[0]?.payload).toEqual(JPEG_FRAME_1);
  expect(frames[1]?.payload).toEqual(new Uint8Array(PNG_FRAME));

  unsub();
  expect(iosMirror.activeCount()).toBe(0);
  await waitFor(() => calls.some((c) => c.method === "DELETE" && c.path === `/session/${udid}`));
});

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

async function startMockUsbmuxMirror(
  socketPath: string,
  udid: string,
  handler: (
    call: Call,
  ) =>
    | { status?: number; sessionId?: string | null; value: unknown }
    | Promise<{ status?: number; sessionId?: string | null; value: unknown }>,
  mjpegRoutes?: Record<number, number>,
): Promise<{
  wdaCalls: Call[];
  connectPorts: number[];
  closeWdaSockets: () => void;
  setWdaReachable: (reachable: boolean) => void;
  stop: () => Promise<void>;
}> {
  const wdaCalls: Call[] = [];
  const connectPorts: number[] = [];
  const wdaSockets = new Set<Socket>();
  let wdaReachable = true;

  const httpServer: HttpServer = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const call: Call = {
        method: req.method ?? "GET",
        path: req.url ?? "/",
        body,
      };
      wdaCalls.push(call);
      const reply = await handler(call);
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
  httpServer.on("connection", (socket) => {
    wdaSockets.add(socket);
    socket.on("close", () => wdaSockets.delete(socket));
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const addr = httpServer.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected address");
  const wdaPort = addr.port;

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
            `<plist version="1.0"><dict><key>DeviceList</key><array><dict><key>DeviceID</key><integer>9</integer><key>Properties</key><dict><key>ConnectionType</key><string>USB</string><key>DeviceID</key><integer>9</integer><key>SerialNumber</key><string>${udid.replaceAll("-", "")}</string></dict></dict></array></dict></plist>`,
          ].join("\n");
          client.write(framePlist(listXml, tag));
          return;
        }
        if (req.MessageType === "Connect") {
          const devicePort = typeof req.PortNumber === "number" ? ntohs(req.PortNumber) : 0;
          connectPorts.push(devicePort);
          const targetPort =
            devicePort === 8100 ? (wdaReachable ? wdaPort : undefined) : mjpegRoutes?.[devicePort];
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
          upstream.on("close", () => client.destroy());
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
    closeWdaSockets: () => {
      for (const socket of [...wdaSockets]) {
        socket.destroy();
      }
    },
    setWdaReachable: (reachable: boolean) => {
      wdaReachable = reachable;
    },
    stop: async () => {
      await new Promise<void>((resolve) => muxServer.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

test("direct usbmuxd mirror streams MJPEG and delivers all inputs over WdaClient with zero Appium and warm session close", async () => {
  const udid = "00008110-0012345678900099";
  const serial = `ios:${udid}`;
  const { mjpegServerPort } = await ios.allocateIosPorts(udid);
  const sockPath = join(cacheDir, "usbmuxd-mirror");

  // Explicitly ensure no Appium server is configured.
  delete process.env.AGENT_PHONE_APPIUM_URL;
  process.env.AGENT_PHONE_USBMUX_SOCKET = sockPath;

  let mjpegClient: Socket | undefined;
  const mjpegTcp = createServer((conn) => {
    mjpegClient = conn;
    conn.once("data", () => {
      conn.write(
        Buffer.concat([
          Buffer.from(
            "HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=BoundaryString\r\n\r\n",
          ),
          Buffer.from(mjpegPart(JPEG_FRAME_1)),
        ]),
      );
    });
  });
  await new Promise<void>((resolve) => mjpegTcp.listen(0, "127.0.0.1", resolve));
  const mjpegAddr = mjpegTcp.address();
  if (!mjpegAddr || typeof mjpegAddr === "string") throw new Error("unexpected address");

  let failWdaKeys = false;
  const mockMux = await startMockUsbmuxMirror(
    sockPath,
    udid,
    (call) => {
      if (call.method === "GET" && call.path === "/status") {
        return { sessionId: "direct-mirror-1", value: { ready: true } };
      }
      if (call.path === "/session/direct-mirror-1/appium/settings") {
        return { value: {} };
      }
      if (call.path === "/session/direct-mirror-1/window/size") {
        return { value: { width: 414, height: 896 } };
      }
      if (call.path === "/session/direct-mirror-1/wda/keys") {
        if (failWdaKeys) {
          return {
            status: 500,
            value: { error: "unknown error", message: "keyboard is not present" },
          };
        }
        return { value: null };
      }
      return { value: null };
    },
    { [mjpegServerPort]: mjpegAddr.port },
  );

  try {
    const viewer1: MirrorEvent[] = [];
    const unsub1 = iosMirror.subscribe(serial, (ev) => viewer1.push(ev));
    await waitFor(() => viewer1.length >= 2);

    expect(viewer1[0]).toEqual({
      kind: "meta",
      codec: "jpeg",
      width: 414,
      height: 896,
      deviceWidth: 414,
      deviceHeight: 896,
    });
    expect(viewer1[1]?.kind === "frame" ? viewer1[1].payload : null).toEqual(JPEG_FRAME_1);

    // Push second MJPEG frame and verify late viewer gets cached meta + frame 2.
    mjpegClient?.write(Buffer.from(mjpegPart(JPEG_FRAME_2)));
    await waitFor(() => viewer1.length >= 3);
    const viewer2: MirrorEvent[] = [];
    const unsub2 = iosMirror.subscribe(serial, (ev) => viewer2.push(ev));
    expect(iosMirror.activeCount()).toBe(1);
    expect(viewer2[1]?.kind === "frame" ? viewer2[1].payload : null).toEqual(JPEG_FRAME_2);

    // Tap (scaled from 2x coordinates 828x1792 -> 414x896).
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "down",
      x: 414,
      y: 896,
      width: 828,
      height: 1792,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "up",
      x: 414,
      y: 896,
      width: 828,
      height: 1792,
    });

    // Drag.
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "down",
      x: 100,
      y: 600,
      width: 414,
      height: 896,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "up",
      x: 100,
      y: 200,
      width: 414,
      height: 896,
    });

    // Scroll.
    iosMirror.sendInput(serial, {
      kind: "scroll",
      x: 207,
      y: 448,
      width: 414,
      height: 896,
      hScroll: 0,
      vScroll: -2,
    });

    // Hardware keys + printable keys + text + paste (rapid text inputs coalesce into one /wda/keys request).
    for (const keycode of [3, 24, 25, 223, 224, 4, 187]) {
      iosMirror.sendInput(serial, { kind: "key", action: "down", keycode, meta: 0 });
      iosMirror.sendInput(serial, { kind: "key", action: "up", keycode, meta: 0 });
    }
    iosMirror.sendInput(serial, { kind: "key", action: "down", keycode: 29, meta: 1 }); // 'A'
    iosMirror.sendInput(serial, { kind: "key", action: "down", keycode: 30, meta: 0 }); // 'b'
    iosMirror.sendInput(serial, { kind: "text", text: "Direct Text" });
    iosMirror.sendInput(serial, { kind: "paste", text: "Hello WDA" });
    await waitFor(() =>
      mockMux.wdaCalls.some((c) => c.path === "/session/direct-mirror-1/wda/keys"),
    );

    // Paste when /wda/keys fails -> base64 /wda/setPasteboard fallback.
    failWdaKeys = true;
    iosMirror.sendInput(serial, { kind: "paste", text: "Clipboard WDA" });
    await waitFor(() =>
      mockMux.wdaCalls.some((c) => c.path === "/session/direct-mirror-1/wda/setPasteboard"),
    );

    // Verify settings applied on startup.
    const settingsCall = mockMux.wdaCalls.find(
      (call) => call.path === "/session/direct-mirror-1/appium/settings",
    );
    expect(settingsCall?.body).toEqual({
      settings: {
        waitForIdleTimeout: 0,
        animationCoolOffTimeout: 0,
        mjpegServerFramerate: 60,
        mjpegServerScreenshotQuality: 80,
        mjpegScalingFactor: 100,
      },
    });

    // Verify tap, regular drag, and scroll use fast /actions while BACK fallback and RECENTS use /wda/dragfromtoforduration.
    const actionBodies = mockMux.wdaCalls
      .filter((call) => call.path === "/session/direct-mirror-1/actions")
      .map((call) => (call.body.actions as { actions: Record<string, unknown>[] }[])[0]?.actions);
    expect(actionBodies).toEqual([
      [
        { type: "pointerMove", duration: 0, x: 207, y: 448 },
        { type: "pointerDown", button: 0 },
        { type: "pointerUp", button: 0 },
      ],
      [
        { type: "pointerMove", duration: 0, x: 100, y: 600, origin: "viewport" },
        { type: "pointerDown", button: 0 },
        { type: "pause", duration: 25 },
        { type: "pointerMove", duration: 250, x: 100, y: 200, origin: "viewport" },
        { type: "pointerUp", button: 0 },
      ],
      [
        { type: "pointerMove", duration: 0, x: 207, y: 568, origin: "viewport" },
        { type: "pointerDown", button: 0 },
        { type: "pause", duration: 25 },
        { type: "pointerMove", duration: 140, x: 207, y: 328, origin: "viewport" },
        { type: "pointerUp", button: 0 },
      ],
    ]);

    const dragBodies = mockMux.wdaCalls
      .filter((call) => call.path === "/session/direct-mirror-1/wda/dragfromtoforduration")
      .map((call) => call.body);
    expect(dragBodies).toEqual([
      { fromX: 0, fromY: 448, toX: 311, toY: 448, duration: 0.05 },
      { fromX: 207, fromY: 895, toX: 207, toY: 609, duration: 0.05, holdDuration: 0.5 },
    ]);

    // Verify hardware key endpoints directly on WDA (HOME uses /wda/homescreen).
    const hwCalls = mockMux.wdaCalls
      .filter(
        (c) =>
          c.path === "/wda/homescreen" ||
          c.path.endsWith("/wda/pressButton") ||
          c.path.endsWith("/wda/lock") ||
          c.path.endsWith("/wda/unlock"),
      )
      .map((c) => ({ path: c.path, body: c.body }));
    expect(hwCalls).toEqual([
      { path: "/wda/homescreen", body: {} },
      { path: "/session/direct-mirror-1/wda/pressButton", body: { name: "volumeUp" } },
      { path: "/session/direct-mirror-1/wda/pressButton", body: { name: "volumeDown" } },
      { path: "/session/direct-mirror-1/wda/lock", body: {} },
      { path: "/session/direct-mirror-1/wda/unlock", body: {} },
    ]);

    // Verify printable keys, text, and paste coalesced into /wda/keys without calling /element/active.
    expect(mockMux.wdaCalls.some((c) => c.path === "/session/direct-mirror-1/element/active")).toBe(
      false,
    );
    const keyCalls = mockMux.wdaCalls
      .filter((c) => c.path === "/session/direct-mirror-1/wda/keys")
      .map((c) => c.body);
    expect(keyCalls).toEqual([
      { value: [..."AbDirect TextHello WDA"], frequency: 60 },
      { value: [..."Clipboard WDA"], frequency: 60 },
    ]);

    // Verify pasteboard fallback encodes UTF-8 as base64.
    const pasteboardCall = mockMux.wdaCalls.find(
      (c) => c.path === "/session/direct-mirror-1/wda/setPasteboard",
    );
    expect(pasteboardCall?.body).toEqual({
      content: Buffer.from("Clipboard WDA", "utf8").toString("base64"),
      contentType: "plaintext",
    });

    // Unsubscribe both viewers: hub closes cleanly WITHOUT calling DELETE /session.
    unsub1();
    expect(iosMirror.activeCount()).toBe(1);
    unsub2();
    expect(iosMirror.activeCount()).toBe(0);
    await Bun.sleep(30);
    expect(mockMux.wdaCalls.some((c) => c.method === "DELETE")).toBe(false);
    expect(mockMux.connectPorts).toEqual([8100, mjpegServerPort]);
  } finally {
    iosMirror.stopAll();
    mjpegClient?.destroy();
    await mockMux.stop();
    await new Promise<void>((resolve) => mjpegTcp.close(() => resolve()));
  }
});

test("direct usbmuxd mirror falls back to direct WdaClient GET /screenshot polling when MJPEG is refused", async () => {
  const udid = "00008110-001234567890009A";
  const serial = `ios:${udid}`;
  const sockPath = join(cacheDir, "usbmuxd-mirror-fb");
  let shotCount = 0;

  delete process.env.AGENT_PHONE_APPIUM_URL;
  process.env.AGENT_PHONE_USBMUX_SOCKET = sockPath;

  const mockMux = await startMockUsbmuxMirror(sockPath, udid, (call) => {
    if (call.method === "GET" && call.path === "/status") {
      return { sessionId: "direct-fb-1", value: { ready: true } };
    }
    if (call.path === "/session/direct-fb-1/appium/settings") {
      return { value: {} };
    }
    if (call.path === "/session/direct-fb-1/window/size") {
      return { value: { width: 390, height: 844 } };
    }
    if (call.method === "GET" && call.path === "/screenshot") {
      shotCount += 1;
      return {
        value: Buffer.from(shotCount === 1 ? JPEG_FRAME_1 : JPEG_FRAME_2).toString("base64"),
      };
    }
    return { value: null };
  });

  try {
    const events: MirrorEvent[] = [];
    const unsub = iosMirror.subscribe(serial, (ev) => events.push(ev));
    await waitFor(() => events.filter((e) => e.kind === "frame").length >= 2);

    const frames = events.filter((e) => e.kind === "frame");
    expect(frames[0]?.payload).toEqual(JPEG_FRAME_1);
    expect(frames[1]?.payload).toEqual(JPEG_FRAME_2);

    unsub();
    expect(iosMirror.activeCount()).toBe(0);
    await Bun.sleep(30);
    expect(mockMux.wdaCalls.some((c) => c.method === "DELETE")).toBe(false);
  } finally {
    iosMirror.stopAll();
    await mockMux.stop();
  }
});

test("direct WDA bottom-edge upward swipe triggers POST /wda/homescreen and BACK triggers left-edge swipe-back", async () => {
  const udid = "00008110-001234567890009B";
  const serial = `ios:${udid}`;
  const sockPath = join(cacheDir, "usbmuxd-mirror-nav");

  delete process.env.AGENT_PHONE_APPIUM_URL;
  process.env.AGENT_PHONE_USBMUX_SOCKET = sockPath;

  const mockMux = await startMockUsbmuxMirror(sockPath, udid, (call) => {
    if (call.method === "GET" && call.path === "/status") {
      return { sessionId: "direct-nav-1", value: { ready: true } };
    }
    if (call.path === "/session/direct-nav-1/appium/settings") {
      return { value: {} };
    }
    if (call.path === "/session/direct-nav-1/window/size") {
      return { value: { width: 414, height: 896 } };
    }
    if (call.method === "GET" && call.path === "/screenshot") {
      return { value: Buffer.from(JPEG_FRAME_1).toString("base64") };
    }
    return { value: null };
  });

  try {
    const events: MirrorEvent[] = [];
    const unsub = iosMirror.subscribe(serial, (ev) => events.push(ev));
    await waitFor(() => events.some((e) => e.kind === "meta"));

    // Bottom-edge upward swipe (Face ID home indicator: downY >= 896 - 36, dy >= 60, vertical).
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "down",
      x: 207,
      y: 882,
      width: 414,
      height: 896,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "up",
      x: 215,
      y: 720,
      width: 414,
      height: 896,
    });

    // Horizontal swipe near the bottom edge should remain a regular W3C swipe action, not home.
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "down",
      x: 100,
      y: 882,
      width: 414,
      height: 896,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "up",
      x: 320,
      y: 810,
      width: 414,
      height: 896,
    });

    // Left-edge horizontal swipe triggers /wda/dragfromtoforduration swipe-back from x=0.
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "down",
      x: 12,
      y: 500,
      width: 414,
      height: 896,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "up",
      x: 180,
      y: 510,
      width: 414,
      height: 896,
    });

    // BACK key (keycode 4) falls back to standard iOS left-edge swipe-back when /source has no back button.
    iosMirror.sendInput(serial, { kind: "key", action: "down", keycode: 4, meta: 0 });
    iosMirror.sendInput(serial, { kind: "key", action: "up", keycode: 4, meta: 0 });

    await waitFor(
      () =>
        mockMux.wdaCalls.filter(
          (call) => call.path === "/session/direct-nav-1/wda/dragfromtoforduration",
        ).length >= 2 &&
        mockMux.wdaCalls.some(
          (call) => call.method === "POST" && call.path === "/wda/homescreen",
        ) &&
        mockMux.wdaCalls.some((call) => call.path === "/session/direct-nav-1/actions"),
    );

    const homeCalls = mockMux.wdaCalls.filter(
      (call) => call.method === "POST" && call.path === "/wda/homescreen",
    );
    expect(homeCalls).toHaveLength(1);
    expect(homeCalls[0]?.body).toEqual({});

    const actionBodies = mockMux.wdaCalls
      .filter((call) => call.path === "/session/direct-nav-1/actions")
      .map((call) => (call.body.actions as { actions: Record<string, unknown>[] }[])[0]?.actions);
    expect(actionBodies).toEqual([
      [
        { type: "pointerMove", duration: 0, x: 100, y: 882, origin: "viewport" },
        { type: "pointerDown", button: 0 },
        { type: "pause", duration: 25 },
        { type: "pointerMove", duration: 250, x: 320, y: 810, origin: "viewport" },
        { type: "pointerUp", button: 0 },
      ],
    ]);

    const dragBodies = mockMux.wdaCalls
      .filter((call) => call.path === "/session/direct-nav-1/wda/dragfromtoforduration")
      .map((call) => call.body);
    expect(dragBodies).toEqual([
      { fromX: 0, fromY: 500, toX: Math.round(414 * 0.72), toY: 500, duration: 0.05 },
      { fromX: 0, fromY: 448, toX: 311, toY: 448, duration: 0.05 },
    ]);

    unsub();
  } finally {
    iosMirror.stopAll();
    await mockMux.stop();
  }
});

test("coalesces rapid scroll inputs into a single clamped drag while a drag is in flight", async () => {
  const udid = "00008110-001234567890009C";
  const serial = `ios:${udid}`;
  const sockPath = join(cacheDir, "usbmuxd-mirror-scroll");

  delete process.env.AGENT_PHONE_APPIUM_URL;
  process.env.AGENT_PHONE_USBMUX_SOCKET = sockPath;

  let releaseFirstDrag: (() => void) | undefined;
  let dragCallCount = 0;
  const firstDragStarted = new Promise<void>((resolve) => {
    releaseFirstDrag = resolve;
  });
  let unblockFirstDrag: (() => void) | undefined;
  const firstDragGate = new Promise<void>((resolve) => {
    unblockFirstDrag = resolve;
  });

  const mockMux = await startMockUsbmuxMirror(sockPath, udid, async (call) => {
    if (call.method === "GET" && call.path === "/status") {
      return { sessionId: "direct-scroll-1", value: { ready: true } };
    }
    if (call.path === "/session/direct-scroll-1/appium/settings") {
      return { value: {} };
    }
    if (call.path === "/session/direct-scroll-1/window/size") {
      return { value: { width: 414, height: 896 } };
    }
    if (call.method === "GET" && call.path === "/screenshot") {
      return { value: Buffer.from(JPEG_FRAME_1).toString("base64") };
    }
    if (call.path === "/session/direct-scroll-1/actions") {
      dragCallCount += 1;
      if (dragCallCount === 1) {
        releaseFirstDrag?.();
        await firstDragGate;
      }
      return { value: null };
    }
    return { value: null };
  });

  try {
    const events: MirrorEvent[] = [];
    const unsub = iosMirror.subscribe(serial, (event) => events.push(event));
    await waitFor(() => events.some((event) => event.kind === "meta"));

    // Burst 1: 3 synchronous scroll frames coalesce into one swipe action (vScroll = -1.5 -> dy = -180).
    for (let i = 0; i < 3; i++) {
      iosMirror.sendInput(serial, {
        kind: "scroll",
        x: 207,
        y: 448,
        width: 414,
        height: 896,
        hScroll: 0,
        vScroll: -0.5,
      });
    }

    // Wait until Burst 1's swipe action is actively in flight on WDA.
    await firstDragStarted;

    // Burst 2: 15 rapid wheel frames arrive while Burst 1 is in flight -> merge into ONE clamped follow-up action.
    for (let i = 0; i < 15; i++) {
      iosMirror.sendInput(serial, {
        kind: "scroll",
        x: 207,
        y: 448,
        width: 414,
        height: 896,
        hScroll: 0,
        vScroll: -1,
      });
    }

    unblockFirstDrag?.();
    await waitFor(
      () =>
        mockMux.wdaCalls.filter((call) => call.path === "/session/direct-scroll-1/actions")
          .length >= 2,
    );
    await Bun.sleep(30);

    const actionBodies = mockMux.wdaCalls
      .filter((call) => call.path === "/session/direct-scroll-1/actions")
      .map((call) => (call.body.actions as { actions: Record<string, unknown>[] }[])[0]?.actions);
    // 18 total scroll inputs produced exactly 2 WDA W3C swipe actions (1 initial + 1 clamped follow-up).
    const maxDy = Math.round(896 * 0.65);
    expect(actionBodies).toEqual([
      [
        { type: "pointerMove", duration: 0, x: 207, y: 538, origin: "viewport" },
        { type: "pointerDown", button: 0 },
        { type: "pause", duration: 25 },
        { type: "pointerMove", duration: 140, x: 207, y: 358, origin: "viewport" },
        { type: "pointerUp", button: 0 },
      ],
      [
        {
          type: "pointerMove",
          duration: 0,
          x: 207,
          y: Math.round(448 + maxDy / 2),
          origin: "viewport",
        },
        { type: "pointerDown", button: 0 },
        { type: "pause", duration: 25 },
        {
          type: "pointerMove",
          duration: 140,
          x: 207,
          y: Math.round(448 - maxDy / 2),
          origin: "viewport",
        },
        { type: "pointerUp", button: 0 },
      ],
    ]);

    unsub();
  } finally {
    unblockFirstDrag?.();
    iosMirror.stopAll();
    await mockMux.stop();
  }
});

test("findNavigationBackButton locates left-side enabled NavigationBar button and ignores invalid candidates", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<AppiumAUT>
  <XCUIElementTypeApplication x="0" y="0" width="414" height="896">
    <XCUIElementTypeButton name="Outside" enabled="true" x="10" y="50" width="80" height="44" />
    <XCUIElementTypeNavigationBar x="0" y="44" width="414" height="44">
      <XCUIElementTypeButton name="Disabled" enabled="false" x="0" y="44" width="80" height="44" />
      <XCUIElementTypeButton name="ZeroWidth" enabled="true" x="0" y="44" width="0" height="44" />
      <XCUIElementTypeButton name="RightEdit" enabled="true" x="340" y="44" width="60" height="44" />
      <XCUIElementTypeButton name="Boundary" enabled="true" x="145" y="44" width="60" height="44" />
      <XCUIElementTypeButton name="Settings" enabled="true" x="8" y="44" width="90" height="44" />
      <XCUIElementTypeButton name="SecondLeft" enabled="true" x="100" y="44" width="40" height="44" />
    </XCUIElementTypeNavigationBar>
  </XCUIElementTypeApplication>
</AppiumAUT>`;

  expect(iosMirror.findNavigationBackButton(xml, 414)).toEqual({ x: 53, y: 66 });

  const rightOnlyXml = `<AppiumAUT>
    <XCUIElementTypeNavigationBar x="0" y="44" width="414" height="44">
      <XCUIElementTypeButton name="Done" enabled="true" x="340" y="44" width="60" height="44" />
    </XCUIElementTypeNavigationBar>
  </AppiumAUT>`;
  expect(iosMirror.findNavigationBackButton(rightOnlyXml, 414)).toBeUndefined();

  const outsideOnlyXml = `<AppiumAUT>
    <XCUIElementTypeButton name="Back" enabled="true" x="8" y="44" width="80" height="44" />
  </AppiumAUT>`;
  expect(iosMirror.findNavigationBackButton(outsideOnlyXml, 414)).toBeUndefined();

  expect(iosMirror.findNavigationBackButton("", 414)).toBeUndefined();
  expect(
    iosMirror.findNavigationBackButton("<XCUIElementTypeNavigationBar><unclosed", 414),
  ).toBeUndefined();
});

test("findNavigationBackButton falls back to Safari toolbar BackButton and prefers NavigationBar when both exist", () => {
  const safariToolbarXml = `<?xml version="1.0" encoding="UTF-8"?>
<AppiumAUT>
  <XCUIElementTypeApplication x="0" y="0" width="414" height="896">
    <XCUIElementTypeToolbar x="0" y="818" width="414" height="44">
      <XCUIElementTypeButton type="XCUIElementTypeButton" name="BackButton" label="Back" enabled="true" accessible="true" x="0" y="818" width="60" height="44" />
      <XCUIElementTypeButton type="XCUIElementTypeButton" name="ForwardButton" label="Forward" enabled="true" accessible="true" x="72" y="818" width="60" height="44" />
    </XCUIElementTypeToolbar>
  </XCUIElementTypeApplication>
</AppiumAUT>`;
  expect(iosMirror.findNavigationBackButton(safariToolbarXml, 414)).toEqual({ x: 30, y: 840 });

  const disabledSafariBackXml = `<AppiumAUT>
    <XCUIElementTypeToolbar x="0" y="818" width="414" height="44">
      <XCUIElementTypeButton name="BackButton" label="Back" enabled="false" x="0" y="818" width="60" height="44" />
    </XCUIElementTypeToolbar>
  </AppiumAUT>`;
  expect(iosMirror.findNavigationBackButton(disabledSafariBackXml, 414)).toBeUndefined();

  const bothToolbarAndNavBarXml = `<AppiumAUT>
    <XCUIElementTypeToolbar x="0" y="818" width="414" height="44">
      <XCUIElementTypeButton name="BackButton" label="Back" enabled="true" x="0" y="818" width="60" height="44" />
    </XCUIElementTypeToolbar>
    <XCUIElementTypeNavigationBar x="0" y="44" width="414" height="44">
      <XCUIElementTypeButton name="Settings" enabled="true" x="8" y="44" width="90" height="44" />
    </XCUIElementTypeNavigationBar>
  </AppiumAUT>`;
  expect(iosMirror.findNavigationBackButton(bothToolbarAndNavBarXml, 414)).toEqual({
    x: 53,
    y: 66,
  });
});

test("coalesces rapid printable keys into one /wda/keys request while preserving order around non-text inputs", async () => {
  const udid = "00008110-00123456789000A4";
  const serial = `ios:${udid}`;
  const socketPath = join(cacheDir, "usbmuxd-mirror-keys");

  delete process.env.AGENT_PHONE_APPIUM_URL;
  process.env.AGENT_PHONE_USBMUX_SOCKET = socketPath;

  let notifyFirstKeysStarted: (() => void) | undefined;
  const firstKeysStarted = new Promise<void>((resolve) => {
    notifyFirstKeysStarted = resolve;
  });
  let unblockFirstKeys: (() => void) | undefined;
  const firstKeysGate = new Promise<void>((resolve) => {
    unblockFirstKeys = resolve;
  });
  let keysCallCount = 0;

  const mockMux = await startMockUsbmuxMirror(socketPath, udid, async (call) => {
    if (call.method === "GET" && call.path === "/status") {
      return { sessionId: "direct-keys-1", value: { ready: true } };
    }
    if (call.path === "/session/direct-keys-1/appium/settings") {
      return { value: {} };
    }
    if (call.path === "/session/direct-keys-1/window/size") {
      return { value: { width: 414, height: 896 } };
    }
    if (call.method === "GET" && call.path === "/screenshot") {
      return { value: Buffer.from(JPEG_FRAME_1).toString("base64") };
    }
    if (call.path === "/session/direct-keys-1/wda/keys") {
      keysCallCount += 1;
      if (keysCallCount === 1) {
        notifyFirstKeysStarted?.();
        await firstKeysGate;
      }
      return { value: null };
    }
    return { value: null };
  });

  try {
    const events: MirrorEvent[] = [];
    const unsubscribe = iosMirror.subscribe(serial, (event) => events.push(event));
    await waitFor(() => events.some((event) => event.kind === "meta"));

    // Burst 1: 2 synchronous keys coalesce into one initial /wda/keys call ("hi").
    iosMirror.sendInput(serial, { kind: "key", action: "down", keycode: 36, meta: 0 }); // 'h'
    iosMirror.sendInput(serial, { kind: "key", action: "down", keycode: 37, meta: 0 }); // 'i'
    await firstKeysStarted;

    // Burst 2: while Burst 1 is in flight, type "abc", tap, then type "xy" -> 2 separate batches separated by the tap.
    for (const keycode of [29, 30, 31]) {
      iosMirror.sendInput(serial, { kind: "key", action: "down", keycode, meta: 0 });
    }
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "down",
      x: 207,
      y: 448,
      width: 414,
      height: 896,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "up",
      x: 207,
      y: 448,
      width: 414,
      height: 896,
    });
    for (const keycode of [52, 53]) {
      iosMirror.sendInput(serial, { kind: "key", action: "down", keycode, meta: 0 });
    }

    unblockFirstKeys?.();
    await waitFor(
      () =>
        mockMux.wdaCalls.filter((call) => call.path === "/session/direct-keys-1/wda/keys").length >=
        3,
    );

    const sequence = mockMux.wdaCalls
      .filter(
        (call) =>
          call.path === "/session/direct-keys-1/wda/keys" ||
          call.path === "/session/direct-keys-1/actions",
      )
      .map((call) => (call.path.endsWith("/wda/keys") ? call.body : "tap"));
    expect(sequence).toEqual([
      { value: ["h", "i"], frequency: 60 },
      { value: ["a", "b", "c"], frequency: 60 },
      "tap",
      { value: ["x", "y"], frequency: 60 },
    ]);

    unsubscribe();
  } finally {
    unblockFirstKeys?.();
    iosMirror.stopAll();
    await mockMux.stop();
  }
});

test("direct WDA BACK taps NavigationBar back button when present and falls back to left-edge drag when absent", async () => {
  const udid = "00008110-001234567890009D";
  const serial = `ios:${udid}`;
  const sockPath = join(cacheDir, "usbmuxd-mirror-back");

  delete process.env.AGENT_PHONE_APPIUM_URL;
  process.env.AGENT_PHONE_USBMUX_SOCKET = sockPath;

  let sourceXml: string | null = `<?xml version="1.0" encoding="UTF-8"?>
<AppiumAUT>
  <XCUIElementTypeNavigationBar x="0" y="44" width="414" height="44">
    <XCUIElementTypeButton name="Settings" enabled="true" x="8" y="44" width="92" height="44" />
  </XCUIElementTypeNavigationBar>
</AppiumAUT>`;

  const mockMux = await startMockUsbmuxMirror(sockPath, udid, (call) => {
    if (call.method === "GET" && call.path === "/status") {
      return { sessionId: "direct-back-1", value: { ready: true } };
    }
    if (call.path === "/session/direct-back-1/appium/settings") {
      return { value: {} };
    }
    if (call.path === "/session/direct-back-1/window/size") {
      return { value: { width: 414, height: 896 } };
    }
    if (call.method === "GET" && call.path === "/screenshot") {
      return { value: Buffer.from(JPEG_FRAME_1).toString("base64") };
    }
    if (call.method === "GET" && call.path === "/source?format=xml&excluded_attributes=visible") {
      return { value: sourceXml };
    }
    return { value: null };
  });

  try {
    const events: MirrorEvent[] = [];
    const unsub = iosMirror.subscribe(serial, (event) => events.push(event));
    await waitFor(() => events.some((event) => event.kind === "meta"));

    // First BACK finds NavigationBar button and taps its center via /actions.
    iosMirror.sendInput(serial, { kind: "key", action: "down", keycode: 4, meta: 0 });
    await waitFor(() =>
      mockMux.wdaCalls.some((call) => call.path === "/session/direct-back-1/actions"),
    );

    // Second BACK with no NavigationBar button falls back to left-edge dragfromtoforduration.
    sourceXml = `<AppiumAUT><XCUIElementTypeApplication x="0" y="0" width="414" height="896" /></AppiumAUT>`;
    iosMirror.sendInput(serial, { kind: "key", action: "down", keycode: 4, meta: 0 });
    await waitFor(() =>
      mockMux.wdaCalls.some(
        (call) => call.path === "/session/direct-back-1/wda/dragfromtoforduration",
      ),
    );

    const actionBodies = mockMux.wdaCalls
      .filter((call) => call.path === "/session/direct-back-1/actions")
      .map((call) => (call.body.actions as { actions: Record<string, unknown>[] }[])[0]?.actions);
    expect(actionBodies).toEqual([
      [
        { type: "pointerMove", duration: 0, x: 54, y: 66 },
        { type: "pointerDown", button: 0 },
        { type: "pointerUp", button: 0 },
      ],
    ]);

    const dragBodies = mockMux.wdaCalls
      .filter((call) => call.path === "/session/direct-back-1/wda/dragfromtoforduration")
      .map((call) => call.body);
    expect(dragBodies).toEqual([{ fromX: 0, fromY: 448, toX: 311, toY: 448, duration: 0.05 }]);

    unsub();
  } finally {
    iosMirror.stopAll();
    await mockMux.stop();
  }
});

test("USB iPhone streams H.264 with late-join replay cache and falls back to JPEG MJPEG if capture drops", async () => {
  if (process.platform !== "darwin") return;

  const udid = "00008110-001234567890009E";
  const serial = `ios:${udid}`;
  const sockPath = join(cacheDir, "usbmuxd-mirror-h264");

  delete process.env.AGENT_PHONE_APPIUM_URL;
  process.env.AGENT_PHONE_USBMUX_SOCKET = sockPath;
  process.env.AGENT_PHONE_IOS_CAPTURE = "1";

  const makeH264Packet = (
    payloadByte: number,
    options: { config?: boolean; keyframe?: boolean } = {},
  ): Extract<MirrorPacket, { kind: "frame" }> => {
    const header = new Uint8Array(12);
    const view = new DataView(header.buffer);
    const flags =
      (options.config ? PACKET_FLAG_CONFIG : 0n) | (options.keyframe ? PACKET_FLAG_KEY_FRAME : 0n);
    view.setBigUint64(0, flags, false);
    view.setUint32(8, 2, false);
    return {
      kind: "frame",
      header,
      payload: new Uint8Array([0x00, payloadByte]),
      config: Boolean(options.config),
      keyframe: Boolean(options.keyframe),
    };
  };

  let releaseCapture: ((value: boolean) => void) | undefined;
  let pushPacket: ((packet: Extract<MirrorPacket, { kind: "frame" }>) => void) | undefined;
  let capturedUdid = "";
  const streamSpy = spyOn(iosCapture, "streamH264").mockImplementation(async (options) => {
    capturedUdid = options.udid;
    pushPacket = options.onPacket;
    options.onHeader({ width: 828, height: 1792 });
    options.onPacket(makeH264Packet(0x67, { config: true }));
    options.onPacket(makeH264Packet(0x65, { keyframe: true }));
    for (let i = 1; i <= 125; i++) {
      options.onPacket(makeH264Packet(i));
    }
    return new Promise<boolean>((resolve) => {
      releaseCapture = resolve;
      options.signal.addEventListener("abort", () => resolve(true), { once: true });
    });
  });

  const mockMux = await startMockUsbmuxMirror(sockPath, udid, (call) => {
    if (call.method === "GET" && call.path === "/status") {
      return { sessionId: "direct-h264-1", value: { ready: true } };
    }
    if (call.path === "/session/direct-h264-1/appium/settings") {
      return { value: {} };
    }
    if (call.path === "/session/direct-h264-1/window/size") {
      return { value: { width: 414, height: 896 } };
    }
    if (call.method === "GET" && call.path === "/screenshot") {
      return { value: Buffer.from(JPEG_FRAME_1).toString("base64") };
    }
    return { value: null };
  });

  try {
    const viewer1: MirrorEvent[] = [];
    const unsub1 = iosMirror.subscribe(serial, (event) => viewer1.push(event));
    await waitFor(() => viewer1.length >= 128);

    expect(capturedUdid).toBe(udid);
    expect(viewer1[0]).toEqual({
      kind: "meta",
      codec: "h264",
      width: 828,
      height: 1792,
      deviceWidth: 414,
      deviceHeight: 896,
    });

    // Late joiner gets H.264 meta + config + keyframe + capped 120 tailFrames = 123 events.
    const viewer2: MirrorEvent[] = [];
    const unsub2 = iosMirror.subscribe(serial, (event) => viewer2.push(event));
    expect(viewer2).toHaveLength(123);
    expect(viewer2[0]).toEqual(viewer1[0]);
    expect(viewer2[1]?.kind === "frame" && viewer2[1].config).toBe(true);
    expect(viewer2[2]?.kind === "frame" && viewer2[2].keyframe).toBe(true);
    expect(viewer2[3]?.kind === "frame" ? viewer2[3].payload[1] : -1).toBe(1);
    expect(viewer2[122]?.kind === "frame" ? viewer2[122].payload[1] : -1).toBe(120);

    // Emit a new keyframe + one delta frame -> tailFrames resets and late joiner gets 4 events.
    pushPacket?.(makeH264Packet(0x66, { keyframe: true }));
    pushPacket?.(makeH264Packet(0x99));
    const viewer2b: MirrorEvent[] = [];
    const unsub2b = iosMirror.subscribe(serial, (event) => viewer2b.push(event));
    expect(viewer2b).toHaveLength(4);
    expect(viewer2b[2]?.kind === "frame" ? viewer2b[2].payload[1] : -1).toBe(0x66);
    expect(viewer2b[3]?.kind === "frame" ? viewer2b[3].payload[1] : -1).toBe(0x99);

    // Drop H.264 capture -> hub seamlessly falls back to JPEG meta + screenshot polling.
    releaseCapture?.(true);
    await waitFor(
      () =>
        viewer1.some((event) => event.kind === "meta" && event.codec === "jpeg") &&
        viewer1.some(
          (event) =>
            event.kind === "frame" &&
            event.payload.byteLength === JPEG_FRAME_1.byteLength &&
            event.payload[0] === 0xff,
        ),
    );

    // Late joiner after fallback receives JPEG meta + latest JPEG frame (zero stale H.264 frames).
    const viewer3: MirrorEvent[] = [];
    const unsub3 = iosMirror.subscribe(serial, (event) => viewer3.push(event));
    expect(viewer3).toHaveLength(2);
    expect(viewer3[0]).toEqual({
      kind: "meta",
      codec: "jpeg",
      width: 414,
      height: 896,
      deviceWidth: 414,
      deviceHeight: 896,
    });
    expect(viewer3[1]?.kind === "frame" ? viewer3[1].payload : null).toEqual(JPEG_FRAME_1);

    unsub1();
    unsub2();
    unsub2b();
    unsub3();
  } finally {
    releaseCapture?.(false);
    streamSpy.mockRestore();
    iosMirror.stopAll();
    await mockMux.stop();
  }
});

test("direct usbmuxd mirror transparently reconnects when WDA closes idle keep-alive control socket", async () => {
  const udid = "00008110-001234567890009F";
  const serial = `ios:${udid}`;
  const { mjpegServerPort } = await ios.allocateIosPorts(udid);
  const socketPath = join(cacheDir, "usbmuxd-idle");

  delete process.env.AGENT_PHONE_APPIUM_URL;
  process.env.AGENT_PHONE_USBMUX_SOCKET = socketPath;

  let mjpegClient: Socket | undefined;
  const mjpegServerSocket = createServer((connection) => {
    mjpegClient = connection;
    connection.once("data", () => {
      connection.write(
        Buffer.concat([
          Buffer.from(
            "HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=BoundaryString\r\n\r\n",
          ),
          Buffer.from(mjpegPart(JPEG_FRAME_1)),
        ]),
      );
    });
  });
  await new Promise<void>((resolve) => mjpegServerSocket.listen(0, "127.0.0.1", resolve));
  const mjpegAddress = mjpegServerSocket.address();
  if (!mjpegAddress || typeof mjpegAddress === "string") throw new Error("unexpected address");

  let statusCount = 0;
  const mockMux = await startMockUsbmuxMirror(
    socketPath,
    udid,
    (call) => {
      if (call.method === "GET" && call.path === "/status") {
        statusCount += 1;
        return { sessionId: `direct-idle-${statusCount}`, value: { ready: true } };
      }
      if (call.path === "/session/direct-idle-1/appium/settings") {
        return { value: {} };
      }
      if (call.path === "/session/direct-idle-1/window/size") {
        return { value: { width: 414, height: 896 } };
      }
      return { value: null };
    },
    { [mjpegServerPort]: mjpegAddress.port },
  );

  try {
    const viewer: MirrorEvent[] = [];
    const unsubscribe = iosMirror.subscribe(serial, (event) => viewer.push(event));
    await waitFor(() => viewer.length >= 2);
    expect(mockMux.connectPorts).toEqual([8100, mjpegServerPort]);

    // Simulate WDA's RoutingHTTPServer dropping the idle keep-alive control socket.
    mockMux.closeWdaSockets();
    await Bun.sleep(20);

    // Next touch tap must reconnect over usbmuxd and retry with the refreshed session prefix.
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "down",
      x: 207,
      y: 448,
      width: 414,
      height: 896,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "up",
      x: 207,
      y: 448,
      width: 414,
      height: 896,
    });
    await waitFor(() =>
      mockMux.wdaCalls.some(
        (call) => call.method === "POST" && call.path === "/session/direct-idle-2/actions",
      ),
    );

    // Drop the idle socket a second time and verify root-level HOME also reconnects and succeeds.
    mockMux.closeWdaSockets();
    await Bun.sleep(20);

    iosMirror.sendInput(serial, { kind: "key", action: "down", keycode: 3, meta: 0 });
    await waitFor(() =>
      mockMux.wdaCalls.some((call) => call.method === "POST" && call.path === "/wda/homescreen"),
    );

    const tapAction = mockMux.wdaCalls.find(
      (call) => call.method === "POST" && call.path === "/session/direct-idle-2/actions",
    );
    const tapActions = (
      tapAction?.body.actions as { actions: Record<string, unknown>[] }[] | undefined
    )?.[0]?.actions;
    expect(tapActions).toEqual([
      { type: "pointerMove", duration: 0, x: 207, y: 448 },
      { type: "pointerDown", button: 0 },
      { type: "pointerUp", button: 0 },
    ]);
    expect(mockMux.connectPorts).toEqual([8100, mjpegServerPort, 8100, 8100]);

    unsubscribe();
  } finally {
    iosMirror.stopAll();
    mjpegClient?.destroy();
    await mockMux.stop();
    await new Promise<void>((resolve) => mjpegServerSocket.close(() => resolve()));
  }
});

test("direct usbmuxd mirror reconnect auto-restarts WDA via wdaRunner.ensureRunning after usbmuxd refusal without dropping the hub", async () => {
  const udid = "00008110-00123456789000A0";
  const serial = `ios:${udid}`;
  const ports = await ios.allocateIosPorts(udid);
  const socketPath = join(cacheDir, "usbmuxd-auto");

  delete process.env.AGENT_PHONE_APPIUM_URL;
  delete process.env.AGENT_PHONE_IOS_AUTOSTART;
  process.env.AGENT_PHONE_USBMUX_SOCKET = socketPath;

  let mjpegClient: Socket | undefined;
  const mjpegServerSocket = createServer((connection) => {
    mjpegClient = connection;
    connection.once("data", () => {
      connection.write(
        Buffer.concat([
          Buffer.from(
            "HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=BoundaryString\r\n\r\n",
          ),
          Buffer.from(mjpegPart(JPEG_FRAME_1)),
        ]),
      );
    });
  });
  await new Promise<void>((resolve) => mjpegServerSocket.listen(0, "127.0.0.1", resolve));
  const mjpegAddress = mjpegServerSocket.address();
  if (!mjpegAddress || typeof mjpegAddress === "string") throw new Error("unexpected address");

  let statusCount = 0;
  const mockMux = await startMockUsbmuxMirror(
    socketPath,
    udid,
    (call) => {
      if (call.method === "GET" && call.path === "/status") {
        statusCount += 1;
        return { sessionId: `direct-restart-${statusCount}`, value: { ready: true } };
      }
      if (call.path === "/session/direct-restart-1/appium/settings") {
        return { value: {} };
      }
      if (call.path === "/session/direct-restart-1/window/size") {
        return { value: { width: 414, height: 896 } };
      }
      return { value: null };
    },
    { [ports.mjpegServerPort]: mjpegAddress.port },
  );

  const ensureCalls: Array<{ udid: string; physical: boolean; wdaLocalPort: number }> = [];
  const ensureSpy = spyOn(wdaRunner, "ensureRunning").mockImplementation(
    async (requestedUdid, physical, requestedPorts) => {
      ensureCalls.push({
        udid: requestedUdid,
        physical,
        wdaLocalPort: requestedPorts.wdaLocalPort,
      });
      mockMux.setWdaReachable(true);
      return true;
    },
  );

  try {
    const viewer: MirrorEvent[] = [];
    const unsubscribe = iosMirror.subscribe(serial, (event) => viewer.push(event));
    await waitFor(() => viewer.length >= 2);
    expect(iosMirror.activeCount()).toBe(1);

    // Simulate macOS USB re-enumeration killing the WDA tunnel (usbmuxd Result 3).
    mockMux.setWdaReachable(false);
    mockMux.closeWdaSockets();
    await Bun.sleep(20);

    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "down",
      x: 207,
      y: 448,
      width: 414,
      height: 896,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "up",
      x: 207,
      y: 448,
      width: 414,
      height: 896,
    });

    await waitFor(() =>
      mockMux.wdaCalls.some(
        (call) => call.method === "POST" && call.path === "/session/direct-restart-2/actions",
      ),
    );

    expect(ensureCalls).toEqual([{ udid, physical: true, wdaLocalPort: ports.wdaLocalPort }]);
    expect(iosMirror.activeCount()).toBe(1);
    expect(viewer.some((event) => event.kind === "error" || event.kind === "closed")).toBe(false);

    // Video stream remained alive throughout WDA recovery.
    mjpegClient?.write(Buffer.from(mjpegPart(JPEG_FRAME_2)));
    await waitFor(() => viewer.length >= 3);
    expect(viewer[2]?.kind === "frame" ? viewer[2].payload : null).toEqual(JPEG_FRAME_2);

    unsubscribe();
  } finally {
    ensureSpy.mockRestore();
    iosMirror.stopAll();
    mjpegClient?.destroy();
    await mockMux.stop();
    await new Promise<void>((resolve) => mjpegServerSocket.close(() => resolve()));
  }
});

test("USB H.264 capture starts before WDA and auto-starts WDA in the background on header", async () => {
  if (process.platform !== "darwin") return;

  const udid = "00008110-00123456789000A1";
  const serial = `ios:${udid}`;
  const socketPath = join(cacheDir, "usbmuxd-warm");

  delete process.env.AGENT_PHONE_APPIUM_URL;
  delete process.env.AGENT_PHONE_IOS_AUTOSTART;
  process.env.AGENT_PHONE_USBMUX_SOCKET = socketPath;
  process.env.AGENT_PHONE_IOS_CAPTURE = "1";

  let statusCount = 0;
  const mockMux = await startMockUsbmuxMirror(socketPath, udid, (call) => {
    if (call.method === "GET" && call.path === "/status") {
      statusCount += 1;
      return { sessionId: `direct-h264-recover-${statusCount}`, value: { ready: true } };
    }
    if (call.path === "/session/direct-h264-recover-1/appium/settings") {
      return { value: {} };
    }
    if (call.path === "/session/direct-h264-recover-1/window/size") {
      return { value: { width: 414, height: 896 } };
    }
    return { value: null };
  });

  let ensureCount = 0;
  const ensureSpy = spyOn(wdaRunner, "ensureRunning").mockImplementation(async () => {
    ensureCount += 1;
    mockMux.setWdaReachable(true);
    return true;
  });

  let releaseCapture: ((value: boolean) => void) | undefined;
  const streamSpy = spyOn(iosCapture, "streamH264").mockImplementation(async (options) => {
    // CoreMediaIO starts first while WDA is not yet running on the USB device.
    mockMux.setWdaReachable(false);
    options.onHeader({ width: 828, height: 1792 });
    return new Promise<boolean>((resolve) => {
      releaseCapture = resolve;
      options.signal.addEventListener("abort", () => resolve(true), { once: true });
    });
  });

  try {
    const viewer: MirrorEvent[] = [];
    const unsubscribe = iosMirror.subscribe(serial, (event) => viewer.push(event));

    // Wait for H.264 meta and background WDA autostart without sending any user input yet.
    await waitFor(() => viewer.some((event) => event.kind === "meta" && event.codec === "h264"));
    await waitFor(() => ensureCount === 1 && statusCount === 1);

    // Subsequent touch input uses the background-started WDA session with zero extra restarts.
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "down",
      x: 207,
      y: 448,
      width: 414,
      height: 896,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "up",
      x: 207,
      y: 448,
      width: 414,
      height: 896,
    });
    await waitFor(() =>
      mockMux.wdaCalls.some(
        (call) => call.method === "POST" && call.path === "/session/direct-h264-recover-1/actions",
      ),
    );

    expect(ensureCount).toBe(1);
    expect(statusCount).toBe(1);
    expect(iosMirror.activeCount()).toBe(1);
    expect(viewer.some((event) => event.kind === "error" || event.kind === "closed")).toBe(false);

    unsubscribe();
  } finally {
    releaseCapture?.(false);
    streamSpy.mockRestore();
    ensureSpy.mockRestore();
    iosMirror.stopAll();
    await mockMux.stop();
  }
});

test("directRequest recovers from HTTP 404 invalid session id by forcing POST /session, re-applying settings, and retrying input", async () => {
  const udid = "00008110-00123456789000A2";
  const serial = `ios:${udid}`;
  const { mjpegServerPort } = await ios.allocateIosPorts(udid);
  const socketPath = join(cacheDir, "usbmuxd-stale-session");

  delete process.env.AGENT_PHONE_APPIUM_URL;
  process.env.AGENT_PHONE_USBMUX_SOCKET = socketPath;

  let mjpegClient: Socket | undefined;
  const mjpegServerSocket = createServer((connection) => {
    mjpegClient = connection;
    connection.once("data", () => {
      connection.write(
        Buffer.concat([
          Buffer.from(
            "HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=BoundaryString\r\n\r\n",
          ),
          Buffer.from(mjpegPart(JPEG_FRAME_1)),
        ]),
      );
    });
  });
  await new Promise<void>((resolve) => mjpegServerSocket.listen(0, "127.0.0.1", resolve));
  const mjpegAddress = mjpegServerSocket.address();
  if (!mjpegAddress || typeof mjpegAddress === "string") throw new Error("unexpected address");

  let activeSessionId = "stale-session-1";
  let sessionCreateCount = 0;
  let statusCalls = 0;
  let forceUnrecoverableActionError = false;
  const mockMux = await startMockUsbmuxMirror(
    socketPath,
    udid,
    (call) => {
      if (call.method === "GET" && call.path === "/status") {
        statusCalls += 1;
        // Simulate WDA still reporting the stale session ID on /status.
        return { sessionId: "stale-session-1", value: { ready: true } };
      }
      if (call.method === "POST" && call.path === "/session") {
        sessionCreateCount += 1;
        activeSessionId = `fresh-session-${sessionCreateCount}`;
        return { sessionId: activeSessionId, value: { sessionId: activeSessionId } };
      }
      if (call.path === `/session/${activeSessionId}/window/size`) {
        return { value: { width: 414, height: 896 } };
      }
      if (call.path === `/session/${activeSessionId}/appium/settings`) {
        return { value: {} };
      }
      if (call.path === "/session/stale-session-1/actions") {
        return {
          status: 404,
          value: { error: "invalid session id", message: "Session does not exist" },
        };
      }
      if (call.path === `/session/${activeSessionId}/actions`) {
        if (forceUnrecoverableActionError) {
          return {
            status: 500,
            value: { error: "unknown error", message: "Simulated WDA failure" },
          };
        }
        return { value: null };
      }
      if (call.path === `/session/${activeSessionId}/wda/keys`) {
        return {
          status: 404,
          value: { error: "no such element", message: "no active element" },
        };
      }
      return { value: null };
    },
    { [mjpegServerPort]: mjpegAddress.port },
  );

  const stderrLines: string[] = [];
  const stderrSpy = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    stderrLines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);

  try {
    const viewer: MirrorEvent[] = [];
    const unsubscribe = iosMirror.subscribe(serial, (event) => viewer.push(event));
    await waitFor(() => viewer.length >= 2);
    expect(statusCalls).toBe(1);

    // Send a tap against stale-session-1; WDA returns HTTP 404 invalid session id.
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "down",
      x: 207,
      y: 448,
      width: 414,
      height: 896,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "up",
      x: 207,
      y: 448,
      width: 414,
      height: 896,
    });

    await waitFor(() =>
      mockMux.wdaCalls.some(
        (call) => call.method === "POST" && call.path === "/session/fresh-session-1/actions",
      ),
    );

    // Reconnect bypassed /status (still 1 call), created a fresh session via POST /session, and re-applied mirror settings.
    expect(statusCalls).toBe(1);
    expect(sessionCreateCount).toBe(1);
    const freshSettingsCall = mockMux.wdaCalls.find(
      (call) => call.method === "POST" && call.path === "/session/fresh-session-1/appium/settings",
    );
    expect(freshSettingsCall?.body).toEqual({
      settings: {
        waitForIdleTimeout: 0,
        animationCoolOffTimeout: 0,
        mjpegServerFramerate: 60,
        mjpegServerScreenshotQuality: 80,
        mjpegScalingFactor: 100,
      },
    });

    // Verify 404 no such element does NOT trigger a stale-session reconnect.
    iosMirror.sendInput(serial, { kind: "paste", text: "Check active element" });
    await waitFor(() =>
      mockMux.wdaCalls.some(
        (call) =>
          call.method === "POST" && call.path === "/session/fresh-session-1/wda/setPasteboard",
      ),
    );
    expect(sessionCreateCount).toBe(1);

    // Verify non-recoverable input errors log structured JSON to stderr instead of failing silently.
    forceUnrecoverableActionError = true;
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "down",
      x: 100,
      y: 100,
      width: 414,
      height: 896,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "up",
      x: 100,
      y: 100,
      width: 414,
      height: 896,
    });
    await waitFor(() => stderrLines.some((line) => line.includes("ios.mirror.input.failed")));
    const logged = JSON.parse(
      stderrLines.find((line) => line.includes("ios.mirror.input.failed")) ?? "{}",
    ) as Record<string, unknown>;
    expect(logged).toEqual({
      event: "ios.mirror.input.failed",
      serial,
      error: "Simulated WDA failure",
    });

    unsubscribe();
  } finally {
    stderrSpy.mockRestore();
    iosMirror.stopAll();
    mjpegClient?.destroy();
    await mockMux.stop();
    await new Promise<void>((resolve) => mjpegServerSocket.close(() => resolve()));
  }
});

test("macOS USB H.264 capture starts before WDA, streams immediately, and queues early touches until /window/size resolves", async () => {
  if (process.platform !== "darwin") return;

  const udid = "00008110-00123456789000A3";
  const serial = `ios:${udid}`;
  const socketPath = join(cacheDir, "usbmuxd-h264-order");

  delete process.env.AGENT_PHONE_APPIUM_URL;
  process.env.AGENT_PHONE_USBMUX_SOCKET = socketPath;
  process.env.AGENT_PHONE_IOS_CAPTURE = "1";

  const order: string[] = [];
  let releaseWindowSize: (() => void) | undefined;
  const windowSizeGate = new Promise<void>((resolve) => {
    releaseWindowSize = resolve;
  });
  let notifyWindowSizeRequested: (() => void) | undefined;
  const windowSizeRequested = new Promise<void>((resolve) => {
    notifyWindowSizeRequested = resolve;
  });

  const mockMux = await startMockUsbmuxMirror(socketPath, udid, async (call) => {
    if (call.method === "GET" && call.path === "/status") {
      order.push("wda.status");
      return { sessionId: "direct-order-1", value: { ready: true } };
    }
    if (call.path === "/session/direct-order-1/appium/settings") {
      return { value: {} };
    }
    if (call.path === "/session/direct-order-1/window/size") {
      notifyWindowSizeRequested?.();
      await windowSizeGate;
      // 3x iPhone (1179x2556 pixels -> 393x852 logical points, differing from initial /2 estimate 590x1278).
      return { value: { width: 393, height: 852 } };
    }
    return { value: null };
  });

  let releaseCapture: ((value: boolean) => void) | undefined;
  const streamSpy = spyOn(iosCapture, "streamH264").mockImplementation(async (options) => {
    order.push("capture.start");
    expect(mockMux.connectPorts).toEqual([]);
    options.onHeader({ width: 1179, height: 2556 });
    const header = new Uint8Array(12);
    const view = new DataView(header.buffer);
    view.setBigUint64(0, PACKET_FLAG_KEY_FRAME, false);
    view.setUint32(8, 2, false);
    options.onPacket({
      kind: "frame",
      header,
      payload: new Uint8Array([0x00, 0x65]),
      config: false,
      keyframe: true,
    });
    return new Promise<boolean>((resolve) => {
      releaseCapture = resolve;
      options.signal.addEventListener("abort", () => resolve(true), { once: true });
    });
  });

  try {
    const viewer: MirrorEvent[] = [];
    const unsubscribe = iosMirror.subscribe(serial, (event) => viewer.push(event));

    // H.264 meta and first frame stream immediately while WDA /window/size is still blocked.
    await waitFor(() => viewer.length >= 2);
    expect(viewer[0]).toEqual({
      kind: "meta",
      codec: "h264",
      width: 1179,
      height: 2556,
      deviceWidth: 590,
      deviceHeight: 1278,
    });
    expect(viewer[1]?.kind).toBe("frame");

    await windowSizeRequested;
    expect(order).toEqual(["capture.start", "wda.status"]);

    // Send a center tap while WDA is still finishing startup (before /window/size resolves).
    expect(
      iosMirror.sendInput(serial, {
        kind: "touch",
        action: "down",
        x: 590,
        y: 1278,
        width: 1179,
        height: 2556,
      }),
    ).toBe(true);
    expect(
      iosMirror.sendInput(serial, {
        kind: "touch",
        action: "up",
        x: 590,
        y: 1278,
        width: 1179,
        height: 2556,
      }),
    ).toBe(true);

    // Unblock WDA startup: viewer receives updated logical dimensions and queued tap uses exact 393x852 points.
    releaseWindowSize?.();
    await waitFor(
      () =>
        mockMux.wdaCalls.some(
          (call) => call.method === "POST" && call.path === "/session/direct-order-1/actions",
        ) &&
        viewer.some(
          (event) =>
            event.kind === "meta" &&
            event.codec === "h264" &&
            event.deviceWidth === 393 &&
            event.deviceHeight === 852,
        ),
    );

    const tapCall = mockMux.wdaCalls.find(
      (call) => call.method === "POST" && call.path === "/session/direct-order-1/actions",
    );
    const tapActions = (
      tapCall?.body.actions as { actions: Record<string, unknown>[] }[] | undefined
    )?.[0]?.actions;
    expect(tapActions).toEqual([
      { type: "pointerMove", duration: 0, x: 197, y: 426 },
      { type: "pointerDown", button: 0 },
      { type: "pointerUp", button: 0 },
    ]);

    unsubscribe();
  } finally {
    releaseWindowSize?.();
    releaseCapture?.(false);
    streamSpy.mockRestore();
    iosMirror.stopAll();
    await mockMux.stop();
  }
});

type RecordedHidEvent =
  | { kind: "digitizer"; x: number; y: number; eventType: string; timestampMs: number }
  | { kind: "tap"; x: number; y: number; holdMs: number }
  | {
      kind: "drag";
      startX: number;
      startY: number;
      endX: number;
      endY: number;
      steps?: number;
      durationMs?: number;
    }
  | { kind: "button"; name: string };

function createMockHidClient(): {
  client: IosHidClient;
  events: RecordedHidEvent[];
  setOpen: (open: boolean) => void;
  closeCount: () => number;
} {
  let open = true;
  let closedTimes = 0;
  const events: RecordedHidEvent[] = [];

  const client: IosHidClient = {
    endpoint: { host: "::1", rsdPort: 58783, indigoPort: 58900 },
    get isOpen() {
      return open;
    },
    sendDigitizer(normalizedX, normalizedY, eventType) {
      if (!open) throw new Error("hid_closed");
      events.push({
        kind: "digitizer",
        x: normalizedX,
        y: normalizedY,
        eventType,
        timestampMs: performance.now(),
      });
    },
    sendButton() {
      if (!open) throw new Error("hid_closed");
    },
    async tap(normalizedX, normalizedY, holdMs = 30) {
      if (!open) throw new Error("hid_closed");
      events.push({ kind: "tap", x: normalizedX, y: normalizedY, holdMs });
    },
    async drag(startX, startY, endX, endY, options) {
      if (!open) throw new Error("hid_closed");
      events.push({
        kind: "drag",
        startX,
        startY,
        endX,
        endY,
        steps: options?.steps,
        durationMs: options?.durationMs,
      });
    },
    async pressButton() {
      if (!open) throw new Error("hid_closed");
    },
    async pressHome() {
      if (!open) throw new Error("hid_closed");
      events.push({ kind: "button", name: "home" });
    },
    async pressAppSwitcher() {
      if (!open) throw new Error("hid_closed");
      events.push({ kind: "button", name: "appSwitcher" });
    },
    async pressVolumeUp() {
      if (!open) throw new Error("hid_closed");
      events.push({ kind: "button", name: "volumeUp" });
    },
    async pressVolumeDown() {
      if (!open) throw new Error("hid_closed");
      events.push({ kind: "button", name: "volumeDown" });
    },
    async pressLock() {
      if (!open) throw new Error("hid_closed");
      events.push({ kind: "button", name: "lock" });
    },
    async flushAndClose() {
      open = false;
      closedTimes += 1;
    },
    close() {
      open = false;
      closedTimes += 1;
    },
  };

  return {
    client,
    events,
    setOpen: (nextOpen: boolean) => {
      open = nextOpen;
    },
    closeCount: () => closedTimes,
  };
}

test("HID-backed mirror streams real-time 60Hz drag, delays synthetic click END, handles bottom bar, scroll, buttons, and Back", async () => {
  const udid = "00008110-00123456789000H1";
  const serial = `ios:${udid}`;
  const sockPath = join(cacheDir, "usbmuxd-hid-1");

  delete process.env.AGENT_PHONE_APPIUM_URL;
  process.env.AGENT_PHONE_USBMUX_SOCKET = sockPath;
  process.env.AGENT_PHONE_IOS_HID = "1";

  const mockHid = createMockHidClient();
  const hidConnectSpy = spyOn(iosHid, "connect").mockResolvedValue(mockHid.client);

  let sourceXml =
    '<App><XCUIElementTypeNavigationBar><XCUIElementTypeButton name="Back" enabled="true" x="8" y="44" width="60" height="44" /></XCUIElementTypeNavigationBar></App>';

  const mockMux = await startMockUsbmuxMirror(sockPath, udid, (call) => {
    if (call.method === "GET" && call.path === "/status") {
      return { sessionId: "direct-hid-1", value: { ready: true } };
    }
    if (call.path === "/session/direct-hid-1/appium/settings") {
      return { value: {} };
    }
    if (call.path === "/session/direct-hid-1/window/size") {
      return { value: { width: 400, height: 800 } };
    }
    if (call.path === "/screenshot") {
      return { value: Buffer.from(JPEG_FRAME_1).toString("base64") };
    }
    if (call.path === "/source?format=xml&excluded_attributes=visible") {
      return { value: sourceXml };
    }
    return { value: null };
  });

  try {
    const events: MirrorEvent[] = [];
    const unsubscribe = iosMirror.subscribe(serial, (event) => events.push(event));
    await waitFor(() => events.length >= 2 && hidConnectSpy.mock.calls.length === 1);
    await Bun.sleep(10);

    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "down",
      x: 100,
      y: 400,
      width: 400,
      height: 800,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "move",
      x: 150,
      y: 350,
      width: 400,
      height: 800,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "move",
      x: 200,
      y: 300,
      width: 400,
      height: 800,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "up",
      x: 200,
      y: 300,
      width: 400,
      height: 800,
    });

    expect(
      mockHid.events.map((event) =>
        event.kind === "digitizer"
          ? { kind: event.kind, x: event.x, y: event.y, eventType: event.eventType }
          : event,
      ),
    ).toEqual([
      { kind: "digitizer", x: 0.25, y: 0.5, eventType: "start" },
      { kind: "digitizer", x: 0.375, y: 0.4375, eventType: "move" },
      { kind: "digitizer", x: 0.5, y: 0.375, eventType: "move" },
      { kind: "digitizer", x: 0.5, y: 0.375, eventType: "end" },
    ]);

    mockHid.events.length = 0;
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "down",
      x: 200,
      y: 400,
      width: 400,
      height: 800,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "up",
      x: 200,
      y: 400,
      width: 400,
      height: 800,
    });
    expect(mockHid.events).toHaveLength(1);
    await waitFor(() => mockHid.events.length === 2);
    const startEvent = mockHid.events[0];
    const endEvent = mockHid.events[1];
    expect(startEvent?.kind === "digitizer" && startEvent.eventType === "start").toBe(true);
    expect(endEvent?.kind === "digitizer" && endEvent.eventType === "end").toBe(true);
    if (startEvent?.kind === "digitizer" && endEvent?.kind === "digitizer") {
      expect(endEvent.timestampMs - startEvent.timestampMs).toBeGreaterThanOrEqual(20);
    }

    mockHid.events.length = 0;
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "down",
      x: 200,
      y: 780,
      width: 400,
      height: 800,
    });
    expect(mockHid.events).toHaveLength(0);
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "up",
      x: 200,
      y: 650,
      width: 400,
      height: 800,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "down",
      x: 200,
      y: 780,
      width: 400,
      height: 800,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "up",
      x: 200,
      y: 780,
      width: 400,
      height: 800,
    });

    iosMirror.sendInput(serial, {
      kind: "scroll",
      x: 200,
      y: 400,
      width: 400,
      height: 800,
      hScroll: 0,
      vScroll: -1,
    });

    for (const keycode of [3, 187, 24, 25, 223, 224, 4]) {
      iosMirror.sendInput(serial, { kind: "key", action: "down", keycode, meta: 0 });
    }

    await waitFor(
      () =>
        mockHid.events.some((event) => event.kind === "tap" && event.x < 0.2) &&
        mockMux.wdaCalls.some((call) => call.path === "/session/direct-hid-1/wda/unlock"),
    );

    expect(mockHid.events).toEqual([
      { kind: "button", name: "home" },
      { kind: "tap", x: 0.5, y: 0.975, holdMs: 30 },
      {
        kind: "drag",
        startX: 0.5,
        startY: 0.575,
        endX: 0.5,
        endY: 0.425,
        steps: 6,
        durationMs: 90,
      },
      { kind: "button", name: "home" },
      { kind: "button", name: "appSwitcher" },
      { kind: "button", name: "volumeUp" },
      { kind: "button", name: "volumeDown" },
      { kind: "button", name: "lock" },
      { kind: "tap", x: 38 / 400, y: 66 / 800, holdMs: 30 },
    ]);
    expect(mockMux.wdaCalls.some((call) => call.path.endsWith("/actions"))).toBe(false);
    expect(mockMux.wdaCalls.some((call) => call.path === "/wda/homescreen")).toBe(false);

    sourceXml = "<App></App>";
    iosMirror.sendInput(serial, { kind: "key", action: "down", keycode: 4, meta: 0 });
    await waitFor(() =>
      mockMux.wdaCalls.some(
        (call) => call.path === "/session/direct-hid-1/wda/dragfromtoforduration",
      ),
    );

    unsubscribe();
    expect(mockHid.closeCount()).toBe(1);
  } finally {
    hidConnectSpy.mockRestore();
    iosMirror.stopAll();
    await mockMux.stop();
  }
});

test("HID falls back seamlessly to WDA when unavailable or dropped mid-session and attempts one background reconnect", async () => {
  const udid = "00008110-00123456789000H2";
  const serial = `ios:${udid}`;
  const sockPath = join(cacheDir, "usbmuxd-hid-fallback");

  delete process.env.AGENT_PHONE_APPIUM_URL;
  process.env.AGENT_PHONE_USBMUX_SOCKET = sockPath;
  process.env.AGENT_PHONE_IOS_HID = "1";

  const firstHid = createMockHidClient();
  const secondHid = createMockHidClient();
  let connectAttempt = 0;
  const hidConnectSpy = spyOn(iosHid, "connect").mockImplementation(async () => {
    connectAttempt += 1;
    return connectAttempt === 1 ? firstHid.client : secondHid.client;
  });

  const mockMux = await startMockUsbmuxMirror(sockPath, udid, (call) => {
    if (call.method === "GET" && call.path === "/status") {
      return { sessionId: "direct-hid-fb", value: { ready: true } };
    }
    if (call.path === "/session/direct-hid-fb/appium/settings") {
      return { value: {} };
    }
    if (call.path === "/session/direct-hid-fb/window/size") {
      return { value: { width: 400, height: 800 } };
    }
    if (call.path === "/screenshot") {
      return { value: Buffer.from(JPEG_FRAME_1).toString("base64") };
    }
    return { value: null };
  });

  try {
    const events: MirrorEvent[] = [];
    const unsubscribe = iosMirror.subscribe(serial, (event) => events.push(event));
    await waitFor(() => events.length >= 2 && connectAttempt === 1);
    await Bun.sleep(10);

    firstHid.setOpen(false);
    iosMirror.sendInput(serial, { kind: "key", action: "down", keycode: 3, meta: 0 });
    await waitFor(
      () =>
        mockMux.wdaCalls.some((call) => call.path === "/wda/homescreen") && connectAttempt === 2,
    );
    await Bun.sleep(15);

    iosMirror.sendInput(serial, { kind: "key", action: "down", keycode: 3, meta: 0 });
    await waitFor(() => secondHid.events.some((event) => event.kind === "button"));
    expect(secondHid.events).toEqual([{ kind: "button", name: "home" }]);

    unsubscribe();
    expect(secondHid.closeCount()).toBe(1);
  } finally {
    hidConnectSpy.mockRestore();
    iosMirror.stopAll();
    await mockMux.stop();
  }
});

test("macOS zero-WDA watch streams H.264, updates dimensions via getDisplayInfo, retries HID after CoreMediaIO reset, and routes Back/paste without WDA", async () => {
  if (process.platform !== "darwin") return;

  const udid = "00008110-00123456789000Z1";
  const serial = `ios:${udid}`;

  process.env.AGENT_PHONE_USBMUX_SOCKET = join(cacheDir, "missing-usbmuxd");
  process.env.AGENT_PHONE_APPIUM_URL = "http://127.0.0.1:1";
  process.env.AGENT_PHONE_IOS_DIRECT = "1";
  process.env.AGENT_PHONE_IOS_CAPTURE = "1";
  process.env.AGENT_PHONE_IOS_AUTOSTART = "0";
  process.env.AGENT_PHONE_IOS_HID = "1";

  const mockHid = createMockHidClient();
  let hidConnectAttempts = 0;
  const hidConnectSpy = spyOn(iosHid, "connect").mockImplementation(async () => {
    hidConnectAttempts += 1;
    if (hidConnectAttempts === 1) {
      throw new Error("utun_reset_after_coremediaio");
    }
    return mockHid.client;
  });
  const displayInfoSpy = spyOn(iosHid, "getDisplayInfo").mockResolvedValue({
    nativeWidth: 1179,
    nativeHeight: 2556,
    width: 393,
    height: 852,
    pointScale: 3,
    screenOn: true,
  });
  const pastedTexts: string[] = [];
  const pasteboardSpy = spyOn(iosHid, "setPasteboardText").mockImplementation(
    async (_targetUdid, text) => {
      pastedTexts.push(text);
    },
  );
  const stderrLines: string[] = [];
  const stderrSpy = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderrLines.push(String(chunk));
    return true;
  });

  let releaseCapture: ((value: boolean) => void) | undefined;
  const streamSpy = spyOn(iosCapture, "streamH264").mockImplementation(async (options) => {
    options.onHeader({ width: 1179, height: 2556 });
    const header = new Uint8Array(12);
    new DataView(header.buffer).setBigUint64(0, PACKET_FLAG_CONFIG | PACKET_FLAG_KEY_FRAME, false);
    new DataView(header.buffer).setUint32(8, 4, false);
    options.onPacket({
      kind: "frame",
      header,
      payload: new Uint8Array([0x00, 0x00, 0x00, 0x01]),
      config: true,
      keyframe: true,
    });
    return new Promise<boolean>((resolve) => {
      releaseCapture = resolve;
      options.signal.addEventListener("abort", () => resolve(true), { once: true });
    });
  });

  try {
    const events: MirrorEvent[] = [];
    const unsubscribe = iosMirror.subscribe(serial, (event) => events.push(event));

    await waitFor(
      () =>
        hidConnectAttempts === 2 &&
        events.some(
          (event) =>
            event.kind === "meta" &&
            event.codec === "h264" &&
            event.deviceWidth === 393 &&
            event.deviceHeight === 852,
        ),
      4_000,
    );
    await Bun.sleep(20);

    expect(stderrLines.some((line) => line.includes("ios.mirror.input.failed"))).toBe(false);

    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "down",
      x: 100,
      y: 200,
      width: 393,
      height: 852,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "move",
      x: 200,
      y: 300,
      width: 393,
      height: 852,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "up",
      x: 200,
      y: 300,
      width: 393,
      height: 852,
    });
    iosMirror.sendInput(serial, { kind: "key", action: "down", keycode: 3, meta: 0 });
    iosMirror.sendInput(serial, { kind: "key", action: "down", keycode: 4, meta: 0 });
    iosMirror.sendInput(serial, { kind: "paste", text: "Zero-WDA paste" });

    await waitFor(() => pastedTexts.length === 1);
    expect(pastedTexts).toEqual(["Zero-WDA paste"]);
    expect(
      mockHid.events.some(
        (event) =>
          event.kind === "drag" &&
          event.startX === 0.02 &&
          event.startY === 0.5 &&
          event.endX === 0.8 &&
          event.endY === 0.5 &&
          event.steps === 10 &&
          event.durationMs === 160,
      ),
    ).toBe(true);
    expect(mockHid.events.some((event) => event.kind === "button" && event.name === "home")).toBe(
      true,
    );
    expect(stderrLines.some((line) => line.includes("ios.mirror.input.failed"))).toBe(false);

    unsubscribe();
    expect(mockHid.closeCount()).toBe(1);
  } finally {
    releaseCapture?.(true);
    streamSpy.mockRestore();
    hidConnectSpy.mockRestore();
    displayInfoSpy.mockRestore();
    pasteboardSpy.mockRestore();
    stderrSpy.mockRestore();
    iosMirror.stopAll();
  }
});

test("zero-WDA fallback watch streams CoreDevice ScreenCapture PNG frames + IndigoHID + Pasteboard with WDA disabled", async () => {
  const udid = "00008110-00123456789000Z2";
  const serial = `ios:${udid}`;

  process.env.AGENT_PHONE_USBMUX_SOCKET = join(cacheDir, "missing-usbmuxd");
  process.env.AGENT_PHONE_APPIUM_URL = "http://127.0.0.1:1";
  process.env.AGENT_PHONE_IOS_DIRECT = "1";
  process.env.AGENT_PHONE_IOS_CAPTURE = "0";
  process.env.AGENT_PHONE_IOS_AUTOSTART = "0";
  process.env.AGENT_PHONE_IOS_HID = "1";

  const mockHid = createMockHidClient();
  let captureOpen = true;
  let captureCloseCount = 0;
  let captureCalls = 0;

  const openScreenCaptureSpy = spyOn(iosHid, "openScreenCapture").mockResolvedValue({
    get isOpen() {
      return captureOpen;
    },
    async capture() {
      captureCalls += 1;
      return new Uint8Array(PNG_FRAME);
    },
    close() {
      if (!captureOpen) return;
      captureOpen = false;
      captureCloseCount += 1;
    },
  });
  const displayInfoSpy = spyOn(iosHid, "getDisplayInfo").mockResolvedValue({
    nativeWidth: 828,
    nativeHeight: 1792,
    width: 414,
    height: 896,
    pointScale: 2,
    screenOn: true,
  });
  const hidConnectSpy = spyOn(iosHid, "connect").mockResolvedValue(mockHid.client);
  const pastedTexts: string[] = [];
  const pasteboardSpy = spyOn(iosHid, "setPasteboardText").mockImplementation(
    async (_targetUdid, text) => {
      pastedTexts.push(text);
    },
  );

  try {
    const events: MirrorEvent[] = [];
    const unsubscribe = iosMirror.subscribe(serial, (event) => events.push(event));

    await waitFor(
      () =>
        events.filter((event) => event.kind === "frame").length >= 2 &&
        hidConnectSpy.mock.calls.length === 1,
    );

    expect(events[0]).toEqual({
      kind: "meta",
      codec: "jpeg",
      width: 828,
      height: 1792,
      deviceWidth: 414,
      deviceHeight: 896,
    });
    const firstFrame = events[1];
    expect(firstFrame?.kind).toBe("frame");
    if (firstFrame?.kind === "frame") {
      expect(firstFrame.payload).toEqual(new Uint8Array(PNG_FRAME));
    }
    expect(captureCalls).toBeGreaterThanOrEqual(2);

    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "down",
      x: 207,
      y: 448,
      width: 414,
      height: 896,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "move",
      x: 207,
      y: 300,
      width: 414,
      height: 896,
    });
    iosMirror.sendInput(serial, {
      kind: "touch",
      action: "up",
      x: 207,
      y: 300,
      width: 414,
      height: 896,
    });
    iosMirror.sendInput(serial, {
      kind: "scroll",
      x: 207,
      y: 448,
      width: 414,
      height: 896,
      hScroll: 0,
      vScroll: -1,
    });
    for (const keycode of [3, 187, 223, 4]) {
      iosMirror.sendInput(serial, { kind: "key", action: "down", keycode, meta: 0 });
    }
    iosMirror.sendInput(serial, { kind: "paste", text: "Pi Zero-WDA" });

    await waitFor(() => pastedTexts.length === 1);
    expect(pastedTexts).toEqual(["Pi Zero-WDA"]);
    expect(
      mockHid.events.filter((event) => event.kind === "button").map((event) => event.name),
    ).toEqual(["home", "appSwitcher", "lock"]);
    expect(
      mockHid.events.some(
        (event) =>
          event.kind === "drag" &&
          event.startX === 0.02 &&
          event.endX === 0.8 &&
          event.steps === 10 &&
          event.durationMs === 160,
      ),
    ).toBe(true);
    expect(events.some((event) => event.kind === "error")).toBe(false);

    unsubscribe();
    expect(captureCloseCount).toBe(1);
    expect(mockHid.closeCount()).toBe(1);
  } finally {
    openScreenCaptureSpy.mockRestore();
    displayInfoSpy.mockRestore();
    hidConnectSpy.mockRestore();
    pasteboardSpy.mockRestore();
    iosMirror.stopAll();
  }
});
