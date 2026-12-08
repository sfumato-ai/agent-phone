import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ios from "../src/ios";
import * as iosMirror from "../src/ios-mirror";
import type { MirrorEvent } from "../src/types";
import * as usbmux from "../src/usbmux";

const ELEMENT_ID_KEY = "element-6066-11e4-a52e-4f735466cecf";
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

  // Verify pointer actions: only tap uses fast /actions.
  const actionBodies = calls
    .filter((c) => c.path.endsWith("/actions"))
    .map((c) => (c.body.actions as { actions: Record<string, unknown>[] }[])[0]?.actions);
  expect(actionBodies).toEqual([
    [
      { type: "pointerMove", duration: 0, x: 195, y: 422 },
      { type: "pointerDown", button: 0 },
      { type: "pointerUp", button: 0 },
    ],
  ]);

  // Verify execute/sync calls: drag, scroll, hardware buttons, BACK edge-drag, and setPasteboard (no RECENTS).
  const execBodies = calls.filter((c) => c.path.endsWith("/execute/sync")).map((c) => c.body);
  expect(execBodies).toEqual([
    {
      script: "mobile: dragFromToForDuration",
      args: [{ fromX: 100, fromY: 600, toX: 100, toY: 200, duration: 0.05 }],
    },
    {
      script: "mobile: dragFromToForDuration",
      args: [{ fromX: 195, fromY: 542, toX: 195, toY: 302, duration: 0.05 }],
    },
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
): Promise<{ wdaCalls: Call[]; connectPorts: number[]; stop: () => Promise<void> }> {
  const wdaCalls: Call[] = [];
  const connectPorts: number[] = [];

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
          const targetPort = devicePort === 8100 ? wdaPort : mjpegRoutes?.[devicePort];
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

  let activeElement: Record<string, unknown> | null = { [ELEMENT_ID_KEY]: "wda-input" };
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
      if (call.path === "/session/direct-mirror-1/element/active") {
        if (!activeElement) {
          return {
            status: 404,
            value: { error: "no such element", message: "no active element" },
          };
        }
        return { value: activeElement };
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

    // Hardware keys + ignored Android keys + printable key + text + paste.
    for (const keycode of [3, 24, 25, 223, 224, 4, 187]) {
      iosMirror.sendInput(serial, { kind: "key", action: "down", keycode, meta: 0 });
      iosMirror.sendInput(serial, { kind: "key", action: "up", keycode, meta: 0 });
    }
    iosMirror.sendInput(serial, { kind: "key", action: "down", keycode: 29, meta: 1 }); // 'A'
    iosMirror.sendInput(serial, { kind: "text", text: "Direct Text" });
    iosMirror.sendInput(serial, { kind: "paste", text: "Hello WDA" });
    await waitFor(() =>
      mockMux.wdaCalls.some(
        (c) =>
          c.path === "/session/direct-mirror-1/element/wda-input/value" &&
          c.body.text === "Hello WDA",
      ),
    );

    // Paste with no active element -> base64 /wda/setPasteboard.
    activeElement = null;
    iosMirror.sendInput(serial, { kind: "paste", text: "Clipboard WDA" });
    await waitFor(() =>
      mockMux.wdaCalls.some((c) => c.path === "/session/direct-mirror-1/wda/setPasteboard"),
    );

    // Verify settings applied on startup.
    const settingsCall = mockMux.wdaCalls.find(
      (c) => c.path === "/session/direct-mirror-1/appium/settings",
    );
    expect(settingsCall?.body).toEqual({
      settings: {
        waitForIdleTimeout: 0,
        animationCoolOffTimeout: 0,
        mjpegServerFramerate: 30,
        mjpegServerScreenshotQuality: 50,
      },
    });

    // Verify tap uses fast /actions while drag, scroll, and BACK use /wda/dragfromtoforduration.
    const actionBodies = mockMux.wdaCalls
      .filter((c) => c.path === "/session/direct-mirror-1/actions")
      .map((c) => (c.body.actions as { actions: Record<string, unknown>[] }[])[0]?.actions);
    expect(actionBodies).toEqual([
      [
        { type: "pointerMove", duration: 0, x: 207, y: 448 },
        { type: "pointerDown", button: 0 },
        { type: "pointerUp", button: 0 },
      ],
    ]);

    const dragBodies = mockMux.wdaCalls
      .filter((c) => c.path === "/session/direct-mirror-1/wda/dragfromtoforduration")
      .map((c) => c.body);
    expect(dragBodies).toEqual([
      { fromX: 100, fromY: 600, toX: 100, toY: 200, duration: 0.05 },
      { fromX: 207, fromY: 568, toX: 207, toY: 328, duration: 0.05 },
      { fromX: 0, fromY: 448, toX: 311, toY: 448, duration: 0.05 },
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

    // Verify printable key, text, and paste-to-element calls.
    const valueCalls = mockMux.wdaCalls
      .filter((c) => c.path === "/session/direct-mirror-1/element/wda-input/value")
      .map((c) => c.body);
    expect(valueCalls).toEqual([{ text: "A" }, { text: "Direct Text" }, { text: "Hello WDA" }]);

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

    // Horizontal swipe near the bottom edge should remain a regular pointer drag, not home.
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

    // BACK key (keycode 4) triggers standard iOS left-edge swipe-back.
    iosMirror.sendInput(serial, { kind: "key", action: "down", keycode: 4, meta: 0 });
    iosMirror.sendInput(serial, { kind: "key", action: "up", keycode: 4, meta: 0 });

    await waitFor(
      () =>
        mockMux.wdaCalls.filter((c) => c.path === "/session/direct-nav-1/wda/dragfromtoforduration")
          .length >= 2 &&
        mockMux.wdaCalls.some((c) => c.method === "POST" && c.path === "/wda/homescreen"),
    );

    const homeCalls = mockMux.wdaCalls.filter(
      (c) => c.method === "POST" && c.path === "/wda/homescreen",
    );
    expect(homeCalls).toHaveLength(1);
    expect(homeCalls[0]?.body).toEqual({});

    expect(mockMux.wdaCalls.filter((c) => c.path === "/session/direct-nav-1/actions")).toEqual([]);
    const dragBodies = mockMux.wdaCalls
      .filter((c) => c.path === "/session/direct-nav-1/wda/dragfromtoforduration")
      .map((c) => c.body);
    expect(dragBodies).toEqual([
      { fromX: 100, fromY: 882, toX: 320, toY: 810, duration: 0.05 },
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
    if (call.path === "/session/direct-scroll-1/wda/dragfromtoforduration") {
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
    const unsub = iosMirror.subscribe(serial, (ev) => events.push(ev));
    await waitFor(() => events.some((e) => e.kind === "meta"));

    // Burst 1: 3 synchronous scroll frames coalesce into one drag (vScroll = -1.5 -> dy = -180).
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

    // Wait until Burst 1's drag is actively in flight on WDA.
    await firstDragStarted;

    // Burst 2: 15 rapid wheel frames arrive while Burst 1 is in flight -> merge into ONE clamped follow-up drag.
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
        mockMux.wdaCalls.filter(
          (c) => c.path === "/session/direct-scroll-1/wda/dragfromtoforduration",
        ).length >= 2,
    );
    await Bun.sleep(30);

    const dragBodies = mockMux.wdaCalls
      .filter((c) => c.path === "/session/direct-scroll-1/wda/dragfromtoforduration")
      .map((c) => c.body);
    // 18 total scroll inputs produced exactly 2 WDA drags (1 initial + 1 clamped follow-up).
    const maxDy = Math.round(896 * 0.65);
    expect(dragBodies).toEqual([
      { fromX: 207, fromY: 538, toX: 207, toY: 358, duration: 0.05 },
      {
        fromX: 207,
        fromY: Math.round(448 + maxDy / 2),
        toX: 207,
        toY: Math.round(448 - maxDy / 2),
        duration: 0.05,
      },
    ]);

    unsub();
  } finally {
    unblockFirstDrag?.();
    iosMirror.stopAll();
    await mockMux.stop();
  }
});
