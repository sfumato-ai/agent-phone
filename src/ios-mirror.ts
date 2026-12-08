import { parseDeviceTarget } from "./devices";
import * as env from "./env";
import { buildIosCapabilities } from "./ios";
import type { MirrorEvent, MirrorInput, MirrorPacket } from "./types";

const ELEMENT_ID_KEY = "element-6066-11e4-a52e-4f735466cecf";
const PACKET_FLAG_KEY_FRAME = 1n << 62n;
const PACKET_PTS_MASK = (1n << 62n) - 1n;
const MAX_MJPEG_BUFFER_BYTES = 16 * 1024 * 1024;
const MJPEG_FIRST_FRAME_TIMEOUT_MS = 1_500;
const SCREENSHOT_INTERVAL_MS = 125;
const MAX_SCREENSHOT_ERRORS = 3;
const TAP_SLOP_PT = 10;
const META_SHIFT_ON = 1;
const META_ALT_ON = 2;
const META_CTRL_ON = 4096;

const PUNCTUATION_KEYS: Record<number, readonly [string, string]> = {
  55: [",", "<"],
  56: [".", ">"],
  68: ["`", "~"],
  69: ["-", "_"],
  70: ["=", "+"],
  71: ["[", "{"],
  72: ["]", "}"],
  73: ["\\", "|"],
  74: [";", ":"],
  75: ["'", '"'],
  76: ["/", "?"],
};

const SHIFTED_DIGITS = ")!@#$%^&*(";

type MetaPacket = Extract<MirrorPacket, { kind: "meta" }>;
type FramePacket = Extract<MirrorPacket, { kind: "frame" }>;
type Subscriber = (event: MirrorEvent) => void;

type ActiveTouch = {
  downX: number;
  downY: number;
  lastX: number;
  lastY: number;
  downAt: number;
};

type StreamingState = {
  phase: "streaming";
  abort: AbortController;
  endpoint: string;
  deviceWidth: number;
  deviceHeight: number;
  touch?: ActiveTouch;
  inputChain: Promise<void>;
};

type HubState =
  | { phase: "starting"; abort: AbortController }
  | StreamingState
  | { phase: "closed" };

type IosMirrorHub = {
  state: HubState;
  subscribers: Set<Subscriber>;
  meta?: MetaPacket;
  latestFrame?: FramePacket;
  endpoint?: string;
  sessionDeleted: boolean;
};

const hubs = new Map<string, IosMirrorHub>();

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const isClosed = (hub: IosMirrorHub) => hub.state.phase === "closed";

class AppiumHttpError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function appiumRequest<T>(
  url: string,
  method: string,
  body?: unknown,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<T> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const response = await fetch(url, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
    redirect: "error",
    keepalive: false,
    signal: combined,
  });
  const reply = (await response.json()) as { value: T };
  if (!response.ok) {
    const failure = reply.value as { error?: string; message?: string } | null;
    throw new AppiumHttpError(
      failure?.error || "appium_error",
      failure?.message?.split("\n")[0] || `Appium HTTP ${response.status}`,
    );
  }
  return reply.value;
}

function deleteSessionOnce(hub: IosMirrorHub): void {
  if (hub.sessionDeleted || !hub.endpoint) return;
  hub.sessionDeleted = true;
  const endpoint = hub.endpoint;
  void fetch(endpoint, {
    method: "DELETE",
    redirect: "error",
    keepalive: false,
    signal: AbortSignal.timeout(5_000),
  }).catch(() => {});
}

function findMarker(buf: Uint8Array, byte1: number, byte2: number, start = 0): number {
  for (let i = start; i < buf.byteLength - 1; i++) {
    if (buf[i] === byte1 && buf[i + 1] === byte2) return i;
  }
  return -1;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

export function createMjpegParser(
  onFrame: (jpeg: Uint8Array) => void,
): (chunk: Uint8Array) => void {
  let buffer: Uint8Array = new Uint8Array(0);
  return (chunk: Uint8Array) => {
    if (chunk.byteLength === 0) return;
    buffer = concatBytes(buffer, chunk);
    if (buffer.byteLength > MAX_MJPEG_BUFFER_BYTES) {
      buffer = new Uint8Array(0);
      throw new Error("MJPEG buffer exceeded maximum frame size.");
    }
    for (;;) {
      const soi = findMarker(buffer, 0xff, 0xd8, 0);
      if (soi === -1) {
        buffer =
          buffer.byteLength > 0 && buffer[buffer.byteLength - 1] === 0xff
            ? new Uint8Array([0xff])
            : new Uint8Array(0);
        return;
      }
      if (soi > 0) buffer = buffer.subarray(soi);
      const eoi = findMarker(buffer, 0xff, 0xd9, 2);
      if (eoi === -1) return;
      const frame = new Uint8Array(eoi + 2);
      frame.set(buffer.subarray(0, eoi + 2));
      buffer = buffer.subarray(eoi + 2);
      onFrame(frame);
    }
  };
}

function isSupportedImage(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return true;
  return (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

function makeFramePacket(payload: Uint8Array, startMs: number): FramePacket {
  const ptsUs =
    BigInt(Math.max(0, Math.round((performance.now() - startMs) * 1000))) & PACKET_PTS_MASK;
  const header = new Uint8Array(12);
  const view = new DataView(header.buffer);
  view.setBigUint64(0, PACKET_FLAG_KEY_FRAME | ptsUs, false);
  view.setUint32(8, payload.byteLength, false);
  return {
    kind: "frame",
    header,
    payload,
    config: false,
    keyframe: true,
  };
}

function emitFrame(hub: IosMirrorHub, payload: Uint8Array, startMs: number): void {
  if (isClosed(hub) || payload.byteLength === 0) return;
  const frame = makeFramePacket(payload, startMs);
  hub.latestFrame = frame;
  broadcast(hub, frame);
}

function mapPoint(
  x: number,
  y: number,
  width: number,
  height: number,
  deviceWidth: number,
  deviceHeight: number,
): { x: number; y: number } {
  const safeW = width > 0 ? width : deviceWidth;
  const safeH = height > 0 ? height : deviceHeight;
  return {
    x: clamp(Math.round((x / safeW) * deviceWidth), 0, Math.max(0, deviceWidth - 1)),
    y: clamp(Math.round((y / safeH) * deviceHeight), 0, Math.max(0, deviceHeight - 1)),
  };
}

function keycodeToText(keycode: number, meta: number): string | null {
  if (meta & (META_CTRL_ON | META_ALT_ON)) return null;
  const shifted = (meta & META_SHIFT_ON) !== 0;
  if (keycode === 66) return "\n";
  if (keycode === 67) return "\b";
  if (keycode === 62) return " ";
  if (keycode === 61) return "\t";
  if (keycode >= 7 && keycode <= 16) {
    const idx = keycode - 7;
    return shifted ? (SHIFTED_DIGITS[idx] ?? null) : String(idx);
  }
  if (keycode >= 29 && keycode <= 54) {
    return String.fromCharCode((shifted ? 65 : 97) + (keycode - 29));
  }
  const pair = PUNCTUATION_KEYS[keycode];
  if (pair) return shifted ? pair[1] : pair[0];
  return null;
}

function hardwareActionForKeycode(keycode: number): { script: string; args: unknown[] } | null {
  switch (keycode) {
    case 3:
      return { script: "mobile: pressButton", args: [{ name: "home" }] };
    case 24:
      return { script: "mobile: pressButton", args: [{ name: "volumeUp" }] };
    case 25:
      return { script: "mobile: pressButton", args: [{ name: "volumeDown" }] };
    case 223:
      return { script: "mobile: lock", args: [] };
    case 224:
      return { script: "mobile: unlock", args: [] };
    default:
      return null;
  }
}

async function sendPointerActions(
  endpoint: string,
  actions: Record<string, unknown>[],
  signal: AbortSignal,
): Promise<void> {
  await appiumRequest(
    `${endpoint}/actions`,
    "POST",
    {
      actions: [
        {
          type: "pointer",
          id: "finger",
          parameters: { pointerType: "touch" },
          actions,
        },
      ],
    },
    15_000,
    signal,
  );
}

async function sendTextInput(
  endpoint: string,
  text: string,
  fallbackPasteboard: boolean,
  signal: AbortSignal,
): Promise<void> {
  let activeId: string | undefined;
  try {
    const active = await appiumRequest<Record<string, unknown>>(
      `${endpoint}/element/active`,
      "GET",
      undefined,
      10_000,
      signal,
    );
    const id = active?.[ELEMENT_ID_KEY];
    if (typeof id === "string" && id.length > 0) activeId = id;
  } catch (error) {
    if (!(error instanceof AppiumHttpError && error.code === "no such element")) {
      if (!fallbackPasteboard) return;
    }
  }

  if (activeId) {
    await appiumRequest(
      `${endpoint}/element/${encodeURIComponent(activeId)}/value`,
      "POST",
      { text },
      15_000,
      signal,
    );
    return;
  }

  if (fallbackPasteboard) {
    await appiumRequest(
      `${endpoint}/execute/sync`,
      "POST",
      {
        script: "mobile: setPasteboard",
        args: [{ content: text, contentType: "plaintext" }],
      },
      15_000,
      signal,
    );
  }
}

function enqueueInput(
  hub: IosMirrorHub,
  task: (endpoint: string, signal: AbortSignal) => Promise<void>,
): boolean {
  if (hub.state.phase !== "streaming") return false;
  const state = hub.state;
  state.inputChain = state.inputChain
    .then(async () => {
      if (hub.state !== state || state.abort.signal.aborted) return;
      await task(state.endpoint, state.abort.signal);
    })
    .catch(() => {});
  return true;
}

export function sendInput(serial: string, input: MirrorInput): boolean {
  const hub = hubs.get(serial);
  if (hub?.state.phase !== "streaming") return false;
  const state = hub.state;

  switch (input.kind) {
    case "touch": {
      const pt = mapPoint(
        input.x,
        input.y,
        input.width,
        input.height,
        state.deviceWidth,
        state.deviceHeight,
      );
      if (input.action === "down") {
        state.touch = {
          downX: pt.x,
          downY: pt.y,
          lastX: pt.x,
          lastY: pt.y,
          downAt: Date.now(),
        };
        return true;
      }
      if (input.action === "move") {
        if (state.touch) {
          state.touch.lastX = pt.x;
          state.touch.lastY = pt.y;
        }
        return true;
      }
      if (input.action === "cancel") {
        state.touch = undefined;
        return true;
      }
      const touch = state.touch;
      state.touch = undefined;
      if (!touch) return true;

      const dist = Math.hypot(pt.x - touch.downX, pt.y - touch.downY);
      if (dist < TAP_SLOP_PT) {
        return enqueueInput(hub, (endpoint, signal) =>
          sendPointerActions(
            endpoint,
            [
              { type: "pointerMove", duration: 0, x: pt.x, y: pt.y },
              { type: "pointerDown", button: 0 },
              { type: "pointerUp", button: 0 },
            ],
            signal,
          ),
        );
      }
      const duration = clamp(Date.now() - touch.downAt, 100, 1_000);
      return enqueueInput(hub, (endpoint, signal) =>
        sendPointerActions(
          endpoint,
          [
            { type: "pointerMove", duration: 0, x: touch.downX, y: touch.downY },
            { type: "pointerDown", button: 0 },
            { type: "pointerMove", duration, x: pt.x, y: pt.y },
            { type: "pointerUp", button: 0 },
          ],
          signal,
        ),
      );
    }
    case "scroll": {
      const pt = mapPoint(
        input.x,
        input.y,
        input.width,
        input.height,
        state.deviceWidth,
        state.deviceHeight,
      );
      const dx =
        input.hScroll === 0
          ? 0
          : Math.sign(input.hScroll) *
            clamp(
              Math.round(Math.abs(input.hScroll) * 100),
              24,
              Math.max(24, Math.round(state.deviceWidth * 0.4)),
            );
      const dy =
        input.vScroll === 0
          ? 0
          : Math.sign(input.vScroll) *
            clamp(
              Math.round(Math.abs(input.vScroll) * 120),
              24,
              Math.max(24, Math.round(state.deviceHeight * 0.45)),
            );
      const maxX = Math.max(0, state.deviceWidth - 1);
      const maxY = Math.max(0, state.deviceHeight - 1);
      const startX = clamp(Math.round(pt.x - dx / 2), 0, maxX);
      const endX = clamp(Math.round(pt.x + dx / 2), 0, maxX);
      const startY = clamp(Math.round(pt.y - dy / 2), 0, maxY);
      const endY = clamp(Math.round(pt.y + dy / 2), 0, maxY);
      if (startX === endX && startY === endY) return true;
      return enqueueInput(hub, (endpoint, signal) =>
        sendPointerActions(
          endpoint,
          [
            { type: "pointerMove", duration: 0, x: startX, y: startY },
            { type: "pointerDown", button: 0 },
            { type: "pointerMove", duration: 180, x: endX, y: endY },
            { type: "pointerUp", button: 0 },
          ],
          signal,
        ),
      );
    }
    case "key": {
      if (input.action !== "down") return true;
      const hw = hardwareActionForKeycode(input.keycode);
      if (hw) {
        return enqueueInput(hub, (endpoint, signal) =>
          appiumRequest(`${endpoint}/execute/sync`, "POST", hw, 15_000, signal).then(() => {}),
        );
      }
      const text = keycodeToText(input.keycode, input.meta);
      if (text !== null) {
        return enqueueInput(hub, (endpoint, signal) =>
          sendTextInput(endpoint, text, false, signal),
        );
      }
      return true;
    }
    case "text":
    case "paste": {
      if (!input.text) return true;
      return enqueueInput(hub, (endpoint, signal) =>
        sendTextInput(endpoint, input.text, true, signal),
      );
    }
  }
}

export function activeCount(): number {
  return hubs.size;
}

export function subscribe(serial: string, onEvent: Subscriber): () => void {
  let hub = hubs.get(serial);
  if (!hub || hub.state.phase === "closed") {
    hub = {
      state: { phase: "starting", abort: new AbortController() },
      subscribers: new Set(),
      sessionDeleted: false,
    };
    hubs.set(serial, hub);
    hub.subscribers.add(onEvent);
    void runHub(serial, hub);
  } else {
    hub.subscribers.add(onEvent);
    replayCached(hub, onEvent);
  }

  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    hub.subscribers.delete(onEvent);
    if (hub.subscribers.size === 0) {
      closeHub(serial, hub);
    }
  };
}

export function stopAll(): void {
  for (const [serial, hub] of [...hubs.entries()]) {
    const listeners = [...hub.subscribers];
    hub.subscribers.clear();
    closeHub(serial, hub);
    for (const listener of listeners) {
      emit(listener, { kind: "closed", reason: "stopping" });
    }
  }
}

function replayCached(hub: IosMirrorHub, onEvent: Subscriber): void {
  if (hub.meta && hub.subscribers.has(onEvent)) emit(onEvent, hub.meta);
  if (hub.latestFrame && hub.subscribers.has(onEvent)) emit(onEvent, hub.latestFrame);
}

function broadcast(hub: IosMirrorHub, event: MirrorEvent): void {
  for (const listener of [...hub.subscribers]) {
    emit(listener, event);
  }
}

function emit(listener: Subscriber, event: MirrorEvent): void {
  try {
    listener(event);
  } catch {}
}

function closeHub(serial: string, hub: IosMirrorHub): void {
  const prev = hub.state;
  hub.state = { phase: "closed" };
  if (prev.phase === "starting" || prev.phase === "streaming") {
    prev.abort.abort();
  }
  deleteSessionOnce(hub);
  if (hubs.get(serial) === hub) hubs.delete(serial);
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function streamMjpeg(
  hub: IosMirrorHub,
  port: number,
  startMs: number,
  hubSignal: AbortSignal,
): Promise<void> {
  const mjpegAbort = new AbortController();
  const onHubAbort = () => mjpegAbort.abort();
  hubSignal.addEventListener("abort", onHubAbort, { once: true });

  let gotFrame = false;
  const firstFrameTimer = setTimeout(() => {
    if (!gotFrame) mjpegAbort.abort();
  }, MJPEG_FIRST_FRAME_TIMEOUT_MS);

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetch(`http://127.0.0.1:${port}`, {
      redirect: "error",
      keepalive: false,
      signal: mjpegAbort.signal,
    });
    if (!response.ok || !response.body) return;

    const feed = createMjpegParser((jpeg) => {
      if (!gotFrame) {
        gotFrame = true;
        clearTimeout(firstFrameTimer);
      }
      emitFrame(hub, jpeg, startMs);
    });

    reader = response.body.getReader();
    while (!isClosed(hub) && !mjpegAbort.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) feed(value);
    }
  } catch {
    // Fall back to WDA screenshot polling when MJPEG is unavailable, times out, or drops.
  } finally {
    clearTimeout(firstFrameTimer);
    hubSignal.removeEventListener("abort", onHubAbort);
    if (reader) {
      await reader.cancel().catch(() => {});
    }
  }
}

async function pollScreenshots(
  hub: IosMirrorHub,
  endpoint: string,
  startMs: number,
  signal: AbortSignal,
): Promise<void> {
  let consecutiveErrors = 0;
  while (!isClosed(hub) && !signal.aborted) {
    const started = performance.now();
    try {
      const encoded = await appiumRequest<string>(
        `${endpoint}/screenshot`,
        "GET",
        undefined,
        10_000,
        signal,
      );
      if (isClosed(hub) || signal.aborted) return;
      if (typeof encoded === "string" && encoded.length > 0) {
        const bytes = new Uint8Array(Buffer.from(encoded, "base64"));
        if (isSupportedImage(bytes)) {
          consecutiveErrors = 0;
          emitFrame(hub, bytes, startMs);
        }
      }
    } catch (error) {
      if (isClosed(hub) || signal.aborted) return;
      consecutiveErrors += 1;
      if (consecutiveErrors >= MAX_SCREENSHOT_ERRORS) throw error;
    }
    const waitMs = SCREENSHOT_INTERVAL_MS - (performance.now() - started);
    if (waitMs > 0) await abortableSleep(waitMs, signal);
  }
}

async function runHub(serial: string, hub: IosMirrorHub): Promise<void> {
  if (hub.state.phase !== "starting") return;
  const abort = hub.state.abort;

  try {
    const target = parseDeviceTarget(serial);
    if (target.platform !== "ios") {
      throw new Error(`Not an iOS target: ${serial}`);
    }

    const base = env.appiumUrl();
    const caps = await buildIosCapabilities(target.udid, target.kind === "usb");
    if (isClosed(hub)) return;

    const session = await appiumRequest<{
      sessionId?: string;
      capabilities?: Record<string, unknown>;
    }>(`${base}/session`, "POST", { capabilities: { alwaysMatch: caps } }, 300_000, abort.signal);
    if (!session?.sessionId) {
      throw new Error("Appium returned no session ID.");
    }

    const endpoint = `${base}/session/${encodeURIComponent(session.sessionId)}`;
    hub.endpoint = endpoint;
    if (isClosed(hub)) return;

    const rect = await appiumRequest<{ width: number; height: number }>(
      `${endpoint}/window/rect`,
      "GET",
      undefined,
      15_000,
      abort.signal,
    );
    if (isClosed(hub)) return;

    const deviceWidth = Math.round(rect?.width ?? 0);
    const deviceHeight = Math.round(rect?.height ?? 0);
    if (deviceWidth <= 0 || deviceHeight <= 0) {
      throw new Error("Appium returned invalid window dimensions.");
    }

    hub.state = {
      phase: "streaming",
      abort,
      endpoint,
      deviceWidth,
      deviceHeight,
      inputChain: Promise.resolve(),
    };

    const meta: MetaPacket = {
      kind: "meta",
      codec: "jpeg",
      width: deviceWidth,
      height: deviceHeight,
      deviceWidth,
      deviceHeight,
    };
    hub.meta = meta;
    broadcast(hub, meta);

    const startMs = performance.now();
    const mjpegPort = Number(
      session.capabilities?.mjpegServerPort ??
        session.capabilities?.["appium:mjpegServerPort"] ??
        caps["appium:mjpegServerPort"],
    );

    if (Number.isInteger(mjpegPort) && mjpegPort > 0) {
      await streamMjpeg(hub, mjpegPort, startMs, abort.signal);
    }
    if (!isClosed(hub) && !abort.signal.aborted) {
      await pollScreenshots(hub, endpoint, startMs, abort.signal);
    }
  } catch (error) {
    if (isClosed(hub)) return;
    broadcast(hub, {
      kind: "error",
      type: "mirror_error",
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    const wasOpen = !isClosed(hub);
    closeHub(serial, hub);
    if (wasOpen) hub.subscribers.clear();
  }
}
