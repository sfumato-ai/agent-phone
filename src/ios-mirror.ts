import type { Socket } from "node:net";
import { SaxesParser } from "saxes";
import * as devices from "./devices";
import * as env from "./env";
import * as ios from "./ios";
import * as iosCapture from "./ios-capture";
import * as iosHid from "./ios-hid";
import type {
  IosHidClient,
  IosPorts,
  IosScreenCaptureClient,
  MirrorEvent,
  MirrorInput,
  MirrorPacket,
  WdaResponse,
} from "./types";
import * as usbmux from "./usbmux";
import { WdaClient, WdaHttpError } from "./usbmux";
import * as wdaRunner from "./wda-runner";

const ELEMENT_ID_KEY = "element-6066-11e4-a52e-4f735466cecf";
const PACKET_FLAG_KEY_FRAME = 1n << 62n;
const PACKET_PTS_MASK = (1n << 62n) - 1n;
const MAX_MJPEG_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_H264_TAIL_FRAMES = 120;
const MJPEG_FIRST_FRAME_TIMEOUT_MS = 1_500;
const SCREENSHOT_INTERVAL_MS = 125;
const MAX_SCREENSHOT_ERRORS = 3;
const TAP_SLOP_PT = 10;
const DRAG_DURATION_SECONDS = 0.05;
const SWIPE_DOWN_PAUSE_MS = 25;
const SWIPE_TOUCH_MOVE_MS = 250;
const SWIPE_SCROLL_MOVE_MS = 140;
const BACK_SOURCE_TIMEOUT_MS = 1_500;
const WDA_KEYS_FREQUENCY = 60;
const APP_SWITCHER_DURATION_SECONDS = 0.05;
const APP_SWITCHER_HOLD_SECONDS = 0.5;
const HID_TAP_MIN_HOLD_MS = 25;
const HID_TAP_HOLD_MS = 30;
const HID_SCROLL_STEPS = 6;
const HID_SCROLL_DURATION_MS = 90;
const HID_BACK_SWIPE_STEPS = 10;
const HID_BACK_SWIPE_DURATION_MS = 160;
const HID_BOTTOM_BAR_THRESHOLD = 0.96;
const HID_HOME_SWIPE_MIN_DELTA = 0.08;
const HID_INITIAL_RETRY_DELAYS_MS = [600, 1_500, 2_500] as const;
const COREDEVICE_CAPTURE_MIN_INTERVAL_MS = 16;
const META_SHIFT_ON = 1;
const META_ALT_ON = 2;
const META_CTRL_ON = 4096;

const WDA_MIRROR_SETTINGS = {
  waitForIdleTimeout: 0,
  animationCoolOffTimeout: 0,
  mjpegServerFramerate: 60,
  mjpegServerScreenshotQuality: 80,
  mjpegScalingFactor: 100,
} as const;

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

type ActiveTouch =
  | {
      mode: "wda";
      x: number;
      y: number;
      width: number;
      height: number;
    }
  | {
      mode: "hid";
      startX: number;
      startY: number;
      lastX: number;
      lastY: number;
      downAt: number;
      moved: boolean;
    }
  | {
      mode: "bottom-bar";
      startX: number;
      startY: number;
    };

type PendingHidTouchEnd = {
  timer: ReturnType<typeof setTimeout>;
  flush: () => void;
};

type PendingScroll = {
  x: number;
  y: number;
  width: number;
  height: number;
  hScroll: number;
  vScroll: number;
};

type PendingText = {
  text: string;
  fallbackPasteboard: boolean;
  isPaste: boolean;
};

type DirectWdaConnection = {
  client: WdaClient;
  prefix: string;
};

type MirrorTransport =
  | {
      kind: "direct";
      client: WdaClient;
      prefix: string;
      wdaLocalPort: number;
      reconnect: (forceNewSession?: boolean) => Promise<DirectWdaConnection>;
    }
  | { kind: "appium"; endpoint: string };

type ReadyControl = {
  transport: MirrorTransport;
  deviceWidth: number;
  deviceHeight: number;
  streamJpegSource: (startMs: number) => Promise<void>;
};

type StreamingState = {
  phase: "streaming";
  abort: AbortController;
  getTransport: () => Promise<MirrorTransport | undefined>;
  deviceWidth: number;
  deviceHeight: number;
  dimensionsAuthoritative?: boolean;
  hidUdid?: string;
  hid?: IosHidClient;
  hidReconnectPromise?: Promise<void>;
  hidReconnectAttempted: boolean;
  pendingHidEnd?: PendingHidTouchEnd;
  touch?: ActiveTouch;
  pendingScroll?: PendingScroll;
  scrollScheduled: boolean;
  pendingText?: PendingText;
  textScheduled: boolean;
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
  configFrame?: FramePacket;
  keyframe?: FramePacket;
  tailFrames: FramePacket[];
  directClient?: WdaClient;
  screenCapture?: IosScreenCaptureClient;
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

function emitH264Frame(hub: IosMirrorHub, packet: FramePacket): void {
  if (isClosed(hub) || packet.payload.byteLength === 0) return;
  if (packet.config) {
    hub.configFrame = packet;
    if (!packet.keyframe) {
      hub.keyframe = undefined;
      hub.tailFrames = [];
    }
  }
  if (packet.keyframe) {
    hub.keyframe = packet;
    hub.tailFrames = [];
  } else if (!packet.config && hub.keyframe && hub.tailFrames.length < MAX_H264_TAIL_FRAMES) {
    hub.tailFrames.push(packet);
  }
  broadcast(hub, packet);
}

export function findNavigationBackButton(
  xml: string,
  deviceWidth: number,
): { x: number; y: number } | undefined {
  if (!xml.trim() || !Number.isFinite(deviceWidth) || deviceWidth <= 0) return undefined;
  let navigationBarDepth = 0;
  let backButton: { x: number; y: number } | undefined;
  let fallbackBackButton: { x: number; y: number } | undefined;
  const parser = new SaxesParser();
  parser.on("opentag", ({ name, attributes }) => {
    if (name === "XCUIElementTypeNavigationBar") {
      navigationBarDepth += 1;
      return;
    }
    if (backButton || name !== "XCUIElementTypeButton") return;
    const inNavBar = navigationBarDepth > 0;
    // [NOTE] Safari places its Back button in XCUIElementTypeToolbar instead of XCUIElementTypeNavigationBar.
    const isToolbarBackButton =
      !inNavBar &&
      !fallbackBackButton &&
      (attributes.name === "BackButton" || attributes.label === "Back");
    if (!inNavBar && !isToolbarBackButton) return;
    if (attributes.enabled === "false") return;
    const rawX = attributes.x;
    const rawY = attributes.y;
    const rawWidth = attributes.width;
    const rawHeight = attributes.height;
    if (!rawX || !rawY || !rawWidth || !rawHeight) return;
    const x = Number(rawX);
    const y = Number(rawY);
    const width = Number(rawWidth);
    const height = Number(rawHeight);
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0 ||
      x + width <= 0 ||
      x >= deviceWidth * 0.35
    ) {
      return;
    }
    const center = { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
    if (inNavBar) {
      backButton = center;
    } else {
      fallbackBackButton = center;
    }
  });
  parser.on("closetag", ({ name }) => {
    if (name === "XCUIElementTypeNavigationBar" && navigationBarDepth > 0) {
      navigationBarDepth -= 1;
    }
  });
  try {
    parser.write(xml).close();
  } catch {
    return undefined;
  }
  return backButton ?? fallbackBackButton;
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

function mapNormalizedPoint(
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
    x: clamp(inputX / safeWidth, 0, 1),
    y: clamp(inputY / safeHeight, 0, 1),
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

function isStaleSessionError(error: unknown): boolean {
  return (
    error instanceof WdaHttpError &&
    (error.code === "invalid session id" || error.code === "session not created")
  );
}

async function directRequest<T>(
  transport: Extract<MirrorTransport, { kind: "direct" }>,
  method: "GET" | "POST" | "DELETE",
  sessionRelativeOrRootPath: string,
  body?: unknown,
  timeoutMs = 15_000,
  useSessionPrefix = true,
): Promise<WdaResponse<T>> {
  const buildPath = () =>
    useSessionPrefix
      ? `${transport.prefix}${sessionRelativeOrRootPath}`
      : sessionRelativeOrRootPath;
  const client = transport.client;
  const prefix = transport.prefix;
  try {
    return await client.request<T>(method, buildPath(), body, timeoutMs);
  } catch (error) {
    const staleSession = isStaleSessionError(error);
    if (error instanceof WdaHttpError && !staleSession) throw error;
    if (transport.client === client && transport.prefix === prefix) {
      // [NOTE] WDA closes idle keep-alive sockets and drops sessions across restarts; reconnect and force a fresh session when stale.
      const fresh = await transport.reconnect(staleSession);
      transport.client = fresh.client;
      transport.prefix = fresh.prefix;
    }
    return transport.client.request<T>(method, buildPath(), body, timeoutMs);
  }
}

async function sendHome(transport: MirrorTransport, signal: AbortSignal): Promise<void> {
  if (transport.kind === "direct") {
    // [NOTE] Face ID iPhones on iOS 18 reject /wda/pressButton { name: "home" }; /wda/homescreen works on all models.
    await directRequest(transport, "POST", "/wda/homescreen", {}, 15_000, false);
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
      await directRequest(transport, "POST", "/wda/pressButton", { name: action.name }, 15_000);
    } else if (action.kind === "lock") {
      await directRequest(transport, "POST", "/wda/lock", {}, 15_000);
    } else {
      await directRequest(transport, "POST", "/wda/unlock", {}, 15_000);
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
    await directRequest(transport, "POST", "/actions", payload, 15_000);
    return;
  }
  await appiumRequest(`${transport.endpoint}/actions`, "POST", payload, 15_000, signal);
}

async function sendSwipeActions(
  transport: MirrorTransport,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  moveDurationMs: number,
  signal: AbortSignal,
): Promise<void> {
  // [NOTE] iOS 18 UIKit and SpringBoard drop W3C pointer drags without a brief pause after pointerDown.
  await sendPointerActions(
    transport,
    [
      { type: "pointerMove", duration: 0, x: fromX, y: fromY, origin: "viewport" },
      { type: "pointerDown", button: 0 },
      { type: "pause", duration: SWIPE_DOWN_PAUSE_MS },
      { type: "pointerMove", duration: moveDurationMs, x: toX, y: toY, origin: "viewport" },
      { type: "pointerUp", button: 0 },
    ],
    signal,
  );
}

async function sendDrag(
  transport: MirrorTransport,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  durationSeconds: number,
  signal: AbortSignal,
  holdDurationSeconds?: number,
): Promise<void> {
  const payload = {
    fromX,
    fromY,
    toX,
    toY,
    duration: durationSeconds,
    ...(holdDurationSeconds !== undefined ? { holdDuration: holdDurationSeconds } : {}),
  };
  if (transport.kind === "direct") {
    await directRequest(transport, "POST", "/wda/dragfromtoforduration", payload, 15_000);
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

async function sendBack(
  transport: MirrorTransport,
  deviceWidth: number,
  deviceHeight: number,
  signal: AbortSignal,
  getHid?: () => IosHidClient | undefined,
): Promise<void> {
  if (transport.kind === "direct") {
    try {
      const source = await directRequest<unknown>(
        transport,
        "GET",
        "/source?format=xml&excluded_attributes=visible",
        undefined,
        BACK_SOURCE_TIMEOUT_MS,
        false,
      );
      if (signal.aborted) return;
      if (typeof source.value === "string") {
        const backButton = findNavigationBackButton(source.value, deviceWidth);
        if (backButton) {
          const hid = getHid?.();
          if (hid?.isOpen) {
            try {
              await hid.tap(
                clamp(backButton.x / Math.max(1, deviceWidth), 0, 1),
                clamp(backButton.y / Math.max(1, deviceHeight), 0, 1),
                HID_TAP_HOLD_MS,
                signal,
              );
              return;
            } catch {}
          }
          await sendPointerActions(
            transport,
            [
              { type: "pointerMove", duration: 0, x: backButton.x, y: backButton.y },
              { type: "pointerDown", button: 0 },
              { type: "pointerUp", button: 0 },
            ],
            signal,
          );
          return;
        }
      }
    } catch {}
    if (signal.aborted) return;
  }
  const centerY = Math.round(deviceHeight * 0.5);
  const toX = Math.round(deviceWidth * 0.75);
  await sendDrag(transport, 0, centerY, toX, centerY, DRAG_DURATION_SECONDS, signal);
}

async function sendAppSwitcher(
  transport: MirrorTransport,
  deviceWidth: number,
  deviceHeight: number,
  signal: AbortSignal,
): Promise<void> {
  const centerX = Math.round(deviceWidth / 2);
  const startY = Math.max(0, deviceHeight - 1);
  const endY = Math.round(deviceHeight * 0.68);
  // [NOTE] Face ID iPhones on iOS 18 open the App Switcher on a bottom-edge drag with holdDuration.
  await sendDrag(
    transport,
    centerX,
    startY,
    centerX,
    endY,
    APP_SWITCHER_DURATION_SECONDS,
    signal,
    APP_SWITCHER_HOLD_SECONDS,
  );
}

async function sendTextInput(
  transport: MirrorTransport,
  text: string,
  fallbackPasteboard: boolean,
  signal: AbortSignal,
): Promise<void> {
  if (transport.kind === "direct") {
    try {
      // [NOTE] Direct WDA /wda/keys synthesizes text in one call without a slow /element/active round-trip.
      await directRequest(
        transport,
        "POST",
        "/wda/keys",
        { value: [...text], frequency: WDA_KEYS_FREQUENCY },
        15_000,
      );
      return;
    } catch (error) {
      if (!fallbackPasteboard || signal.aborted) {
        if (error instanceof WdaHttpError || signal.aborted) return;
        throw error;
      }
    }
    await directRequest(
      transport,
      "POST",
      "/wda/setPasteboard",
      { content: Buffer.from(text, "utf8").toString("base64"), contentType: "plaintext" },
      15_000,
    );
    return;
  }

  let activeId: string | undefined;
  try {
    const active = await appiumRequest<Record<string, unknown>>(
      `${transport.endpoint}/element/active`,
      "GET",
      undefined,
      10_000,
      signal,
    );
    const id = active?.[ELEMENT_ID_KEY];
    if (typeof id === "string" && id.length > 0) activeId = id;
  } catch (error) {
    const isNoSuchElement = error instanceof AppiumHttpError && error.code === "no such element";
    if (!isNoSuchElement && !fallbackPasteboard) return;
  }

  if (activeId) {
    const path = `/element/${encodeURIComponent(activeId)}/value`;
    await appiumRequest(`${transport.endpoint}${path}`, "POST", { text }, 15_000, signal);
    return;
  }

  if (!fallbackPasteboard) return;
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

function logMirrorInputError(serial: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(
    `${JSON.stringify({ event: "ios.mirror.input.failed", serial, error: message })}\n`,
  );
}

function flushPendingHidEnd(state: StreamingState): void {
  if (!state.pendingHidEnd) return;
  const pending = state.pendingHidEnd;
  state.pendingHidEnd = undefined;
  clearTimeout(pending.timer);
  pending.flush();
}

function startHidConnection(
  hub: IosMirrorHub,
  state: StreamingState,
  udid: string,
  isReconnect: boolean,
  onConnected?: () => void,
): void {
  const retryDelays = isReconnect ? [] : HID_INITIAL_RETRY_DELAYS_MS;
  const promise = (async () => {
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      if (attempt > 0) {
        // [NOTE] CoreMediaIO USB config switching briefly tears down utun6 for ~1-2s; retrying recovers IndigoHID without restarting watch.
        await abortableSleep(retryDelays[attempt - 1] ?? 0, state.abort.signal);
      }
      if (hub.state !== state || state.abort.signal.aborted) return;
      try {
        const client = await iosHid.connect(udid, state.abort.signal);
        if (hub.state !== state || state.abort.signal.aborted) {
          client.close();
          return;
        }
        if (state.hid && state.hid !== client) {
          state.hid.close();
        }
        state.hid = client;
        state.hidReconnectAttempted = false;
        onConnected?.();
        return;
      } catch {}
    }
  })().finally(() => {
    if (isReconnect && state.hidReconnectPromise === promise) {
      state.hidReconnectPromise = undefined;
    }
  });
  if (isReconnect) {
    state.hidReconnectPromise = promise;
  }
}

function getActiveHid(hub: IosMirrorHub, state: StreamingState): IosHidClient | undefined {
  if (state.hid?.isOpen) return state.hid;
  if (state.hid && !state.hid.isOpen) {
    state.hid = undefined;
    if (
      !state.hidReconnectPromise &&
      !state.hidReconnectAttempted &&
      state.hidUdid &&
      env.iosHidEnabled() &&
      hub.state === state &&
      !state.abort.signal.aborted
    ) {
      state.hidReconnectAttempted = true;
      startHidConnection(hub, state, state.hidUdid, true);
    }
  }
  return undefined;
}

function enqueueControl(
  serial: string,
  hub: IosMirrorHub,
  task: (transport: MirrorTransport | undefined, signal: AbortSignal) => Promise<void>,
): boolean {
  if (hub.state.phase !== "streaming") return false;
  const state = hub.state;
  // [NOTE] Seal any buffered text batch when a non-text input is enqueued so later keystrokes cannot reorder ahead of it.
  state.pendingText = undefined;
  state.textScheduled = false;
  state.inputChain = state.inputChain
    .then(async () => {
      if (hub.state !== state || state.abort.signal.aborted) return;
      const transport = await state.getTransport();
      if (hub.state !== state || state.abort.signal.aborted) return;
      await task(transport, state.abort.signal);
    })
    .catch((error) => {
      if (isClosed(hub) || state.abort.signal.aborted) return;
      logMirrorInputError(serial, error);
    });
  return true;
}

function enqueueInput(
  serial: string,
  hub: IosMirrorHub,
  task: (transport: MirrorTransport, signal: AbortSignal) => Promise<void>,
): boolean {
  return enqueueControl(serial, hub, async (transport, signal) => {
    if (!transport) return;
    await task(transport, signal);
  });
}

function enqueueHidOrWda(
  serial: string,
  hub: IosMirrorHub,
  hidTask: (hid: IosHidClient, signal: AbortSignal) => Promise<void>,
  wdaTask: (transport: MirrorTransport, signal: AbortSignal) => Promise<void>,
): boolean {
  if (hub.state.phase !== "streaming") return false;
  const state = hub.state;
  state.pendingText = undefined;
  state.textScheduled = false;
  state.inputChain = state.inputChain
    .then(async () => {
      if (hub.state !== state || state.abort.signal.aborted) return;
      const hid = getActiveHid(hub, state);
      if (hid) {
        try {
          await hidTask(hid, state.abort.signal);
          return;
        } catch {
          if (isClosed(hub) || state.abort.signal.aborted) return;
          getActiveHid(hub, state);
        }
      }
      const transport = await state.getTransport();
      if (!transport || hub.state !== state || state.abort.signal.aborted) return;
      await wdaTask(transport, state.abort.signal);
    })
    .catch((error) => {
      if (isClosed(hub) || state.abort.signal.aborted) return;
      logMirrorInputError(serial, error);
    });
  return true;
}

function computeScrollSegment(
  scroll: PendingScroll,
  deviceWidth: number,
  deviceHeight: number,
): { startX: number; startY: number; endX: number; endY: number } | undefined {
  const point = mapPoint(
    scroll.x,
    scroll.y,
    scroll.width,
    scroll.height,
    deviceWidth,
    deviceHeight,
  );
  const deltaX =
    Math.abs(scroll.hScroll) < 1e-6
      ? 0
      : Math.sign(scroll.hScroll) *
        clamp(
          Math.round(Math.abs(scroll.hScroll) * 100),
          24,
          Math.max(24, Math.round(deviceWidth * 0.65)),
        );
  const deltaY =
    Math.abs(scroll.vScroll) < 1e-6
      ? 0
      : Math.sign(scroll.vScroll) *
        clamp(
          Math.round(Math.abs(scroll.vScroll) * 120),
          24,
          Math.max(24, Math.round(deviceHeight * 0.65)),
        );
  const maxX = Math.max(0, deviceWidth - 1);
  const maxY = Math.max(0, deviceHeight - 1);
  const startX = clamp(Math.round(point.x - deltaX / 2), 0, maxX);
  const endX = clamp(Math.round(point.x + deltaX / 2), 0, maxX);
  const startY = clamp(Math.round(point.y - deltaY / 2), 0, maxY);
  const endY = clamp(Math.round(point.y + deltaY / 2), 0, maxY);
  if (startX === endX && startY === endY) return undefined;
  return { startX, startY, endX, endY };
}

async function sendWdaTouchGesture(
  transport: MirrorTransport,
  downPoint: { x: number; y: number },
  upPoint: { x: number; y: number },
  deviceWidth: number,
  deviceHeight: number,
  signal: AbortSignal,
): Promise<void> {
  const distance = Math.hypot(upPoint.x - downPoint.x, upPoint.y - downPoint.y);
  if (distance < TAP_SLOP_PT) {
    await sendPointerActions(
      transport,
      [
        { type: "pointerMove", duration: 0, x: upPoint.x, y: upPoint.y },
        { type: "pointerDown", button: 0 },
        { type: "pointerUp", button: 0 },
      ],
      signal,
    );
    return;
  }
  if (
    downPoint.y >= deviceHeight - 36 &&
    downPoint.y - upPoint.y >= 60 &&
    Math.abs(upPoint.x - downPoint.x) < downPoint.y - upPoint.y
  ) {
    await sendHome(transport, signal);
    return;
  }
  if (
    downPoint.x <= 24 &&
    upPoint.x - downPoint.x >= 60 &&
    Math.abs(upPoint.y - downPoint.y) < upPoint.x - downPoint.x
  ) {
    const targetX = Math.max(upPoint.x, Math.round(deviceWidth * 0.72));
    await sendDrag(transport, 0, downPoint.y, targetX, downPoint.y, DRAG_DURATION_SECONDS, signal);
    return;
  }
  await sendSwipeActions(
    transport,
    downPoint.x,
    downPoint.y,
    upPoint.x,
    upPoint.y,
    SWIPE_TOUCH_MOVE_MS,
    signal,
  );
}

function enqueueTextInput(
  serial: string,
  hub: IosMirrorHub,
  state: StreamingState,
  text: string,
  fallbackPasteboard: boolean,
  isPaste: boolean,
): boolean {
  if (state.pendingText) {
    state.pendingText.text += text;
    state.pendingText.fallbackPasteboard =
      state.pendingText.fallbackPasteboard || fallbackPasteboard;
    state.pendingText.isPaste = state.pendingText.isPaste || isPaste;
  } else {
    state.pendingText = { text, fallbackPasteboard, isPaste };
  }
  if (state.textScheduled) return true;
  const batch = state.pendingText;
  const enqueued = enqueueControl(serial, hub, async (transport, signal) => {
    if (state.pendingText === batch) {
      state.pendingText = undefined;
      state.textScheduled = false;
    }
    if (!batch.text) return;
    if (transport) {
      try {
        await sendTextInput(transport, batch.text, batch.fallbackPasteboard, signal);
        return;
      } catch (error) {
        if (!batch.isPaste || !state.hidUdid || signal.aborted) throw error;
      }
    }
    if (batch.isPaste && state.hidUdid) {
      await iosHid.setPasteboardText(state.hidUdid, batch.text, signal);
    }
  });
  if (enqueued) {
    state.pendingText = batch;
    state.textScheduled = true;
  }
  return enqueued;
}

export function sendInput(serial: string, input: MirrorInput): boolean {
  const hub = hubs.get(serial);
  if (hub?.state.phase !== "streaming") return false;
  const state = hub.state;

  switch (input.kind) {
    case "touch": {
      if (input.action === "down") {
        flushPendingHidEnd(state);
        const hid = getActiveHid(hub, state);
        if (hid) {
          const point = mapNormalizedPoint(
            input.x,
            input.y,
            input.width,
            input.height,
            state.deviceWidth,
            state.deviceHeight,
          );
          if (point.y >= HID_BOTTOM_BAR_THRESHOLD) {
            state.touch = {
              mode: "bottom-bar",
              startX: point.x,
              startY: point.y,
            };
            return true;
          }
          try {
            hid.sendDigitizer(point.x, point.y, "start");
            state.touch = {
              mode: "hid",
              startX: point.x,
              startY: point.y,
              lastX: point.x,
              lastY: point.y,
              downAt: performance.now(),
              moved: false,
            };
            return true;
          } catch {
            getActiveHid(hub, state);
          }
        }
        state.touch = {
          mode: "wda",
          x: input.x,
          y: input.y,
          width: input.width,
          height: input.height,
        };
        return true;
      }
      if (input.action === "move") {
        if (state.touch?.mode === "hid") {
          const hid = getActiveHid(hub, state);
          if (hid) {
            const point = mapNormalizedPoint(
              input.x,
              input.y,
              input.width,
              input.height,
              state.deviceWidth,
              state.deviceHeight,
            );
            try {
              hid.sendDigitizer(point.x, point.y, "move");
              state.touch.lastX = point.x;
              state.touch.lastY = point.y;
              state.touch.moved = true;
            } catch {
              getActiveHid(hub, state);
            }
          }
        }
        return true;
      }

      const down = state.touch;
      state.touch = undefined;
      if (!down) return true;

      if (down.mode === "bottom-bar") {
        if (input.action === "cancel") return true;
        const upPoint = mapNormalizedPoint(
          input.x,
          input.y,
          input.width,
          input.height,
          state.deviceWidth,
          state.deviceHeight,
        );
        const verticalDelta = down.startY - upPoint.y;
        const isHomeSwipe =
          verticalDelta >= HID_HOME_SWIPE_MIN_DELTA &&
          Math.abs(upPoint.x - down.startX) < verticalDelta;
        return enqueueHidOrWda(
          serial,
          hub,
          async (hid, signal) => {
            if (isHomeSwipe) {
              await hid.pressHome(signal);
            } else {
              await hid.tap(upPoint.x, upPoint.y, HID_TAP_HOLD_MS, signal);
            }
          },
          async (transport, signal) => {
            if (isHomeSwipe) {
              await sendHome(transport, signal);
              return;
            }
            const mapped = mapPoint(
              input.x,
              input.y,
              input.width,
              input.height,
              state.deviceWidth,
              state.deviceHeight,
            );
            await sendPointerActions(
              transport,
              [
                { type: "pointerMove", duration: 0, x: mapped.x, y: mapped.y },
                { type: "pointerDown", button: 0 },
                { type: "pointerUp", button: 0 },
              ],
              signal,
            );
          },
        );
      }

      if (down.mode === "hid") {
        const endPoint =
          input.action === "cancel"
            ? { x: down.lastX, y: down.lastY }
            : mapNormalizedPoint(
                input.x,
                input.y,
                input.width,
                input.height,
                state.deviceWidth,
                state.deviceHeight,
              );
        const hid = getActiveHid(hub, state);
        if (hid) {
          if (input.action === "up" && !down.moved) {
            const remainingMs = Math.ceil(HID_TAP_MIN_HOLD_MS - (performance.now() - down.downAt));
            if (remainingMs > 0) {
              // [NOTE] UIKit can ignore synthetic taps shorter than ~25ms; hold END briefly when no movement occurred.
              const sendEnd = () => {
                state.pendingHidEnd = undefined;
                if (hub.state !== state || state.abort.signal.aborted || !hid.isOpen) return;
                try {
                  hid.sendDigitizer(endPoint.x, endPoint.y, "end");
                } catch {
                  getActiveHid(hub, state);
                }
              };
              const timer = setTimeout(sendEnd, remainingMs);
              state.pendingHidEnd = { timer, flush: sendEnd };
              return true;
            }
          }
          try {
            hid.sendDigitizer(endPoint.x, endPoint.y, "end");
            return true;
          } catch {
            getActiveHid(hub, state);
          }
        }
        if (input.action === "cancel") return true;
        return enqueueInput(serial, hub, async (transport, signal) => {
          const downPoint = {
            x: clamp(
              Math.round(down.startX * state.deviceWidth),
              0,
              Math.max(0, state.deviceWidth - 1),
            ),
            y: clamp(
              Math.round(down.startY * state.deviceHeight),
              0,
              Math.max(0, state.deviceHeight - 1),
            ),
          };
          const upPoint = mapPoint(
            input.x,
            input.y,
            input.width,
            input.height,
            state.deviceWidth,
            state.deviceHeight,
          );
          await sendWdaTouchGesture(
            transport,
            downPoint,
            upPoint,
            state.deviceWidth,
            state.deviceHeight,
            signal,
          );
        });
      }

      if (input.action === "cancel") return true;
      const up = {
        x: input.x,
        y: input.y,
        width: input.width,
        height: input.height,
      };
      return enqueueInput(serial, hub, async (transport, signal) => {
        const downPoint = mapPoint(
          down.x,
          down.y,
          down.width,
          down.height,
          state.deviceWidth,
          state.deviceHeight,
        );
        const upPoint = mapPoint(
          up.x,
          up.y,
          up.width,
          up.height,
          state.deviceWidth,
          state.deviceHeight,
        );
        await sendWdaTouchGesture(
          transport,
          downPoint,
          upPoint,
          state.deviceWidth,
          state.deviceHeight,
          signal,
        );
      });
    }
    case "scroll": {
      if (input.hScroll === 0 && input.vScroll === 0) return true;
      if (state.pendingScroll) {
        state.pendingScroll.x = input.x;
        state.pendingScroll.y = input.y;
        state.pendingScroll.width = input.width;
        state.pendingScroll.height = input.height;
        state.pendingScroll.hScroll += input.hScroll;
        state.pendingScroll.vScroll += input.vScroll;
      } else {
        state.pendingScroll = {
          x: input.x,
          y: input.y,
          width: input.width,
          height: input.height,
          hScroll: input.hScroll,
          vScroll: input.vScroll,
        };
      }
      if (state.scrollScheduled) return true;
      state.scrollScheduled = true;
      state.pendingText = undefined;
      state.textScheduled = false;
      state.inputChain = state.inputChain
        .then(async () => {
          if (hub.state !== state || state.abort.signal.aborted) return;
          const scroll = state.pendingScroll;
          state.pendingScroll = undefined;
          state.scrollScheduled = false;
          if (!scroll) return;
          const segment = computeScrollSegment(scroll, state.deviceWidth, state.deviceHeight);
          if (!segment) return;

          const hid = getActiveHid(hub, state);
          if (hid) {
            try {
              const safeWidth = Math.max(1, state.deviceWidth);
              const safeHeight = Math.max(1, state.deviceHeight);
              await hid.drag(
                clamp(segment.startX / safeWidth, 0, 1),
                clamp(segment.startY / safeHeight, 0, 1),
                clamp(segment.endX / safeWidth, 0, 1),
                clamp(segment.endY / safeHeight, 0, 1),
                {
                  steps: HID_SCROLL_STEPS,
                  durationMs: HID_SCROLL_DURATION_MS,
                  signal: state.abort.signal,
                },
              );
              return;
            } catch {
              if (isClosed(hub) || state.abort.signal.aborted) return;
              getActiveHid(hub, state);
            }
          }
          const transport = await state.getTransport();
          if (!transport || hub.state !== state || state.abort.signal.aborted) return;
          await sendSwipeActions(
            transport,
            segment.startX,
            segment.startY,
            segment.endX,
            segment.endY,
            SWIPE_SCROLL_MOVE_MS,
            state.abort.signal,
          );
        })
        .catch((error) => {
          if (isClosed(hub) || state.abort.signal.aborted) return;
          logMirrorInputError(serial, error);
        });
      return true;
    }
    case "key": {
      if (input.action !== "down") return true;
      if (input.keycode === 4) {
        return enqueueControl(serial, hub, async (transport, signal) => {
          if (transport) {
            await sendBack(transport, state.deviceWidth, state.deviceHeight, signal, () =>
              getActiveHid(hub, state),
            );
            return;
          }
          const hid = getActiveHid(hub, state);
          if (hid) {
            await hid.drag(0.02, 0.5, 0.8, 0.5, {
              steps: HID_BACK_SWIPE_STEPS,
              durationMs: HID_BACK_SWIPE_DURATION_MS,
              signal,
            });
          }
        });
      }
      if (input.keycode === 187) {
        return enqueueHidOrWda(
          serial,
          hub,
          (hid, signal) => hid.pressAppSwitcher(signal),
          (transport, signal) =>
            sendAppSwitcher(transport, state.deviceWidth, state.deviceHeight, signal),
        );
      }
      const hardwareAction = hardwareActionForKeycode(input.keycode);
      if (hardwareAction) {
        if (hardwareAction.kind === "unlock") {
          return enqueueInput(serial, hub, (transport, signal) =>
            sendHardwareAction(transport, hardwareAction, signal),
          );
        }
        return enqueueHidOrWda(
          serial,
          hub,
          (hid, signal) => {
            if (hardwareAction.kind === "lock") return hid.pressLock(signal);
            if (hardwareAction.name === "home") return hid.pressHome(signal);
            if (hardwareAction.name === "volumeUp") return hid.pressVolumeUp(signal);
            return hid.pressVolumeDown(signal);
          },
          (transport, signal) => sendHardwareAction(transport, hardwareAction, signal),
        );
      }
      const text = keycodeToText(input.keycode, input.meta);
      if (text !== null) {
        return enqueueTextInput(serial, hub, state, text, false, false);
      }
      return true;
    }
    case "text":
    case "paste": {
      if (!input.text) return true;
      return enqueueTextInput(serial, hub, state, input.text, true, input.kind === "paste");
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
      tailFrames: [],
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
  if (hub.meta?.codec === "h264") {
    if (hub.configFrame && hub.subscribers.has(onEvent)) emit(onEvent, hub.configFrame);
    if (hub.keyframe && hub.keyframe !== hub.configFrame && hub.subscribers.has(onEvent)) {
      emit(onEvent, hub.keyframe);
    }
    for (const frame of hub.tailFrames) {
      if (!hub.subscribers.has(onEvent)) break;
      emit(onEvent, frame);
    }
    return;
  }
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
  if (previousState.phase === "streaming") {
    if (previousState.pendingHidEnd) {
      clearTimeout(previousState.pendingHidEnd.timer);
      previousState.pendingHidEnd = undefined;
    }
    if (previousState.hid) {
      previousState.hid.close();
      previousState.hid = undefined;
    }
  }
  if (hub.directClient) {
    hub.directClient.close();
    hub.directClient = undefined;
  }
  if (hub.screenCapture) {
    hub.screenCapture.close();
    hub.screenCapture = undefined;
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
          ? (await directRequest<string>(transport, "GET", "/screenshot", undefined, 10_000, false))
              .value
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

type DirectMirrorStart = DirectWdaConnection & {
  deviceWidth: number;
  deviceHeight: number;
  ports: IosPorts;
};

async function connectDirectWda(
  hub: IosMirrorHub,
  udid: string,
  physical: boolean,
  wdaLocalPort: number,
  forceNewSession = false,
): Promise<DirectWdaConnection> {
  if (isClosed(hub)) throw new Error("hub_closed");

  const socket = physical
    ? await usbmux.connectPort(udid, 8100, env.usbmuxSocket(), 1_000)
    : await usbmux.connectTcp("127.0.0.1", wdaLocalPort, 500);

  if (isClosed(hub)) {
    socket.destroy();
    throw new Error("hub_closed");
  }

  const client = new WdaClient(socket);
  hub.directClient = client;

  try {
    let sessionId: string | undefined;
    if (!forceNewSession) {
      const status = await client.request<Record<string, unknown>>(
        "GET",
        "/status",
        undefined,
        1_500,
      );
      sessionId =
        status.sessionId ||
        (typeof status.value?.sessionId === "string" && status.value.sessionId
          ? status.value.sessionId
          : undefined);
    }
    if (!sessionId) {
      // [NOTE] Stale WDA sessions can still appear in GET /status; POST /session guarantees a live session ID.
      const created = await client.request<{ sessionId?: string }>(
        "POST",
        "/session",
        { capabilities: { alwaysMatch: {} } },
        15_000,
      );
      sessionId = created.sessionId || created.value?.sessionId;
      if (!sessionId) throw new Error("WDA returned no session ID.");
    }

    if (isClosed(hub)) throw new Error("hub_closed");
    const prefix = `/session/${encodeURIComponent(sessionId)}`;
    // [NOTE] Apply mirror settings on every connect and reconnect so WDA never reverts to 10s waitForIdleTimeout stalls.
    await client
      .request("POST", `${prefix}/appium/settings`, { settings: WDA_MIRROR_SETTINGS }, 3_000)
      .catch(() => {});

    if (isClosed(hub)) throw new Error("hub_closed");
    return { client, prefix };
  } catch (error) {
    if (hub.directClient === client) hub.directClient = undefined;
    client.close();
    throw error;
  }
}

async function startDirectMirror(
  hub: IosMirrorHub,
  udid: string,
  physical: boolean,
): Promise<DirectMirrorStart> {
  const ports = await ios.allocateIosPorts(udid);
  let connection = await connectDirectWda(hub, udid, physical, ports.wdaLocalPort);

  try {
    if (isClosed(hub)) throw new Error("mirror_closed");

    let size: { width?: number; height?: number };
    try {
      size = (
        await connection.client.request<{ width?: number; height?: number }>(
          "GET",
          `${connection.prefix}/window/size`,
          undefined,
          5_000,
        )
      ).value;
    } catch (error) {
      if (!isStaleSessionError(error) || isClosed(hub)) throw error;
      if (hub.directClient === connection.client) hub.directClient = undefined;
      connection.client.close();
      connection = await connectDirectWda(hub, udid, physical, ports.wdaLocalPort, true);
      size = (
        await connection.client.request<{ width?: number; height?: number }>(
          "GET",
          `${connection.prefix}/window/size`,
          undefined,
          5_000,
        )
      ).value;
    }
    if (isClosed(hub)) throw new Error("mirror_closed");

    const deviceWidth = Math.round(size?.width ?? 0);
    const deviceHeight = Math.round(size?.height ?? 0);
    if (deviceWidth <= 0 || deviceHeight <= 0) {
      throw new Error("WDA returned invalid window dimensions.");
    }

    return {
      client: connection.client,
      prefix: connection.prefix,
      deviceWidth,
      deviceHeight,
      ports,
    };
  } catch (error) {
    if (hub.directClient === connection.client) hub.directClient = undefined;
    connection.client.close();
    throw error;
  }
}

function buildDirectControl(
  hub: IosMirrorHub,
  udid: string,
  physical: boolean,
  directStart: DirectMirrorStart,
  abort: AbortController,
): ReadyControl {
  let reconnectInFlight:
    | { promise: Promise<DirectWdaConnection>; forceNewSession: boolean }
    | undefined;
  const transport: MirrorTransport = {
    kind: "direct",
    client: directStart.client,
    prefix: directStart.prefix,
    wdaLocalPort: directStart.ports.wdaLocalPort,
    reconnect: (forceNewSession = false) => {
      if (isClosed(hub) || abort.signal.aborted) {
        return Promise.reject(new Error("hub_closed"));
      }
      if (reconnectInFlight && (!forceNewSession || reconnectInFlight.forceNewSession)) {
        return reconnectInFlight.promise;
      }
      const priorReconnect = reconnectInFlight?.promise;
      const promise = (async () => {
        if (priorReconnect) await priorReconnect.catch(() => {});
        if (isClosed(hub) || abort.signal.aborted) throw new Error("hub_closed");
        const previousClient = hub.directClient;
        hub.directClient = undefined;
        previousClient?.close();
        try {
          return await connectDirectWda(
            hub,
            udid,
            physical,
            directStart.ports.wdaLocalPort,
            forceNewSession,
          );
        } catch (error) {
          if (isClosed(hub) || abort.signal.aborted || !env.iosAutostartEnabled()) {
            throw error;
          }
          const started = await wdaRunner.ensureRunning(udid, physical, directStart.ports, {
            signal: abort.signal,
          });
          if (isClosed(hub) || abort.signal.aborted) {
            throw new Error("hub_closed");
          }
          if (!started) {
            throw error;
          }
          return connectDirectWda(
            hub,
            udid,
            physical,
            directStart.ports.wdaLocalPort,
            forceNewSession,
          );
        }
      })().finally(() => {
        if (reconnectInFlight?.promise === promise) {
          reconnectInFlight = undefined;
        }
      });
      reconnectInFlight = { promise, forceNewSession };
      return promise;
    },
  };
  return {
    transport,
    deviceWidth: directStart.deviceWidth,
    deviceHeight: directStart.deviceHeight,
    streamJpegSource: (startMs) =>
      streamDirectMjpeg(
        hub,
        udid,
        physical,
        directStart.ports.mjpegServerPort,
        startMs,
        abort.signal,
      ),
  };
}

async function tryFastDirectControl(
  hub: IosMirrorHub,
  udid: string,
  physical: boolean,
  abort: AbortController,
): Promise<ReadyControl | undefined> {
  if (!env.iosDirectEnabled()) return undefined;
  try {
    const direct = await startDirectMirror(hub, udid, physical);
    if (isClosed(hub) || abort.signal.aborted) {
      direct.client.close();
      return undefined;
    }
    return buildDirectControl(hub, udid, physical, direct, abort);
  } catch {
    return undefined;
  }
}

async function connectControl(
  hub: IosMirrorHub,
  udid: string,
  physical: boolean,
  abort: AbortController,
): Promise<ReadyControl> {
  let direct: DirectMirrorStart | undefined;
  if (env.iosDirectEnabled()) {
    try {
      direct = await startDirectMirror(hub, udid, physical);
    } catch {
      if (isClosed(hub) || abort.signal.aborted) throw new Error("hub_closed");
      if (env.iosAutostartEnabled()) {
        try {
          const ports = await ios.allocateIosPorts(udid);
          const started = await wdaRunner.ensureRunning(udid, physical, ports, {
            signal: abort.signal,
          });
          if (isClosed(hub) || abort.signal.aborted) throw new Error("hub_closed");
          if (started) {
            direct = await startDirectMirror(hub, udid, physical);
          }
        } catch {
          if (isClosed(hub) || abort.signal.aborted) throw new Error("hub_closed");
        }
      }
    }
  }

  if (direct) {
    if (isClosed(hub) || abort.signal.aborted) throw new Error("hub_closed");
    return buildDirectControl(hub, udid, physical, direct, abort);
  }

  const base = env.appiumUrl();
  const capabilities = await ios.buildIosCapabilities(udid, physical);
  if (isClosed(hub) || abort.signal.aborted) throw new Error("hub_closed");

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
  if (isClosed(hub) || abort.signal.aborted) {
    deleteSessionOnce(hub);
    throw new Error("hub_closed");
  }

  const rect = await appiumRequest<{ width: number; height: number }>(
    `${endpoint}/window/rect`,
    "GET",
    undefined,
    15_000,
    abort.signal,
  );
  if (isClosed(hub) || abort.signal.aborted) throw new Error("hub_closed");

  const deviceWidth = Math.round(rect?.width ?? 0);
  const deviceHeight = Math.round(rect?.height ?? 0);
  if (deviceWidth <= 0 || deviceHeight <= 0) {
    throw new Error("Appium returned invalid window dimensions.");
  }

  const mjpegPort = Number(
    session.capabilities?.mjpegServerPort ??
      session.capabilities?.["appium:mjpegServerPort"] ??
      capabilities["appium:mjpegServerPort"],
  );
  return {
    transport: { kind: "appium", endpoint },
    deviceWidth,
    deviceHeight,
    streamJpegSource: async (startMs) => {
      if (Number.isInteger(mjpegPort) && mjpegPort > 0) {
        await streamMjpeg(hub, mjpegPort, startMs, abort.signal);
      }
    },
  };
}

function applyAuthoritativeDimensions(
  hub: IosMirrorHub,
  state: StreamingState,
  deviceWidth: number,
  deviceHeight: number,
): void {
  if (hub.state !== state || state.abort.signal.aborted) return;
  const dimensionsChanged =
    state.deviceWidth !== deviceWidth || state.deviceHeight !== deviceHeight;
  state.deviceWidth = deviceWidth;
  state.deviceHeight = deviceHeight;
  state.dimensionsAuthoritative = true;
  if (dimensionsChanged && hub.meta?.codec === "h264") {
    const updatedMeta: MetaPacket = {
      ...hub.meta,
      deviceWidth,
      deviceHeight,
    };
    hub.meta = updatedMeta;
    broadcast(hub, updatedMeta);
  }
}

async function streamCoreDeviceScreenshots(
  hub: IosMirrorHub,
  udid: string,
  initialClient: IosScreenCaptureClient,
  startMs: number,
  signal: AbortSignal,
): Promise<void> {
  let client = initialClient;
  hub.screenCapture = client;
  let consecutiveErrors = 0;
  try {
    while (!isClosed(hub) && !signal.aborted) {
      const started = performance.now();
      try {
        if (!client.isOpen) {
          client.close();
          client = await iosHid.openScreenCapture(udid, signal);
          if (isClosed(hub) || signal.aborted) {
            client.close();
            return;
          }
          hub.screenCapture = client;
        }
        const frame = await client.capture(signal);
        if (isClosed(hub) || signal.aborted) return;
        if (isSupportedImage(frame)) {
          consecutiveErrors = 0;
          emitFrame(hub, frame, startMs);
        }
      } catch (error) {
        if (isClosed(hub) || signal.aborted) return;
        consecutiveErrors += 1;
        client.close();
        if (consecutiveErrors >= MAX_SCREENSHOT_ERRORS) throw error;
        await abortableSleep(100, signal);
        continue;
      }
      const waitMs = COREDEVICE_CAPTURE_MIN_INTERVAL_MS - (performance.now() - started);
      if (waitMs > 0) await abortableSleep(waitMs, signal);
    }
  } finally {
    if (hub.screenCapture === client) {
      hub.screenCapture = undefined;
    }
    client.close();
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
    const hidEnabled = physical && env.iosHidEnabled();
    let controlReady: Promise<ReadyControl> | undefined;
    let streamingState: StreamingState | undefined;

    if (physical && env.iosCaptureEnabled() && process.platform === "darwin") {
      let h264Active = true;
      // [NOTE] Start CoreMediaIO capture before connecting WDA so USB descriptor switching never invalidates a live WDA tunnel.
      await iosCapture.streamH264({
        udid: target.udid,
        signal: abort.signal,
        onHeader: ({ width, height }) => {
          if (isClosed(hub) || abort.signal.aborted) return;
          if (!streamingState) {
            const estimatedWidth = Math.max(1, Math.round(width / 2));
            const estimatedHeight = Math.max(1, Math.round(height / 2));
            const pendingControl = connectControl(hub, target.udid, physical, abort);
            controlReady = pendingControl;
            const optionalControl = hidEnabled ? pendingControl.catch(() => undefined) : undefined;
            const nextState: StreamingState = {
              phase: "streaming",
              abort,
              getTransport: async () => {
                const control = await (optionalControl ?? pendingControl);
                if (!control) return undefined;
                nextState.deviceWidth = control.deviceWidth;
                nextState.deviceHeight = control.deviceHeight;
                nextState.dimensionsAuthoritative = true;
                return control.transport;
              },
              deviceWidth: estimatedWidth,
              deviceHeight: estimatedHeight,
              hidUdid: hidEnabled ? target.udid : undefined,
              hidReconnectAttempted: false,
              scrollScheduled: false,
              textScheduled: false,
              inputChain: Promise.resolve(),
            };
            streamingState = nextState;
            hub.state = nextState;

            const refreshDisplayInfo = () => {
              if (!hidEnabled || hub.state !== nextState || abort.signal.aborted) return;
              void iosHid
                .getDisplayInfo(target.udid, abort.signal)
                .then((display) => {
                  applyAuthoritativeDimensions(hub, nextState, display.width, display.height);
                })
                .catch(() => {});
            };

            if (nextState.hidUdid) {
              refreshDisplayInfo();
              startHidConnection(hub, nextState, nextState.hidUdid, false, () => {
                if (!nextState.dimensionsAuthoritative) {
                  refreshDisplayInfo();
                }
              });
            }

            const meta: MetaPacket = {
              kind: "meta",
              codec: "h264",
              width,
              height,
              deviceWidth: estimatedWidth,
              deviceHeight: estimatedHeight,
            };
            hub.meta = meta;
            broadcast(hub, meta);

            void pendingControl
              .then((control) => {
                applyAuthoritativeDimensions(
                  hub,
                  nextState,
                  control.deviceWidth,
                  control.deviceHeight,
                );
              })
              .catch((error) => {
                if (hidEnabled || !h264Active || isClosed(hub) || abort.signal.aborted) return;
                logMirrorInputError(serial, error);
              });
            return;
          }

          const meta: MetaPacket = {
            kind: "meta",
            codec: "h264",
            width,
            height,
            deviceWidth: streamingState.deviceWidth,
            deviceHeight: streamingState.deviceHeight,
          };
          hub.meta = meta;
          broadcast(hub, meta);
        },
        onPacket: (packet) => emitH264Frame(hub, packet),
      });
      h264Active = false;
      if (isClosed(hub) || abort.signal.aborted) return;
      hub.configFrame = undefined;
      hub.keyframe = undefined;
      hub.tailFrames = [];
    }

    let control: ReadyControl | undefined;
    if (controlReady) {
      control = hidEnabled ? await controlReady.catch(() => undefined) : await controlReady;
    } else if (hidEnabled) {
      control = await tryFastDirectControl(hub, target.udid, physical, abort);
    }
    if (isClosed(hub) || abort.signal.aborted) return;

    if (!control && hidEnabled) {
      const [captureClient, display] = await Promise.all([
        iosHid.openScreenCapture(target.udid, abort.signal).catch(() => undefined),
        iosHid.getDisplayInfo(target.udid, abort.signal).catch(() => undefined),
      ]);
      if (isClosed(hub) || abort.signal.aborted) {
        captureClient?.close();
        return;
      }
      if (captureClient) {
        const startMs = performance.now();
        let initialFrame: Uint8Array | undefined;
        let frameWidth = display?.nativeWidth ?? 0;
        let frameHeight = display?.nativeHeight ?? 0;
        let deviceWidth = display?.width ?? 0;
        let deviceHeight = display?.height ?? 0;
        if (deviceWidth <= 0 || deviceHeight <= 0) {
          try {
            initialFrame = await captureClient.capture(abort.signal);
            const dimensions = ios.readImageDimensions(initialFrame);
            if (dimensions) {
              frameWidth = dimensions.width;
              frameHeight = dimensions.height;
              deviceWidth = Math.max(1, Math.round(dimensions.width / 2));
              deviceHeight = Math.max(1, Math.round(dimensions.height / 2));
            }
          } catch {}
        }
        if (isClosed(hub) || abort.signal.aborted) {
          captureClient.close();
          return;
        }
        if (deviceWidth <= 0 || deviceHeight <= 0) {
          frameWidth = 828;
          frameHeight = 1792;
          deviceWidth = 414;
          deviceHeight = 896;
        }
        if (!streamingState) {
          streamingState = {
            phase: "streaming",
            abort,
            getTransport: () => Promise.resolve(undefined),
            deviceWidth,
            deviceHeight,
            dimensionsAuthoritative: display !== undefined,
            hidUdid: target.udid,
            hidReconnectAttempted: false,
            scrollScheduled: false,
            textScheduled: false,
            inputChain: Promise.resolve(),
          };
          hub.state = streamingState;
          startHidConnection(hub, streamingState, target.udid, false);
        } else if (display !== undefined || !streamingState.dimensionsAuthoritative) {
          streamingState.deviceWidth = deviceWidth;
          streamingState.deviceHeight = deviceHeight;
          streamingState.dimensionsAuthoritative = display !== undefined;
        }

        const meta: MetaPacket = {
          kind: "meta",
          codec: "jpeg",
          width: frameWidth,
          height: frameHeight,
          deviceWidth: streamingState.deviceWidth,
          deviceHeight: streamingState.deviceHeight,
        };
        hub.meta = meta;
        broadcast(hub, meta);

        if (initialFrame && isSupportedImage(initialFrame)) {
          emitFrame(hub, initialFrame, startMs);
        }
        await streamCoreDeviceScreenshots(hub, target.udid, captureClient, startMs, abort.signal);
        return;
      }
    }

    if (!control) {
      control = await connectControl(hub, target.udid, physical, abort);
    }
    if (isClosed(hub) || abort.signal.aborted) return;

    if (!streamingState) {
      streamingState = {
        phase: "streaming",
        abort,
        getTransport: () => Promise.resolve(control.transport),
        deviceWidth: control.deviceWidth,
        deviceHeight: control.deviceHeight,
        dimensionsAuthoritative: true,
        hidUdid: hidEnabled ? target.udid : undefined,
        hidReconnectAttempted: false,
        scrollScheduled: false,
        textScheduled: false,
        inputChain: Promise.resolve(),
      };
      hub.state = streamingState;
      if (streamingState.hidUdid) {
        startHidConnection(hub, streamingState, streamingState.hidUdid, false);
      }
    } else {
      streamingState.deviceWidth = control.deviceWidth;
      streamingState.deviceHeight = control.deviceHeight;
      streamingState.dimensionsAuthoritative = true;
    }

    const meta: MetaPacket = {
      kind: "meta",
      codec: "jpeg",
      width: control.deviceWidth,
      height: control.deviceHeight,
      deviceWidth: control.deviceWidth,
      deviceHeight: control.deviceHeight,
    };
    hub.meta = meta;
    broadcast(hub, meta);

    const startMs = performance.now();
    await control.streamJpegSource(startMs);
    if (!isClosed(hub) && !abort.signal.aborted) {
      await pollScreenshots(hub, control.transport, startMs, abort.signal);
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
