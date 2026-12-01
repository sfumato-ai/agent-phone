import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { AdbError, type AdbStream, openStream, push, shell } from "./adb";

const SCRCPY_VERSION = "3.3.1";
const SCRCPY_SHA256 = "a0f70b20aa4998fbf658c94118cd6c8dab6abbb0647a3bdab344d70bc1ebcbb8";
const SCRCPY_RELEASE = `https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY_VERSION}/scrcpy-server-v${SCRCPY_VERSION}`;
const DEVICE_JAR = "/data/local/tmp/scrcpy-server.jar";
const PACKET_FLAG_CONFIG = 1n << 63n;
const PACKET_FLAG_KEY_FRAME = 1n << 62n;
const H264_CODEC_ID = 0x68323634;
const MAX_PACKET_BYTES = 16 * 1024 * 1024;
const CONNECT_TIMEOUT_MS = 5_000;
const CONNECT_STEP_MS = 100;
const POINTER_ID_GENERIC_FINGER = -2n;
const CONTROL_TYPE_KEYCODE = 0;
const CONTROL_TYPE_TEXT = 1;
const CONTROL_TYPE_TOUCH = 2;
const CONTROL_TYPE_SCROLL = 3;
const CONTROL_TYPE_SET_CLIPBOARD = 9;
const TOUCH_ACTION = { down: 0, up: 1, move: 2, cancel: 3 } as const;
const KEY_ACTION = { down: 0, up: 1 } as const;

const textEncoder = new TextEncoder();

export type MirrorInput =
  | {
      kind: "touch";
      action: "down" | "move" | "up" | "cancel";
      x: number;
      y: number;
      width: number;
      height: number;
    }
  | {
      kind: "scroll";
      x: number;
      y: number;
      width: number;
      height: number;
      hScroll: number;
      vScroll: number;
    }
  | {
      kind: "key";
      action: "down" | "up";
      keycode: number;
      meta: number;
      repeat?: number;
    }
  | { kind: "text"; text: string }
  | { kind: "paste"; text: string };

export type MirrorPacket =
  | {
      kind: "meta";
      codec: "h264";
      width: number;
      height: number;
      deviceWidth: number;
      deviceHeight: number;
    }
  | { kind: "frame"; header: Uint8Array; payload: Uint8Array; config: boolean; keyframe: boolean };

export type MirrorEvent =
  | MirrorPacket
  | { kind: "error"; type: string; message: string }
  | { kind: "closed"; reason: string };

type MetaPacket = Extract<MirrorPacket, { kind: "meta" }>;
type FramePacket = Extract<MirrorPacket, { kind: "frame" }>;
type Subscriber = (event: MirrorEvent) => void;

type HubState =
  | { phase: "starting" }
  | { phase: "streaming"; stream: AdbStream; control: AdbStream }
  | { phase: "closed" };

type MirrorHub = {
  state: HubState;
  subscribers: Set<Subscriber>;
  meta?: MetaPacket;
  configFrame?: FramePacket;
  keyframeFrame?: FramePacket;
};

let cached: { key: string; bytes: Buffer; sha1: string } | undefined;
const hubs = new Map<string, MirrorHub>();

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function intEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

export function encodeControlMessage(input: MirrorInput): Uint8Array<ArrayBuffer> {
  switch (input.kind) {
    case "touch": {
      const buf = new Uint8Array(32);
      const view = new DataView(buf.buffer);
      view.setUint8(0, CONTROL_TYPE_TOUCH);
      view.setUint8(1, TOUCH_ACTION[input.action]);
      view.setBigInt64(2, POINTER_ID_GENERIC_FINGER, false);
      view.setInt32(10, Math.round(input.x), false);
      view.setInt32(14, Math.round(input.y), false);
      view.setUint16(18, clamp(Math.round(input.width), 0, 0xffff), false);
      view.setUint16(20, clamp(Math.round(input.height), 0, 0xffff), false);
      view.setUint16(
        22,
        input.action === "down" || input.action === "move" ? 0xffff : 0x0000,
        false,
      );
      view.setInt32(24, 0, false);
      view.setInt32(28, 0, false);
      return buf;
    }
    case "scroll": {
      const buf = new Uint8Array(21);
      const view = new DataView(buf.buffer);
      const hFixed = clamp(Math.round((clamp(input.hScroll, -16, 16) / 16) * 32767), -32768, 32767);
      const vFixed = clamp(Math.round((clamp(input.vScroll, -16, 16) / 16) * 32767), -32768, 32767);
      view.setUint8(0, CONTROL_TYPE_SCROLL);
      view.setInt32(1, Math.round(input.x), false);
      view.setInt32(5, Math.round(input.y), false);
      view.setUint16(9, clamp(Math.round(input.width), 0, 0xffff), false);
      view.setUint16(11, clamp(Math.round(input.height), 0, 0xffff), false);
      view.setInt16(13, hFixed, false);
      view.setInt16(15, vFixed, false);
      view.setInt32(17, 0, false);
      return buf;
    }
    case "key": {
      const buf = new Uint8Array(14);
      const view = new DataView(buf.buffer);
      view.setUint8(0, CONTROL_TYPE_KEYCODE);
      view.setUint8(1, KEY_ACTION[input.action]);
      view.setInt32(2, input.keycode, false);
      view.setInt32(6, input.repeat ?? 0, false);
      view.setInt32(10, input.meta, false);
      return buf;
    }
    case "text": {
      const utf8 = textEncoder.encode(input.text);
      const buf = new Uint8Array(5 + utf8.length);
      const view = new DataView(buf.buffer);
      view.setUint8(0, CONTROL_TYPE_TEXT);
      view.setUint32(1, utf8.length, false);
      buf.set(utf8, 5);
      return buf;
    }
    case "paste": {
      const utf8 = textEncoder.encode(input.text);
      const buf = new Uint8Array(14 + utf8.length);
      const view = new DataView(buf.buffer);
      view.setUint8(0, CONTROL_TYPE_SET_CLIPBOARD);
      view.setBigInt64(1, 0n, false);
      view.setUint8(9, 1);
      view.setUint32(10, utf8.length, false);
      buf.set(utf8, 14);
      return buf;
    }
  }
}

export function sendMirrorInput(serial: string, input: MirrorInput): boolean {
  const hub = hubs.get(serial);
  if (hub?.state.phase !== "streaming") return false;
  hub.state.control.write(encodeControlMessage(input));
  return true;
}

export function activeMirrors(): number {
  return hubs.size;
}

export function subscribeMirror(serial: string, onEvent: Subscriber): () => void {
  let hub = hubs.get(serial);
  if (!hub || hub.state.phase === "closed") {
    hub = { state: { phase: "starting" }, subscribers: new Set() };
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

export function stopMirrors(): void {
  for (const [serial, hub] of [...hubs.entries()]) {
    const listeners = [...hub.subscribers];
    hub.subscribers.clear();
    closeHub(serial, hub);
    for (const listener of listeners) {
      emit(listener, { kind: "closed", reason: "stopping" });
    }
  }
}

function replayCached(hub: MirrorHub, onEvent: Subscriber): void {
  if (hub.meta && hub.subscribers.has(onEvent)) emit(onEvent, hub.meta);
  if (hub.configFrame && hub.subscribers.has(onEvent)) emit(onEvent, hub.configFrame);
  if (hub.keyframeFrame && hub.keyframeFrame !== hub.configFrame && hub.subscribers.has(onEvent)) {
    emit(onEvent, hub.keyframeFrame);
  }
}

function broadcast(hub: MirrorHub, event: MirrorEvent): void {
  for (const listener of [...hub.subscribers]) {
    emit(listener, event);
  }
}

function emit(listener: Subscriber, event: MirrorEvent): void {
  try {
    listener(event);
  } catch {}
}

function closeHub(serial: string, hub: MirrorHub): void {
  const prev = hub.state;
  hub.state = { phase: "closed" };
  if (prev.phase === "streaming") {
    prev.stream.close();
    prev.control.close();
  }
  if (hubs.get(serial) === hub) hubs.delete(serial);
}

async function loadJar(): Promise<{ bytes: Buffer; sha1: string }> {
  const override = process.env.AGENT_PHONE_SCRCPY_JAR?.trim();
  const key = override || `default:${SCRCPY_VERSION}`;
  if (cached?.key === key) return cached;

  if (override) {
    const file = Bun.file(override);
    if (!(await file.exists())) {
      throw new Error(`No scrcpy server jar at ${override}.`);
    }
    const bytes = Buffer.from(await file.arrayBuffer());
    const sha1 = new Bun.CryptoHasher("sha1").update(bytes).digest("hex");
    cached = { key, bytes, sha1 };
    return cached;
  }

  const folder = join(homedir(), ".cache/agent-phone");
  const path = join(folder, `scrcpy-server-${SCRCPY_VERSION}.jar`);
  const sha256 = (data: Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");
  const file = Bun.file(path);
  let bytes: Buffer;
  if (await file.exists()) {
    const existing = Buffer.from(await file.arrayBuffer());
    if (sha256(existing) === SCRCPY_SHA256) {
      bytes = existing;
    } else {
      bytes = await downloadJar(folder, path, sha256);
    }
  } else {
    bytes = await downloadJar(folder, path, sha256);
  }
  const sha1 = new Bun.CryptoHasher("sha1").update(bytes).digest("hex");
  cached = { key, bytes, sha1 };
  return cached;
}

async function downloadJar(
  folder: string,
  path: string,
  sha256: (data: Uint8Array) => string,
): Promise<Buffer> {
  const reply = await fetch(SCRCPY_RELEASE, { signal: AbortSignal.timeout(45_000) });
  if (!reply.ok) throw new Error(`Cannot download scrcpy-server: HTTP ${reply.status}.`);
  const raw = await reply.bytes();
  if (sha256(raw) !== SCRCPY_SHA256) throw new Error("scrcpy-server download checksum mismatch.");
  await mkdir(folder, { recursive: true });
  const part = path + "." + crypto.randomUUID();
  try {
    await writeFile(part, raw, { flag: "wx" });
    await rename(part, path);
  } finally {
    await rm(part, { force: true });
  }
  return Buffer.from(raw);
}

function randomScid(): string {
  const words = new Uint32Array(1);
  crypto.getRandomValues(words);
  return ((words[0] ?? 0) & 0x7fffffff).toString(16).padStart(8, "0");
}

// Samsung media HAL copies /proc/self/cmdline into a fixed 256-byte stack buffer and aborts
// (-fstack-protector) if app_process args exceed it. Omit scrcpy defaults (video_codec=h264,
// control=true, send_codec_meta=true, send_frame_meta=true) to stay well under 256 bytes.
export function buildStartCommand(scid: string): string {
  const maxSize = intEnv("AGENT_PHONE_MIRROR_SIZE", 1080, 240, 2160);
  const maxFps = intEnv("AGENT_PHONE_MIRROR_FPS", 60, 1, 60);
  const bitrate = intEnv("AGENT_PHONE_MIRROR_BITRATE", 4_000_000, 100_000, 20_000_000);
  const args = [
    `CLASSPATH=${DEVICE_JAR}`,
    "nohup app_process / com.genymobile.scrcpy.Server",
    SCRCPY_VERSION,
    `scid=${scid}`,
    "tunnel_forward=true",
    "audio=false",
    `max_size=${maxSize}`,
    `max_fps=${maxFps}`,
    ...(bitrate !== 8_000_000 ? [`video_bit_rate=${bitrate}`] : []),
    "send_device_meta=false",
    "send_dummy_byte=false",
    "cleanup=false",
    "</dev/null >/dev/null 2>&1 &",
  ];
  return args.join(" ");
}

const isClosed = (hub: MirrorHub) => hub.state.phase === "closed";
const isStreaming = (hub: MirrorHub) => hub.state.phase === "streaming";

async function connectStream(
  serial: string,
  scid: string,
  hub: MirrorHub,
): Promise<AdbStream | null> {
  const service = `localabstract:scrcpy_${scid}`;
  const deadline = Date.now() + CONNECT_TIMEOUT_MS;
  while (!isClosed(hub)) {
    try {
      const stream = await openStream(serial, service);
      if (isClosed(hub)) {
        stream.close();
        return null;
      }
      return stream;
    } catch (error) {
      if (error instanceof AdbError && error.gone) throw error;
    }
    const left = deadline - Date.now();
    if (left <= 0) break;
    await Bun.sleep(Math.min(CONNECT_STEP_MS, left));
  }
  if (isClosed(hub)) return null;
  throw new Error(`scrcpy-server on ${serial} did not open ${service} in time.`);
}

function parseSizeMatch(match: RegExpExecArray | null): { width: number; height: number } | null {
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
}

export function parseWmSize(output: string): { width: number; height: number } | null {
  return (
    parseSizeMatch(/Override size:\s*(\d+)x(\d+)/.exec(output)) ??
    parseSizeMatch(/Physical size:\s*(\d+)x(\d+)/.exec(output))
  );
}

const toBytes = (buf: Buffer) => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);

// scrcpy-server pushes device clipboard messages on the control socket; draining prevents the kernel buffer from stalling writes.
async function drainControl(control: AdbStream): Promise<void> {
  try {
    for (;;) {
      const head = await control.read(1);
      const type = head[0];
      if (type === 0) {
        const len = (await control.read(4)).readUInt32BE(0);
        if (len > 0 && len <= MAX_PACKET_BYTES) await control.read(len);
      } else if (type === 1) {
        await control.read(8);
      } else if (type === 2) {
        const size = (await control.read(4)).readUInt16BE(2);
        if (size > 0) await control.read(size);
      }
    }
  } catch {}
}

async function runHub(serial: string, hub: MirrorHub): Promise<void> {
  try {
    const loaded = await loadJar();
    if (isClosed(hub)) return;

    const [{ output }, wmSizeRes] = await Promise.all([
      shell(serial, `sha1sum ${DEVICE_JAR}`, 5_000),
      shell(serial, "wm size", 5_000).catch(() => ({ output: "", exit: 1 })),
    ]);
    if (isClosed(hub)) return;
    const wmSize = wmSizeRes.exit === 0 ? parseWmSize(wmSizeRes.output) : null;
    if (output.trim().split(/\s+/)[0] !== loaded.sha1) {
      await push(serial, loaded.bytes, DEVICE_JAR);
    }
    if (isClosed(hub)) return;

    const scid = randomScid();
    await shell(serial, buildStartCommand(scid), 5_000);
    if (isClosed(hub)) return;

    const stream = await connectStream(serial, scid, hub);
    if (!stream || isClosed(hub)) {
      stream?.close();
      return;
    }
    let control: AdbStream | null;
    try {
      control = await connectStream(serial, scid, hub);
    } catch (error) {
      stream.close();
      throw error;
    }
    if (!control || isClosed(hub)) {
      stream.close();
      control?.close();
      return;
    }
    hub.state = { phase: "streaming", stream, control };
    void drainControl(control);

    const codecMeta = await stream.read(12);
    const codecId = codecMeta.readUInt32BE(0);
    const width = codecMeta.readUInt32BE(4);
    const height = codecMeta.readUInt32BE(8);
    if (codecId !== H264_CODEC_ID || width === 0 || height === 0) {
      throw new Error(`Unexpected scrcpy codec header: 0x${codecId.toString(16)} (${width}x${height}).`);
    }
    let deviceWidth = width;
    let deviceHeight = height;
    if (wmSize) {
      const videoLandscape = width > height;
      const shortSide = Math.min(wmSize.width, wmSize.height);
      const longSide = Math.max(wmSize.width, wmSize.height);
      deviceWidth = videoLandscape ? longSide : shortSide;
      deviceHeight = videoLandscape ? shortSide : longSide;
    }
    const meta: MetaPacket = {
      kind: "meta",
      codec: "h264",
      width,
      height,
      deviceWidth,
      deviceHeight,
    };
    hub.meta = meta;
    broadcast(hub, meta);

    while (isStreaming(hub)) {
      const headerBuf = await stream.read(12);
      const ptsAndFlags = headerBuf.readBigUInt64BE(0);
      const size = headerBuf.readUInt32BE(8);
      if (size > MAX_PACKET_BYTES) {
        throw new Error(`scrcpy packet size ${size} exceeds limit.`);
      }
      const payloadBuf = await stream.read(size);
      const config = (ptsAndFlags & PACKET_FLAG_CONFIG) !== 0n;
      const keyframe = (ptsAndFlags & PACKET_FLAG_KEY_FRAME) !== 0n;
      const frame: FramePacket = {
        kind: "frame",
        header: toBytes(headerBuf),
        payload: toBytes(payloadBuf),
        config,
        keyframe,
      };
      if (config) {
        hub.configFrame = frame;
        if (!keyframe) hub.keyframeFrame = undefined;
      }
      if (keyframe) hub.keyframeFrame = frame;
      broadcast(hub, frame);
    }
  } catch (error) {
    if (isClosed(hub)) return;
    if (
      isStreaming(hub) &&
      hub.meta &&
      error instanceof Error &&
      !(error instanceof AdbError) &&
      error.message === "adb closed the connection"
    ) {
      broadcast(hub, { kind: "closed", reason: "stream_ended" });
    } else if (error instanceof AdbError && error.gone) {
      broadcast(hub, { kind: "error", type: "phone_gone", message: error.message });
    } else {
      broadcast(hub, {
        kind: "error",
        type: "mirror_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  } finally {
    const wasOpen = !isClosed(hub);
    closeHub(serial, hub);
    if (wasOpen) hub.subscribers.clear();
  }
}
