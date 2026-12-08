import type { Socket } from "node:net";
import * as devices from "./devices";
import * as env from "./env";
import * as ios from "./ios";
import type { MirrorEvent, MirrorInput, MirrorPacket } from "./types";
import * as usbmux from "./usbmux";
import { WdaClient, WdaHttpError } from "./usbmux";
import * as wdaRunner from "./wda-runner";

const ELEMENT_ID_KEY = "element-6066-11e4-a52e-4f735466cecf";
const PACKET_FLAG_KEY_FRAME = 1n << 62n;
const PACKET_PTS_MASK = (1n << 62n) - 1n;
const MAX_MJPEG_BUFFER_BYTES = 16 * 1024 * 1024;
const MJPEG_FIRST_FRAME_TIMEOUT_MS = 1_500;
const SCREENSHOT_INTERVAL_MS = 125;
const MAX_SCREENSHOT_ERRORS = 3;
const TAP_SLOP_PT = 10;
const DRAG_DURATION_SEC = 0.05;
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
};

type PendingScroll = {
  x: number;
  y: number;
  hScroll: number;
  vScroll: number;
};

type MirrorTransport =
  | { kind: "direct"; client: WdaClient; prefix: string }
  | { kind: "appium"; endpoint: string };

type StreamingState = {
  phase: "streaming";
  abort: AbortController;
  transport: MirrorTransport;
  deviceWidth: number;
  deviceHeight: number;
  touch?: ActiveTouch;
  pendingScroll?: PendingScroll;
  scrollScheduled: boolean;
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
  directClient?: WdaClient;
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

function findMarker(buffer: Uint8Array, byte1: number, byte2: number, start = 0): number {
  for (let i = start; i < buffer.byteLength - 1; i++) {
    if (buffer[i] === byte1 && buffer[i + 1] === byte2) return i;
  }
  return -1;
}

function concatBytes(first: Uint8Array, second: Uint8Array): Uint8Array {
  if (first.byteLength === 0) return second;
  if (second.byteLength === 0) return first;
  const combined = new Uint8Array(first.byteLength + second.byteLength);
  combined.set(first, 0);
  combined.set(second, first.byteLength);
  return combined;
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
  inputX: number,
  inputY: number,
  width: number,
  height: number,
  deviceWidth: number,
  deviceHeight: number,
): { x: number; y: number } {
  const safeWidth = width > 0 ? width : deviceWidth;
  const safeHeight = height > 0 ? height : deviceHeight;
  return {
    x: clamp(Math.round((inputX / safeWidth) * deviceWidth), 0, Math.max(0, deviceWidth - 1)),
    y: clamp(Math.round((inputY / safeHeight) * deviceHeight), 0, Math.max(0, deviceHeight - 1)),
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
    const digitIndex = keycode - 7;
    return shifted ? (SHIFTED_DIGITS[digitIndex] ?? null) : String(digitIndex);
  }
  if (keycode >= 29 && keycode <= 54) {
    return String.fromCharCode((shifted ? 65 : 97) + (keycode - 29));
  }
  const pair = PUNCTUATION_KEYS[keycode];
  if (pair) return shifted ? pair[1] : pair[0];
  return null;
}

type HardwareAction =
  | { kind: "button"; name: "home" | "volumeUp" | "volumeDown" }
  | { kind: "lock" }
  | { kind: "unlock" };

function hardwareActionForKeycode(keycode: number): HardwareAction | null {
  switch (keycode) {
    case 3:
      return { kind: "button", name: "home" };
    case 24:
      return { kind: "button", name: "volumeUp" };
    case 25:
      return { kind: "button", name: "volumeDown" };
    case 223:
      return { kind: "lock" };
    case 224:
      return { kind: "unlock" };
    default:
      return null;
  }
}

async function sendHome(transport: MirrorTransport, signal: AbortSignal): Promise<void> {
  if (transport.kind === "direct") {
    // [NOTE] Face ID iPhones on iOS 18 reject /wda/pressButton { name: "home" }; /wda/homescreen works on all models.
    await transport.client.request("POST", "/wda/homescreen", {}, 15_000);
    return;
  }
  await appiumRequest(
    `${transport.endpoint}/execute/sync`,
    "POST",
    { script: "mobile: pressButton", args: [{ name: "home" }] },
    15_000,
    signal,
  );
}

async function sendHardwareAction(
  transport: MirrorTransport,
  action: HardwareAction,
  signal: AbortSignal,
): Promise<void> {
  if (action.kind === "button" && action.name === "home") {
    await sendHome(transport, signal);
    return;
  }
  if (transport.kind === "direct") {
    if (action.kind === "button") {
      await transport.client.request(
        "POST",
        `${transport.prefix}/wda/pressButton`,
        { name: action.name },
        15_000,
      );
    } else if (action.kind === "lock") {
      await transport.client.request("POST", `${transport.prefix}/wda/lock`, {}, 15_000);
    } else {
      await transport.client.request("POST", `${transport.prefix}/wda/unlock`, {}, 15_000);
    }
    return;
  }

  const body =
    action.kind === "button"
      ? { script: "mobile: pressButton", args: [{ name: action.name }] }
      : action.kind === "lock"
        ? { script: "mobile: lock", args: [] }
        : { script: "mobile: unlock", args: [] };
  await appiumRequest(`${transport.endpoint}/execute/sync`, "POST", body, 15_000, signal);
}

async function sendPointerActions(
  transport: MirrorTransport,
  actions: Record<string, unknown>[],
  signal: AbortSignal,
): Promise<void> {
  const payload = {
    actions: [
      {
        type: "pointer",
        id: "finger",
        parameters: { pointerType: "touch" },
        actions,
      },
    ],
  };
  if (transport.kind === "direct") {
    await transport.client.request("POST", `${transport.prefix}/actions`, payload, 15_000);
    return;
  }
  await appiumRequest(`${transport.endpoint}/actions`, "POST", payload, 15_000, signal);
}

async function sendDrag(
  transport: MirrorTransport,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  durationSec: number,
  signal: AbortSignal,
): Promise<void> {
  const payload = { fromX, fromY, toX, toY, duration: durationSec };
  if (transport.kind === "direct") {
    await transport.client.request(
      "POST",
      `${transport.prefix}/wda/dragfromtoforduration`,
      payload,
      15_000,
    );
    return;
  }
  await appiumRequest(
    `${transport.endpoint}/execute/sync`,
    "POST",
    { script: "mobile: dragFromToForDuration", args: [payload] },
    15_000,
    signal,
  );
}

async function sendTextInput(
  transport: MirrorTransport,
  text: string,
  fallbackPasteboard: boolean,
  signal: AbortSignal,
): Promise<void> {
  let activeId: string | undefined;
  try {
    const active =
      transport.kind === "direct"
        ? (
            await transport.client.request<Record<string, unknown>>(
              "GET",
              `${transport.prefix}/element/active`,
              undefined,
              10_000,
            )
          ).value
        : await appiumRequest<Record<string, unknown>>(
            `${transport.endpoint}/element/active`,
            "GET",
            undefined,
            10_000,
            signal,
          );
    const id = active?.[ELEMENT_ID_KEY];
    if (typeof id === "string" && id.length > 0) activeId = id;
  } catch (error) {
    const isNoSuchElement =
      (error instanceof AppiumHttpError || error instanceof WdaHttpError) &&
      error.code === "no such element";
    if (!isNoSuchElement && !fallbackPasteboard) return;
  }

  if (activeId) {
    const path = `/element/${encodeURIComponent(activeId)}/value`;
    if (transport.kind === "direct") {
      await transport.client.request("POST", `${transport.prefix}${path}`, { text }, 15_000);
    } else {
      await appiumRequest(`${transport.endpoint}${path}`, "POST", { text }, 15_000, signal);
    }
    return;
  }

  if (!fallbackPasteboard) return;
  if (transport.kind === "direct") {
    await transport.client.request(
      "POST",
      `${transport.prefix}/wda/setPasteboard`,
      { content: Buffer.from(text, "utf8").toString("base64"), contentType: "plaintext" },
      15_000,
    );
  } else {
    await appiumRequest(
      `${transport.endpoint}/execute/sync`,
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
  task: (transport: MirrorTransport, signal: AbortSignal) => Promise<void>,
): boolean {
  if (hub.state.phase !== "streaming") return false;
  const state = hub.state;
  state.inputChain = state.inputChain
    .then(async () => {
      if (hub.state !== state || state.abort.signal.aborted) return;
      await task(state.transport, state.abort.signal);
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
      const point = mapPoint(
        input.x,
        input.y,
        input.width,
        input.height,
        state.deviceWidth,
        state.deviceHeight,
      );
      if (input.action === "down") {
        state.touch = { downX: point.x, downY: point.y };
        return true;
      }
      if (input.action === "move") {
        return true;
      }
      if (input.action === "cancel") {
        state.touch = undefined;
        return true;
      }
      const touch = state.touch;
      state.touch = undefined;
      if (!touch) return true;

      const distance = Math.hypot(point.x - touch.downX, point.y - touch.downY);
      if (distance < TAP_SLOP_PT) {
        return enqueueInput(hub, (transport, signal) =>
          sendPointerActions(
            transport,
            [
              { type: "pointerMove", duration: 0, x: point.x, y: point.y },
              { type: "pointerDown", button: 0 },
              { type: "pointerUp", button: 0 },
            ],
            signal,
          ),
        );
      }
      if (
        touch.downY >= state.deviceHeight - 36 &&
        touch.downY - point.y >= 60 &&
        Math.abs(point.x - touch.downX) < touch.downY - point.y
      ) {
        return enqueueInput(hub, (transport, signal) => sendHome(transport, signal));
      }
      return enqueueInput(hub, (transport, signal) =>
        sendDrag(transport, touch.downX, touch.downY, point.x, point.y, DRAG_DURATION_SEC, signal),
      );
    }
    case "scroll": {
      if (input.hScroll === 0 && input.vScroll === 0) return true;
      const point = mapPoint(
        input.x,
        input.y,
        input.width,
        input.height,
        state.deviceWidth,
        state.deviceHeight,
      );
      if (state.pendingScroll) {
        state.pendingScroll.x = point.x;
        state.pendingScroll.y = point.y;
        state.pendingScroll.hScroll += input.hScroll;
        state.pendingScroll.vScroll += input.vScroll;
      } else {
        state.pendingScroll = {
          x: point.x,
          y: point.y,
          hScroll: input.hScroll,
          vScroll: input.vScroll,
        };
      }
      if (state.scrollScheduled) return true;
      state.scrollScheduled = true;
      return enqueueInput(hub, async (transport, signal) => {
        const scroll = state.pendingScroll;
        state.pendingScroll = undefined;
        state.scrollScheduled = false;
        if (!scroll) return;

        const deltaX =
          Math.abs(scroll.hScroll) < 1e-6
            ? 0
            : Math.sign(scroll.hScroll) *
              clamp(
                Math.round(Math.abs(scroll.hScroll) * 100),
                24,
                Math.max(24, Math.round(state.deviceWidth * 0.65)),
              );
        const deltaY =
          Math.abs(scroll.vScroll) < 1e-6
            ? 0
            : Math.sign(scroll.vScroll) *
              clamp(
                Math.round(Math.abs(scroll.vScroll) * 120),
                24,
                Math.max(24, Math.round(state.deviceHeight * 0.65)),
              );
        const maxX = Math.max(0, state.deviceWidth - 1);
        const maxY = Math.max(0, state.deviceHeight - 1);
        const startX = clamp(Math.round(scroll.x - deltaX / 2), 0, maxX);
        const endX = clamp(Math.round(scroll.x + deltaX / 2), 0, maxX);
        const startY = clamp(Math.round(scroll.y - deltaY / 2), 0, maxY);
        const endY = clamp(Math.round(scroll.y + deltaY / 2), 0, maxY);
        if (startX === endX && startY === endY) return;
        await sendDrag(transport, startX, startY, endX, endY, DRAG_DURATION_SEC, signal);
      });
    }
    case "key": {
      if (input.action !== "down") return true;
      if (input.keycode === 4) {
        const centerY = Math.round(state.deviceHeight * 0.5);
        const toX = Math.round(state.deviceWidth * 0.75);
        return enqueueInput(hub, (transport, signal) =>
          sendDrag(transport, 0, centerY, toX, centerY, DRAG_DURATION_SEC, signal),
        );
      }
      const hardwareAction = hardwareActionForKeycode(input.keycode);
      if (hardwareAction) {
        return enqueueInput(hub, (transport, signal) =>
          sendHardwareAction(transport, hardwareAction, signal),
        );
      }
      const text = keycodeToText(input.keycode, input.meta);
      if (text !== null) {
        return enqueueInput(hub, (transport, signal) =>
          sendTextInput(transport, text, false, signal),
        );
      }
      return true;
    }
    case "text":
    case "paste": {
      if (!input.text) return true;
      return enqueueInput(hub, (transport, signal) =>
        sendTextInput(transport, input.text, true, signal),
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
  const previousState = hub.state;
  hub.state = { phase: "closed" };
  if (previousState.phase === "starting" || previousState.phase === "streaming") {
    previousState.abort.abort();
  }
  if (hub.directClient) {
    hub.directClient.close();
    hub.directClient = undefined;
  }
  deleteSessionOnce(hub);
  if (hubs.get(serial) === hub) hubs.delete(serial);
}

function abortableSleep(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || delayMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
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
  } finally {
    clearTimeout(firstFrameTimer);
    hubSignal.removeEventListener("abort", onHubAbort);
    if (reader) {
      await reader.cancel().catch(() => {});
    }
  }
}

async function streamDirectMjpeg(
  hub: IosMirrorHub,
  udid: string,
  physical: boolean,
  mjpegServerPort: number,
  startMs: number,
  hubSignal: AbortSignal,
): Promise<void> {
  let socket: Socket;
  try {
    socket = await ios.openMjpegSocket(udid, physical, mjpegServerPort, 800);
  } catch {
    return;
  }

  if (isClosed(hub) || hubSignal.aborted) {
    socket.destroy();
    return;
  }

  socket.setNoDelay(true);

  await new Promise<void>((resolve) => {
    let done = false;
    let gotFrame = false;

    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(firstFrameTimer);
      hubSignal.removeEventListener("abort", onAbort);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("end", onEnd);
      socket.off("close", onClose);
      socket.destroy();
      resolve();
    };

    const feed = createMjpegParser((jpeg) => {
      if (!gotFrame) {
        gotFrame = true;
        clearTimeout(firstFrameTimer);
      }
      emitFrame(hub, jpeg, startMs);
    });

    const onAbort = () => finish();
    const onError = () => finish();
    const onEnd = () => finish();
    const onClose = () => finish();
    const onData = (chunk: Buffer) => {
      if (done || isClosed(hub) || hubSignal.aborted) {
        finish();
        return;
      }
      try {
        feed(chunk);
      } catch {
        finish();
      }
    };

    const firstFrameTimer = setTimeout(() => {
      if (!gotFrame) finish();
    }, MJPEG_FIRST_FRAME_TIMEOUT_MS);

    hubSignal.addEventListener("abort", onAbort, { once: true });
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("end", onEnd);
    socket.on("close", onClose);
    socket.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
  });
}

async function pollScreenshots(
  hub: IosMirrorHub,
  transport: MirrorTransport,
  startMs: number,
  signal: AbortSignal,
): Promise<void> {
  let consecutiveErrors = 0;
  while (!isClosed(hub) && !signal.aborted) {
    const started = performance.now();
    try {
      const encoded =
        transport.kind === "direct"
          ? (await transport.client.request<string>("GET", "/screenshot", undefined, 10_000)).value
          : await appiumRequest<string>(
              `${transport.endpoint}/screenshot`,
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

type DirectMirrorStart = {
  client: WdaClient;
  prefix: string;
  deviceWidth: number;
  deviceHeight: number;
  mjpegServerPort: number;
};

async function startDirectMirror(
  hub: IosMirrorHub,
  udid: string,
  physical: boolean,
): Promise<DirectMirrorStart> {
  const { wdaLocalPort, mjpegServerPort } = await ios.allocateIosPorts(udid);
  if (isClosed(hub)) throw new Error("mirror_closed");

  const socket = physical
    ? await usbmux.connectPort(udid, 8100, env.usbmuxSocket(), 1_000)
    : await usbmux.connectTcp("127.0.0.1", wdaLocalPort, 500);

  if (isClosed(hub)) {
    socket.destroy();
    throw new Error("mirror_closed");
  }

  const client = new WdaClient(socket);
  hub.directClient = client;

  try {
    const status = await client.request<Record<string, unknown>>(
      "GET",
      "/status",
      undefined,
      1_500,
    );
    let sessionId =
      status.sessionId ||
      (typeof status.value?.sessionId === "string" && status.value.sessionId
        ? status.value.sessionId
        : undefined);
    if (!sessionId) {
      const created = await client.request<{ sessionId?: string }>(
        "POST",
        "/session",
        { capabilities: { alwaysMatch: {} } },
        15_000,
      );
      sessionId = created.sessionId || created.value?.sessionId;
      if (!sessionId) throw new Error("WDA returned no session ID.");
    }

    const prefix = `/session/${encodeURIComponent(sessionId)}`;
    await client
      .request(
        "POST",
        `${prefix}/appium/settings`,
        {
          settings: {
            waitForIdleTimeout: 0,
            animationCoolOffTimeout: 0,
            mjpegServerFramerate: 30,
            mjpegServerScreenshotQuality: 50,
          },
        },
        3_000,
      )
      .catch(() => {});

    if (isClosed(hub)) throw new Error("mirror_closed");

    const size = (
      await client.request<{ width?: number; height?: number }>(
        "GET",
        `${prefix}/window/size`,
        undefined,
        5_000,
      )
    ).value;
    if (isClosed(hub)) throw new Error("mirror_closed");

    const deviceWidth = Math.round(size?.width ?? 0);
    const deviceHeight = Math.round(size?.height ?? 0);
    if (deviceWidth <= 0 || deviceHeight <= 0) {
      throw new Error("WDA returned invalid window dimensions.");
    }

    return { client, prefix, deviceWidth, deviceHeight, mjpegServerPort };
  } catch (error) {
    if (hub.directClient === client) hub.directClient = undefined;
    client.close();
    throw error;
  }
}

async function runHub(serial: string, hub: IosMirrorHub): Promise<void> {
  if (hub.state.phase !== "starting") return;
  const abort = hub.state.abort;

  try {
    const target = devices.parseDeviceTarget(serial);
    if (target.platform !== "ios") {
      throw new Error(`Not an iOS target: ${serial}`);
    }

    const physical = target.kind === "usb";

    let direct: DirectMirrorStart | undefined;
    if (env.iosDirectEnabled()) {
      try {
        direct = await startDirectMirror(hub, target.udid, physical);
      } catch {
        if (isClosed(hub) || abort.signal.aborted) return;
        if (env.iosAutostartEnabled()) {
          try {
            const ports = await ios.allocateIosPorts(target.udid);
            const started = await wdaRunner.ensureRunning(target.udid, physical, ports, {
              signal: abort.signal,
            });
            if (isClosed(hub) || abort.signal.aborted) return;
            if (started) {
              direct = await startDirectMirror(hub, target.udid, physical);
            }
          } catch {
            if (isClosed(hub) || abort.signal.aborted) return;
          }
        }
      }
    }

    if (direct) {
      if (isClosed(hub)) return;
      const transport: MirrorTransport = {
        kind: "direct",
        client: direct.client,
        prefix: direct.prefix,
      };
      hub.state = {
        phase: "streaming",
        abort,
        transport,
        deviceWidth: direct.deviceWidth,
        deviceHeight: direct.deviceHeight,
        scrollScheduled: false,
        inputChain: Promise.resolve(),
      };

      const meta: MetaPacket = {
        kind: "meta",
        codec: "jpeg",
        width: direct.deviceWidth,
        height: direct.deviceHeight,
        deviceWidth: direct.deviceWidth,
        deviceHeight: direct.deviceHeight,
      };
      hub.meta = meta;
      broadcast(hub, meta);

      const startMs = performance.now();
      await streamDirectMjpeg(
        hub,
        target.udid,
        physical,
        direct.mjpegServerPort,
        startMs,
        abort.signal,
      );
      if (!isClosed(hub) && !abort.signal.aborted) {
        await pollScreenshots(hub, transport, startMs, abort.signal);
      }
      return;
    }

    const base = env.appiumUrl();
    const capabilities = await ios.buildIosCapabilities(target.udid, physical);
    if (isClosed(hub)) return;

    const session = await appiumRequest<{
      sessionId?: string;
      capabilities?: Record<string, unknown>;
    }>(
      `${base}/session`,
      "POST",
      { capabilities: { alwaysMatch: capabilities } },
      300_000,
      abort.signal,
    );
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

    const transport: MirrorTransport = { kind: "appium", endpoint };
    hub.state = {
      phase: "streaming",
      abort,
      transport,
      deviceWidth,
      deviceHeight,
      scrollScheduled: false,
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
        capabilities["appium:mjpegServerPort"],
    );

    if (Number.isInteger(mjpegPort) && mjpegPort > 0) {
      await streamMjpeg(hub, mjpegPort, startMs, abort.signal);
    }
    if (!isClosed(hub) && !abort.signal.aborted) {
      await pollScreenshots(hub, transport, startMs, abort.signal);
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
