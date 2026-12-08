import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allocateIosPorts } from "../src/ios";
import * as iosMirror from "../src/ios-mirror";
import type { MirrorEvent } from "../src/types";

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
  const { mjpegServerPort } = await allocateIosPorts(udid);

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

  // Hardware keys (HOME, VOL+, VOL-, SLEEP, WAKEUP) + unsupported BACK/RECENTS ignored + printable key.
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

  // Verify pointer actions: tap, drag, scroll.
  const actionBodies = calls
    .filter((c) => c.path.endsWith("/actions"))
    .map((c) => (c.body.actions as { actions: Record<string, unknown>[] }[])[0]?.actions);
  expect(actionBodies).toHaveLength(3);
  expect(actionBodies[0]).toEqual([
    { type: "pointerMove", duration: 0, x: 195, y: 422 },
    { type: "pointerDown", button: 0 },
    { type: "pointerUp", button: 0 },
  ]);
  expect(actionBodies[1]?.[0]).toEqual({ type: "pointerMove", duration: 0, x: 100, y: 600 });
  expect(actionBodies[1]?.[2]).toMatchObject({ type: "pointerMove", x: 100, y: 200 });
  expect(actionBodies[2]?.[0]).toEqual({ type: "pointerMove", duration: 0, x: 195, y: 542 });
  expect(actionBodies[2]?.[2]).toEqual({ type: "pointerMove", duration: 180, x: 195, y: 302 });

  // Verify execute/sync calls: hardware buttons + setPasteboard (no BACK/RECENTS).
  const execBodies = calls.filter((c) => c.path.endsWith("/execute/sync")).map((c) => c.body);
  expect(execBodies).toEqual([
    { script: "mobile: pressButton", args: [{ name: "home" }] },
    { script: "mobile: pressButton", args: [{ name: "volumeUp" }] },
    { script: "mobile: pressButton", args: [{ name: "volumeDown" }] },
    { script: "mobile: lock", args: [] },
    { script: "mobile: unlock", args: [] },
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
