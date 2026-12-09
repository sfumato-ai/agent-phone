import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import * as appleDevices from "./apple-devices";
import * as env from "./env";
import type {
  IosDisplayInfo,
  IosHidButtonState,
  IosHidClient,
  IosHidDigitizerEventType,
  IosHidDragOptions,
  IosHidEdge,
  IosHidEndpoint,
  IosLockState,
  IosScreenCaptureClient,
  RemotectlDevice,
  RemotectlDumpstate,
  XpcDictionary,
  XpcTaggedValue,
  XpcValue,
  XpcWrapperFrame,
} from "./types";

const execFileAsync = promisify(execFile);

const XPC_WRAPPER_MAGIC = 0x29b00b92;
const XPC_PAYLOAD_MAGIC = 0x42133742;
const XPC_PAYLOAD_VERSION = 0x00000005;
const XPC_WRAPPER_HEADER_SIZE = 24;
const XPC_PAYLOAD_HEADER_SIZE = 8;

const XPC_FLAG_ALWAYS_SET = 0x00000001;
const XPC_FLAG_DATA_PRESENT = 0x00000100;
const XPC_FLAG_HANDSHAKE_TERM = 0x00000201;
const XPC_FLAG_WANTING_REPLY = 0x00010000;
const XPC_FLAG_INIT_HANDSHAKE = 0x00400000;

const XPC_TYPE = {
  NULL: 0x00001000,
  BOOL: 0x00002000,
  INT64: 0x00003000,
  UINT64: 0x00004000,
  DOUBLE: 0x00005000,
  POINTER: 0x00006000,
  DATE: 0x00007000,
  DATA: 0x00008000,
  STRING: 0x00009000,
  UUID: 0x0000a000,
  FD: 0x0000b000,
  SHMEM: 0x0000c000,
  ARRAY: 0x0000e000,
  DICTIONARY: 0x0000f000,
  FILE_TRANSFER: 0x0001a000,
} as const;

const HTTP2_PREFACE = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", "ascii");
const HTTP2_FRAME_HEADER_SIZE = 9;
const HTTP2_FRAME_DATA = 0x00;
const HTTP2_FRAME_HEADERS = 0x01;
const HTTP2_FRAME_RST_STREAM = 0x03;
const HTTP2_FRAME_SETTINGS = 0x04;
const HTTP2_FRAME_PING = 0x06;
const HTTP2_FRAME_GOAWAY = 0x07;
const HTTP2_FRAME_WINDOW_UPDATE = 0x08;

const HTTP2_FLAG_ACK = 0x01;
const HTTP2_FLAG_END_HEADERS = 0x04;
const HTTP2_FLAG_PADDED = 0x08;

const HTTP2_SETTING_MAX_CONCURRENT_STREAMS = 0x03;
const HTTP2_SETTING_INITIAL_WINDOW_SIZE = 0x04;
const HTTP2_SETTING_MAX_FRAME_SIZE = 0x05;

const DEFAULT_MAX_CONCURRENT_STREAMS = 100;
const DEFAULT_INITIAL_WINDOW_SIZE = 16 * 1024 * 1024;
const DEFAULT_PEER_WINDOW_SIZE = 65_535;
const DEFAULT_MAX_OUTBOUND_FRAME_SIZE = 16_384;
const ROOT_CHANNEL = 1;
const REPLY_CHANNEL = 3;

const INDIGO_SERVICE_NAME = "com.apple.coredevice.hid.indigo";
const APP_SERVICE_NAME = "com.apple.coredevice.appservice";
const SCREEN_CAPTURE_SERVICE_NAME = "com.apple.coredevice.screencaptureservice";
const DEVICE_INFO_SERVICE_NAME = "com.apple.coredevice.deviceinfo";
const PASTEBOARD_SERVICE_NAME = "com.apple.coredevice.pasteboardservice";
const AX_AUDIT_SERVICE_NAME = "com.apple.accessibility.axAuditDaemon.remoteserver.shim.remote";

const LAUNCH_APP_FEATURE = "com.apple.coredevice.feature.launchapplication";
const GET_DISPLAY_INFO_FEATURE = "com.apple.coredevice.feature.getdisplayinfo";
const GET_LOCK_STATE_FEATURE = "com.apple.coredevice.feature.getlockstate";
const GET_LOCK_STATE_ACTION = "com.apple.coredevice.action.lockstate";
const CAPTURE_SCREENSHOT_FEATURE = "com.apple.coredevice.feature.capturescreenshot";
const CAPTURE_SCREENSHOT_ACTION = "com.apple.coredevice.action.capturescreenshot";

const COREDEVICE_PROTOCOL_VERSION = 2n;
const COREDEVICE_VERSION_MAJOR = 629n;
const COREDEVICE_VERSION_MINOR = 3n;
const COREDEVICE_VERSION_STRING = "629.3";
const COREDEVICE_RPC_TIMEOUT_MS = 10_000;

const DEFAULT_RSD_PORT = 58_783;
const TUNNEL_CONTROL_PORT = 49_152;
const LOCKDOWN_PORT = 62_078;
const REMOTE_XPC_VERSION_FLAGS = 0x0100000000000006n;
const MESSAGING_PROTOCOL_VERSION = 7n;

const CONSUMER_USAGE_PAGE = 0x0c;
const USAGE_HOME = 0x40;
const USAGE_VOLUME_UP = 0xe9;
const USAGE_VOLUME_DOWN = 0xea;
const USAGE_POWER_LOCK = 0x30;

const CACHED_CONNECT_TIMEOUT_MS = 400;
const CACHED_HANDSHAKE_TIMEOUT_MS = 1_500;
const TUNNELD_TIMEOUT_MS = 250;
const REMOTECTL_TIMEOUT_MS = 1_500;
const DNSSD_TIMEOUT_MS = 350;
const FAST_PORT_PROBE_TIMEOUT_MS = 200;
const SCAN_PORT_PROBE_TIMEOUT_MS = 120;
const SCAN_RSD_REPLY_TIMEOUT_MS = 350;
const SCAN_CONCURRENCY = 64;
const HANDSHAKE_TIMEOUT_MS = 3_000;
const RSD_PEER_INFO_TIMEOUT_MS = 5_000;

const DIGITIZER_EVENT_CODES: Record<IosHidDigitizerEventType, bigint> = {
  start: 0n,
  move: 1n,
  end: 2n,
};

const DIGITIZER_EDGE_CODES: Record<IosHidEdge, bigint> = {
  none: 0n,
  top: 1n,
  left: 2n,
  bottom: 3n,
  right: 4n,
};

const BUTTON_STATE_CODES: Record<IosHidButtonState, bigint> = {
  down: 1n,
  up: 2n,
  canceled: 3n,
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });
const EMPTY_XML_PLIST_BYTES = textEncoder.encode(
  '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict/>\n</plist>\n',
);

export function uint64(value: bigint): XpcTaggedValue {
  return { kind: "uint64", value };
}

export function int64(value: bigint): XpcTaggedValue {
  return { kind: "int64", value };
}

export function dateNanoseconds(nanoseconds: bigint): XpcTaggedValue {
  return { kind: "date", nanoseconds };
}

export function uuidValue(bytes: Uint8Array): XpcTaggedValue {
  if (bytes.byteLength !== 16) {
    throw new Error(`Expected 16-byte UUID, got ${bytes.byteLength} bytes.`);
  }
  return { kind: "uuid", bytes: new Uint8Array(bytes) };
}

export function parseUuidBytes(uuidText: string): Uint8Array {
  const hex = uuidText.trim().replaceAll("-", "");
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) {
    throw new Error(`Invalid UUID: ${uuidText}`);
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function paddingLength(byteLength: number): number {
  return (4 - (byteLength % 4)) % 4;
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let totalLength = 0;
  for (const chunk of chunks) {
    totalLength += chunk.byteLength;
  }
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function writeUint32Le(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value >>> 0, true);
  return bytes;
}

function encodeAlignedCString(text: string): Uint8Array {
  const encoded = textEncoder.encode(text);
  const lengthWithNull = encoded.byteLength + 1;
  const total = lengthWithNull + paddingLength(lengthWithNull);
  const output = new Uint8Array(total);
  output.set(encoded, 0);
  return output;
}

function isTaggedValue(value: XpcValue | undefined): value is XpcTaggedValue {
  if (
    value === undefined ||
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value instanceof Uint8Array
  ) {
    return false;
  }
  const candidate = value as { kind?: unknown };
  return (
    candidate.kind === "int64" ||
    candidate.kind === "uint64" ||
    candidate.kind === "date" ||
    candidate.kind === "uuid" ||
    candidate.kind === "fd" ||
    candidate.kind === "shmem" ||
    candidate.kind === "fileTransfer"
  );
}

export function encodeXpcObject(value: XpcValue): Uint8Array {
  if (value === null) {
    return writeUint32Le(XPC_TYPE.NULL);
  }
  if (typeof value === "boolean") {
    const output = new Uint8Array(8);
    const view = new DataView(output.buffer);
    view.setUint32(0, XPC_TYPE.BOOL, true);
    view.setUint32(4, value ? 1 : 0, true);
    return output;
  }
  if (typeof value === "number") {
    const output = new Uint8Array(12);
    const view = new DataView(output.buffer);
    view.setUint32(0, XPC_TYPE.DOUBLE, true);
    view.setFloat64(4, value, true);
    return output;
  }
  if (typeof value === "string") {
    const encoded = textEncoder.encode(value);
    const lengthWithNull = encoded.byteLength + 1;
    const paddedLength = lengthWithNull + paddingLength(lengthWithNull);
    const output = new Uint8Array(8 + paddedLength);
    const view = new DataView(output.buffer);
    view.setUint32(0, XPC_TYPE.STRING, true);
    view.setUint32(4, lengthWithNull, true);
    output.set(encoded, 8);
    return output;
  }
  if (value instanceof Uint8Array) {
    const paddedLength = value.byteLength + paddingLength(value.byteLength);
    const output = new Uint8Array(8 + paddedLength);
    const view = new DataView(output.buffer);
    view.setUint32(0, XPC_TYPE.DATA, true);
    view.setUint32(4, value.byteLength, true);
    output.set(value, 8);
    return output;
  }
  if (isTaggedValue(value)) {
    switch (value.kind) {
      case "int64": {
        const output = new Uint8Array(12);
        const view = new DataView(output.buffer);
        view.setUint32(0, XPC_TYPE.INT64, true);
        view.setBigInt64(4, value.value, true);
        return output;
      }
      case "uint64": {
        const output = new Uint8Array(12);
        const view = new DataView(output.buffer);
        view.setUint32(0, XPC_TYPE.UINT64, true);
        view.setBigUint64(4, value.value, true);
        return output;
      }
      case "date": {
        const output = new Uint8Array(12);
        const view = new DataView(output.buffer);
        view.setUint32(0, XPC_TYPE.DATE, true);
        view.setBigInt64(4, value.nanoseconds, true);
        return output;
      }
      case "uuid": {
        if (value.bytes.byteLength !== 16) {
          throw new Error(`Expected 16-byte UUID, got ${value.bytes.byteLength} bytes.`);
        }
        const output = new Uint8Array(20);
        new DataView(output.buffer).setUint32(0, XPC_TYPE.UUID, true);
        output.set(value.bytes, 4);
        return output;
      }
      case "fd": {
        const output = new Uint8Array(8);
        const view = new DataView(output.buffer);
        view.setUint32(0, XPC_TYPE.FD, true);
        view.setUint32(4, value.value >>> 0, true);
        return output;
      }
      case "shmem": {
        const output = new Uint8Array(12);
        const view = new DataView(output.buffer);
        view.setUint32(0, XPC_TYPE.SHMEM, true);
        view.setUint32(4, value.length >>> 0, true);
        return output;
      }
      case "fileTransfer": {
        const inner = encodeXpcObject(value.value);
        const output = new Uint8Array(12 + inner.byteLength);
        const view = new DataView(output.buffer);
        view.setUint32(0, XPC_TYPE.FILE_TRANSFER, true);
        view.setBigUint64(4, value.messageId, true);
        output.set(inner, 12);
        return output;
      }
    }
  }
  if (Array.isArray(value)) {
    const encodedItems = value.map((item) => encodeXpcObject(item));
    let itemsLength = 0;
    for (const item of encodedItems) {
      itemsLength += item.byteLength;
    }
    const header = new Uint8Array(12);
    const view = new DataView(header.buffer);
    view.setUint32(0, XPC_TYPE.ARRAY, true);
    view.setUint32(4, 4 + itemsLength, true);
    view.setUint32(8, value.length, true);
    return concatChunks([header, ...encodedItems]);
  }

  const entries = Object.entries(value);
  const encodedParts: Uint8Array[] = [];
  let entriesLength = 0;
  for (const [entryKey, entryValue] of entries) {
    const keyBytes = encodeAlignedCString(entryKey);
    const valueBytes = encodeXpcObject(entryValue);
    encodedParts.push(keyBytes, valueBytes);
    entriesLength += keyBytes.byteLength + valueBytes.byteLength;
  }
  const header = new Uint8Array(12);
  const view = new DataView(header.buffer);
  view.setUint32(0, XPC_TYPE.DICTIONARY, true);
  view.setUint32(4, 4 + entriesLength, true);
  view.setUint32(8, entries.length, true);
  return concatChunks([header, ...encodedParts]);
}

function assertRemaining(bytes: Uint8Array, offset: number, needed: number): void {
  if (offset + needed > bytes.byteLength) {
    throw new RangeError(
      `Truncated XPC object: need ${needed} bytes at offset ${offset}, have ${bytes.byteLength}.`,
    );
  }
}

export function decodeXpcObject(
  bytes: Uint8Array,
  startOffset = 0,
): { value: XpcValue; nextOffset: number } {
  assertRemaining(bytes, startOffset, 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = view.getUint32(startOffset, true);
  let offset = startOffset + 4;

  switch (tag) {
    case XPC_TYPE.NULL:
      return { value: null, nextOffset: offset };
    case XPC_TYPE.BOOL: {
      assertRemaining(bytes, offset, 4);
      const raw = view.getUint32(offset, true);
      return { value: raw !== 0, nextOffset: offset + 4 };
    }
    case XPC_TYPE.INT64: {
      assertRemaining(bytes, offset, 8);
      return { value: int64(view.getBigInt64(offset, true)), nextOffset: offset + 8 };
    }
    case XPC_TYPE.UINT64: {
      assertRemaining(bytes, offset, 8);
      return { value: uint64(view.getBigUint64(offset, true)), nextOffset: offset + 8 };
    }
    case XPC_TYPE.DOUBLE: {
      assertRemaining(bytes, offset, 8);
      return { value: view.getFloat64(offset, true), nextOffset: offset + 8 };
    }
    case XPC_TYPE.POINTER:
      throw new Error("XPC POINTER objects cannot be decoded.");
    case XPC_TYPE.DATE: {
      assertRemaining(bytes, offset, 8);
      return { value: dateNanoseconds(view.getBigInt64(offset, true)), nextOffset: offset + 8 };
    }
    case XPC_TYPE.DATA: {
      assertRemaining(bytes, offset, 4);
      const byteLength = view.getUint32(offset, true);
      offset += 4;
      const padded = byteLength + paddingLength(byteLength);
      assertRemaining(bytes, offset, padded);
      const slice = new Uint8Array(bytes.subarray(offset, offset + byteLength));
      return { value: slice, nextOffset: offset + padded };
    }
    case XPC_TYPE.STRING: {
      assertRemaining(bytes, offset, 4);
      const lengthWithNull = view.getUint32(offset, true);
      offset += 4;
      const padded = lengthWithNull + paddingLength(lengthWithNull);
      assertRemaining(bytes, offset, padded);
      const stringLength =
        lengthWithNull > 0 && bytes[offset + lengthWithNull - 1] === 0
          ? lengthWithNull - 1
          : lengthWithNull;
      const decoded = textDecoder.decode(bytes.subarray(offset, offset + stringLength));
      return { value: decoded, nextOffset: offset + padded };
    }
    case XPC_TYPE.UUID: {
      assertRemaining(bytes, offset, 16);
      const slice = new Uint8Array(bytes.subarray(offset, offset + 16));
      return { value: { kind: "uuid", bytes: slice }, nextOffset: offset + 16 };
    }
    case XPC_TYPE.FD: {
      assertRemaining(bytes, offset, 4);
      return { value: { kind: "fd", value: view.getUint32(offset, true) }, nextOffset: offset + 4 };
    }
    case XPC_TYPE.SHMEM: {
      assertRemaining(bytes, offset, 8);
      return {
        value: { kind: "shmem", length: view.getUint32(offset, true) },
        nextOffset: offset + 8,
      };
    }
    case XPC_TYPE.ARRAY: {
      assertRemaining(bytes, offset, 8);
      const bodyLength = view.getUint32(offset, true);
      const bodyStart = offset + 4;
      assertRemaining(bytes, bodyStart, bodyLength);
      const count = view.getUint32(bodyStart, true);
      let cursor = bodyStart + 4;
      const items: XpcValue[] = [];
      for (let i = 0; i < count; i++) {
        const decoded = decodeXpcObject(bytes, cursor);
        items.push(decoded.value);
        cursor = decoded.nextOffset;
      }
      return { value: items, nextOffset: bodyStart + bodyLength };
    }
    case XPC_TYPE.DICTIONARY: {
      assertRemaining(bytes, offset, 8);
      const bodyLength = view.getUint32(offset, true);
      const bodyStart = offset + 4;
      assertRemaining(bytes, bodyStart, bodyLength);
      const count = view.getUint32(bodyStart, true);
      let cursor = bodyStart + 4;
      const dictionary: XpcDictionary = {};
      for (let i = 0; i < count; i++) {
        let nullIndex = cursor;
        while (nullIndex < bodyStart + bodyLength && bytes[nullIndex] !== 0) {
          nullIndex += 1;
        }
        if (nullIndex >= bodyStart + bodyLength) {
          throw new Error("Unterminated XPC dictionary key.");
        }
        const entryKey = textDecoder.decode(bytes.subarray(cursor, nullIndex));
        const keyLengthWithNull = nullIndex - cursor + 1;
        cursor += keyLengthWithNull + paddingLength(keyLengthWithNull);
        const decoded = decodeXpcObject(bytes, cursor);
        dictionary[entryKey] = decoded.value;
        cursor = decoded.nextOffset;
      }
      return { value: dictionary, nextOffset: bodyStart + bodyLength };
    }
    case XPC_TYPE.FILE_TRANSFER: {
      assertRemaining(bytes, offset, 8);
      const messageId = view.getBigUint64(offset, true);
      const inner = decodeXpcObject(bytes, offset + 8);
      return {
        value: { kind: "fileTransfer", messageId, value: inner.value },
        nextOffset: inner.nextOffset,
      };
    }
    default:
      // [NOTE] RemoteXPC includes payload-less metadata tags (such as ENDPOINT or MACH_SEND) that consume zero body bytes.
      return { value: null, nextOffset: offset };
  }
}

export function encodeXpcWrapper(
  payload: XpcDictionary | undefined,
  options?: { flags?: number; messageId?: bigint; wantingReply?: boolean },
): Uint8Array {
  let body: Uint8Array = new Uint8Array(0);
  if (payload !== undefined) {
    const encodedObject = encodeXpcObject(payload);
    body = new Uint8Array(XPC_PAYLOAD_HEADER_SIZE + encodedObject.byteLength);
    const payloadView = new DataView(body.buffer);
    payloadView.setUint32(0, XPC_PAYLOAD_MAGIC, true);
    payloadView.setUint32(4, XPC_PAYLOAD_VERSION, true);
    body.set(encodedObject, XPC_PAYLOAD_HEADER_SIZE);
  }

  let flags = options?.flags;
  if (flags === undefined) {
    flags = XPC_FLAG_ALWAYS_SET;
    // [NOTE] RemoteXPC expects empty handshake dicts to omit DATA_PRESENT while non-empty dicts set it.
    if (payload !== undefined && Object.keys(payload).length > 0) {
      flags |= XPC_FLAG_DATA_PRESENT;
    }
    if (options?.wantingReply) {
      flags |= XPC_FLAG_WANTING_REPLY;
    }
  }

  const output = new Uint8Array(XPC_WRAPPER_HEADER_SIZE + body.byteLength);
  const view = new DataView(output.buffer);
  view.setUint32(0, XPC_WRAPPER_MAGIC, true);
  view.setUint32(4, flags >>> 0, true);
  view.setBigUint64(8, BigInt(body.byteLength), true);
  view.setBigUint64(16, options?.messageId ?? 0n, true);
  output.set(body, XPC_WRAPPER_HEADER_SIZE);
  return output;
}

export function decodeXpcWrapper(bytes: Uint8Array): XpcWrapperFrame | undefined {
  if (bytes.byteLength < XPC_WRAPPER_HEADER_SIZE) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== XPC_WRAPPER_MAGIC) {
    throw new Error(`Unexpected XPC wrapper magic: 0x${magic.toString(16)}`);
  }
  const flags = view.getUint32(4, true);
  const payloadSize = Number(view.getBigUint64(8, true));
  const messageId = view.getBigUint64(16, true);
  if (bytes.byteLength < XPC_WRAPPER_HEADER_SIZE + payloadSize) return undefined;
  if (payloadSize < XPC_PAYLOAD_HEADER_SIZE) {
    return { flags, messageId, payload: undefined };
  }
  const payloadMagic = view.getUint32(XPC_WRAPPER_HEADER_SIZE, true);
  const payloadVersion = view.getUint32(XPC_WRAPPER_HEADER_SIZE + 4, true);
  if (payloadMagic !== XPC_PAYLOAD_MAGIC || payloadVersion !== XPC_PAYLOAD_VERSION) {
    return { flags, messageId, payload: undefined };
  }
  const payloadSlice = bytes.subarray(
    XPC_WRAPPER_HEADER_SIZE + XPC_PAYLOAD_HEADER_SIZE,
    XPC_WRAPPER_HEADER_SIZE + payloadSize,
  );
  try {
    const { value } = decodeXpcObject(payloadSlice, 0);
    return { flags, messageId, payload: value };
  } catch {
    return { flags, messageId, payload: undefined };
  }
}

function encodeHttp2Frame(
  type: number,
  flags: number,
  streamId: number,
  payload: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const length = payload.byteLength;
  const frame = new Uint8Array(HTTP2_FRAME_HEADER_SIZE + length);
  frame[0] = (length >>> 16) & 0xff;
  frame[1] = (length >>> 8) & 0xff;
  frame[2] = length & 0xff;
  frame[3] = type & 0xff;
  frame[4] = flags & 0xff;
  const view = new DataView(frame.buffer);
  view.setUint32(5, streamId & 0x7fffffff, false);
  frame.set(payload, HTTP2_FRAME_HEADER_SIZE);
  return frame;
}

function encodeSettingsFrame(
  entries: readonly (readonly [number, number])[],
  ack = false,
): Uint8Array {
  if (ack) {
    return encodeHttp2Frame(HTTP2_FRAME_SETTINGS, HTTP2_FLAG_ACK, 0);
  }
  const payload = new Uint8Array(entries.length * 6);
  const view = new DataView(payload.buffer);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    view.setUint16(i * 6, entry[0], false);
    view.setUint32(i * 6 + 2, entry[1] >>> 0, false);
  }
  return encodeHttp2Frame(HTTP2_FRAME_SETTINGS, 0, 0, payload);
}

function encodeWindowUpdateFrame(streamId: number, increment: number): Uint8Array {
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setUint32(0, increment & 0x7fffffff, false);
  return encodeHttp2Frame(HTTP2_FRAME_WINDOW_UPDATE, 0, streamId, payload);
}

type OutboundQueueEntry = {
  streamId: number;
  bytes: Uint8Array;
  offset: number;
};

type ResponseWaiter = {
  resolve: (dictionary: XpcDictionary) => void;
  reject: (error: Error) => void;
};

function asXpcDictionary(value: XpcValue | undefined): XpcDictionary | undefined {
  if (
    value === undefined ||
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value instanceof Uint8Array ||
    isTaggedValue(value)
  ) {
    return undefined;
  }
  return value as XpcDictionary;
}

function abortableSleep(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || delayMs <= 0) return Promise.resolve();
  return new Promise((resolvePromise) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

type ConnectedSocket = {
  socket: Socket;
  takeEarlyData: () => Uint8Array[];
  destroy: () => void;
};

function connectTcpSocket(
  host: string,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ConnectedSocket> {
  if (signal?.aborted) {
    return Promise.reject(new Error("hid_aborted"));
  }
  return new Promise((resolveSocket, rejectSocket) => {
    let settled = false;
    const family = host.includes(":") ? 6 : 4;
    const socket = createConnection({ host, port, family });
    socket.setNoDelay(true);

    // [NOTE] iOS RSD sends HTTP/2 SETTINGS immediately on TCP accept; Bun drops bytes arriving before a data listener is attached.
    const earlyChunks: Uint8Array[] = [];
    const onEarlyData = (chunk: Buffer) => {
      if (chunk.byteLength > 0) earlyChunks.push(new Uint8Array(chunk));
    };
    const onIdleError = () => {};
    socket.on("data", onEarlyData);

    const cleanupConnect = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.off("connect", onConnect);
      socket.off("error", onError);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanupConnect();
      socket.off("data", onEarlyData);
      socket.destroy();
      rejectSocket(error);
    };

    const onAbort = () => fail(new Error("hid_aborted"));
    const onError = (error: Error) => fail(error);
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanupConnect();
      socket.on("error", onIdleError);
      let detached = false;
      const detach = () => {
        if (detached) return;
        detached = true;
        socket.off("data", onEarlyData);
        socket.off("error", onIdleError);
      };
      resolveSocket({
        socket,
        takeEarlyData: () => {
          detach();
          return earlyChunks.splice(0);
        },
        destroy: () => {
          detach();
          earlyChunks.length = 0;
          socket.destroy();
        },
      });
    };

    const timer = setTimeout(
      () => fail(new Error(`TCP connect timeout to [${host}]:${port}`)),
      timeoutMs,
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}

type IncomingStreamQueue = {
  chunks: Uint8Array[];
  length: number;
};

class RemoteXpcChannel {
  private readonly socket: Socket;
  private takeEarlyData?: () => Uint8Array[];
  private closed = false;
  private incomingBytes: Uint8Array = new Uint8Array(0);
  private readonly streamQueues = new Map<number, IncomingStreamQueue>();
  private nextRootMessageId = 0n;
  private peerInitialWindowSize = DEFAULT_PEER_WINDOW_SIZE;
  private outboundConnectionWindow = DEFAULT_PEER_WINDOW_SIZE;
  private readonly outboundStreamWindows = new Map<number, number>();
  private maxOutboundFrameSize = DEFAULT_MAX_OUTBOUND_FRAME_SIZE;
  private readonly outboundQueue: OutboundQueueEntry[] = [];
  private readonly queuedResponses: XpcDictionary[] = [];
  private readonly responseWaiters: ResponseWaiter[] = [];
  private handshakeResolver?: () => void;
  private handshakeRejecter?: (error: Error) => void;

  constructor(connection: ConnectedSocket) {
    this.socket = connection.socket;
    this.takeEarlyData = connection.takeEarlyData;
    this.socket.setNoDelay(true);
  }

  get isOpen(): boolean {
    return !this.closed && !this.socket.destroyed && this.socket.writable;
  }

  async handshake(timeoutMs = HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<void> {
    if (!this.isOpen) throw new Error("RemoteXPC socket is closed.");
    if (signal?.aborted) {
      this.close();
      throw new Error("hid_aborted");
    }

    const handshakePromise = new Promise<void>((resolveHandshake, rejectHandshake) => {
      this.handshakeResolver = resolveHandshake;
      this.handshakeRejecter = rejectHandshake;
    });

    const emptyDictWrapper = encodeXpcWrapper({}, { messageId: 0n });
    const termWrapper = encodeXpcWrapper(undefined, {
      flags: XPC_FLAG_HANDSHAKE_TERM,
      messageId: 0n,
    });
    const initReplyWrapper = encodeXpcWrapper(undefined, {
      flags: XPC_FLAG_ALWAYS_SET | XPC_FLAG_INIT_HANDSHAKE,
      messageId: 0n,
    });
    // [NOTE] RemoteXPC requires odd client message IDs starting at 1 after the initial message-0 handshake dictionary.
    this.nextRootMessageId = 1n;

    // [NOTE] Frame order must match devicectl (HEADERS#1, DATA#1 init, HEADERS#3, DATA#1 term, DATA#3 INIT_HANDSHAKE) or remoted cancels the channel.
    const handshakeBatch = concatChunks([
      HTTP2_PREFACE,
      encodeSettingsFrame([
        [HTTP2_SETTING_MAX_CONCURRENT_STREAMS, DEFAULT_MAX_CONCURRENT_STREAMS],
        [HTTP2_SETTING_INITIAL_WINDOW_SIZE, DEFAULT_INITIAL_WINDOW_SIZE],
      ]),
      encodeWindowUpdateFrame(0, DEFAULT_INITIAL_WINDOW_SIZE - DEFAULT_PEER_WINDOW_SIZE),
      encodeHttp2Frame(HTTP2_FRAME_HEADERS, HTTP2_FLAG_END_HEADERS, ROOT_CHANNEL),
      encodeHttp2Frame(HTTP2_FRAME_DATA, 0, ROOT_CHANNEL, emptyDictWrapper),
      encodeHttp2Frame(HTTP2_FRAME_HEADERS, HTTP2_FLAG_END_HEADERS, REPLY_CHANNEL),
      encodeHttp2Frame(HTTP2_FRAME_DATA, 0, ROOT_CHANNEL, termWrapper),
      encodeHttp2Frame(HTTP2_FRAME_DATA, 0, REPLY_CHANNEL, initReplyWrapper),
    ]);
    this.consumeOutboundWindow(ROOT_CHANNEL, emptyDictWrapper.byteLength + termWrapper.byteLength);
    this.consumeOutboundWindow(REPLY_CHANNEL, initReplyWrapper.byteLength);
    this.socket.write(handshakeBatch);

    const earlyChunks = this.takeEarlyData?.() ?? [];
    this.takeEarlyData = undefined;
    this.socket.on("data", this.handleSocketData);
    this.socket.on("error", this.handleSocketClose);
    this.socket.on("close", this.handleSocketClose);
    this.socket.on("end", this.handleSocketClose);
    for (const chunk of earlyChunks) {
      if (this.closed) break;
      this.handleSocketData(chunk);
    }

    await new Promise<void>((resolveWait, rejectWait) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.close();
        rejectWait(new Error("hid_aborted"));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        this.close();
        rejectWait(new Error("RemoteXPC handshake timed out."));
      }, timeoutMs);

      signal?.addEventListener("abort", onAbort, { once: true });
      handshakePromise.then(
        () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolveWait();
        },
        (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          rejectWait(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  sendRequest(dictionary: XpcDictionary, wantingReply = false): void {
    if (!this.isOpen) {
      throw new Error("RemoteXPC channel is closed.");
    }
    const messageId = this.nextRootMessageId;
    this.nextRootMessageId = (this.nextRootMessageId + 1n) | 1n;
    const wrapper = encodeXpcWrapper(dictionary, { messageId, wantingReply });
    this.enqueueOutboundData(ROOT_CHANNEL, wrapper);
  }

  receiveResponse(
    timeoutMs = RSD_PEER_INFO_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<XpcDictionary> {
    const queued = this.queuedResponses.shift();
    if (queued) return Promise.resolve(queued);
    if (!this.isOpen) {
      return Promise.reject(new Error("RemoteXPC channel is closed."));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("hid_aborted"));
    }

    return new Promise<XpcDictionary>((resolveResponse, rejectResponse) => {
      let settled = false;
      const waiter: ResponseWaiter = {
        resolve: (dictionary) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolveResponse(dictionary);
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          rejectResponse(error);
        },
      };
      const removeWaiter = () => {
        const index = this.responseWaiters.indexOf(waiter);
        if (index !== -1) this.responseWaiters.splice(index, 1);
      };
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        removeWaiter();
      };
      const onAbort = () => waiter.reject(new Error("hid_aborted"));
      const timer = setTimeout(
        () => waiter.reject(new Error("RemoteXPC reply timed out.")),
        timeoutMs,
      );

      signal?.addEventListener("abort", onAbort, { once: true });
      this.responseWaiters.push(waiter);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.takeEarlyData?.();
    this.takeEarlyData = undefined;
    this.socket.off("data", this.handleSocketData);
    this.socket.off("error", this.handleSocketClose);
    this.socket.off("close", this.handleSocketClose);
    this.socket.off("end", this.handleSocketClose);
    this.outboundQueue.length = 0;
    this.streamQueues.clear();
    const error = new Error("RemoteXPC connection closed.");
    if (this.handshakeRejecter) {
      const reject = this.handshakeRejecter;
      this.handshakeResolver = undefined;
      this.handshakeRejecter = undefined;
      reject(error);
    }
    while (this.responseWaiters.length > 0) {
      this.responseWaiters.shift()?.reject(error);
    }
    this.socket.destroy();
  }

  private outboundBudget(streamId: number): number {
    const streamWindow = this.outboundStreamWindows.get(streamId) ?? this.peerInitialWindowSize;
    return Math.max(
      0,
      Math.min(this.outboundConnectionWindow, streamWindow, this.maxOutboundFrameSize),
    );
  }

  private consumeOutboundWindow(streamId: number, amount: number): void {
    this.outboundConnectionWindow -= amount;
    const currentStreamWindow =
      this.outboundStreamWindows.get(streamId) ?? this.peerInitialWindowSize;
    this.outboundStreamWindows.set(streamId, currentStreamWindow - amount);
  }

  private enqueueOutboundData(streamId: number, bytes: Uint8Array): void {
    if (this.outboundQueue.length === 0 && bytes.byteLength <= this.outboundBudget(streamId)) {
      this.consumeOutboundWindow(streamId, bytes.byteLength);
      this.socket.write(encodeHttp2Frame(HTTP2_FRAME_DATA, 0, streamId, bytes));
      return;
    }
    this.outboundQueue.push({ streamId, bytes, offset: 0 });
    this.flushOutboundQueue();
  }

  private flushOutboundQueue(): void {
    while (this.isOpen && this.outboundQueue.length > 0) {
      const head = this.outboundQueue[0];
      if (!head) break;
      const budget = this.outboundBudget(head.streamId);
      if (budget <= 0) break;
      const remaining = head.bytes.byteLength - head.offset;
      const sendLength = Math.min(budget, remaining);
      const slice = head.bytes.subarray(head.offset, head.offset + sendLength);
      head.offset += sendLength;
      this.consumeOutboundWindow(head.streamId, sendLength);
      this.socket.write(encodeHttp2Frame(HTTP2_FRAME_DATA, 0, head.streamId, slice));
      if (head.offset >= head.bytes.byteLength) {
        this.outboundQueue.shift();
      }
    }
  }

  private readonly handleSocketClose = (): void => {
    this.close();
  };

  private readonly handleSocketData = (chunk: Uint8Array): void => {
    if (this.closed || chunk.byteLength === 0) return;
    this.incomingBytes =
      this.incomingBytes.byteLength === 0
        ? new Uint8Array(chunk)
        : concatChunks([this.incomingBytes, chunk]);

    while (!this.closed && this.incomingBytes.byteLength >= HTTP2_FRAME_HEADER_SIZE) {
      const payloadLength =
        ((this.incomingBytes[0] ?? 0) << 16) |
        ((this.incomingBytes[1] ?? 0) << 8) |
        (this.incomingBytes[2] ?? 0);
      const totalFrameSize = HTTP2_FRAME_HEADER_SIZE + payloadLength;
      if (this.incomingBytes.byteLength < totalFrameSize) break;

      const frameType = this.incomingBytes[3] ?? 0;
      const frameFlags = this.incomingBytes[4] ?? 0;
      const headerView = new DataView(
        this.incomingBytes.buffer,
        this.incomingBytes.byteOffset,
        this.incomingBytes.byteLength,
      );
      const streamId = headerView.getUint32(5, false) & 0x7fffffff;
      const framePayload = this.incomingBytes.subarray(HTTP2_FRAME_HEADER_SIZE, totalFrameSize);
      this.incomingBytes =
        totalFrameSize === this.incomingBytes.byteLength
          ? new Uint8Array(0)
          : this.incomingBytes.subarray(totalFrameSize);

      this.handleHttp2Frame(frameType, frameFlags, streamId, framePayload);
    }
  };

  private handleHttp2Frame(
    frameType: number,
    frameFlags: number,
    streamId: number,
    payload: Uint8Array,
  ): void {
    switch (frameType) {
      case HTTP2_FRAME_SETTINGS: {
        if ((frameFlags & HTTP2_FLAG_ACK) !== 0) return;
        const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        for (let offset = 0; offset + 6 <= payload.byteLength; offset += 6) {
          const settingId = view.getUint16(offset, false);
          const settingValue = view.getUint32(offset + 2, false);
          if (settingId === HTTP2_SETTING_INITIAL_WINDOW_SIZE) {
            const delta = settingValue - this.peerInitialWindowSize;
            this.peerInitialWindowSize = settingValue;
            for (const [openStreamId, currentWindow] of this.outboundStreamWindows.entries()) {
              this.outboundStreamWindows.set(openStreamId, currentWindow + delta);
            }
          } else if (
            settingId === HTTP2_SETTING_MAX_FRAME_SIZE &&
            settingValue >= DEFAULT_MAX_OUTBOUND_FRAME_SIZE &&
            settingValue <= 16_777_215
          ) {
            this.maxOutboundFrameSize = settingValue;
          }
        }
        if (this.isOpen) {
          this.socket.write(encodeSettingsFrame([], true));
        }
        if (this.handshakeResolver) {
          const resolveHandshake = this.handshakeResolver;
          this.handshakeResolver = undefined;
          this.handshakeRejecter = undefined;
          resolveHandshake();
        }
        this.flushOutboundQueue();
        return;
      }
      case HTTP2_FRAME_PING: {
        if ((frameFlags & HTTP2_FLAG_ACK) === 0 && payload.byteLength === 8 && this.isOpen) {
          this.socket.write(encodeHttp2Frame(HTTP2_FRAME_PING, HTTP2_FLAG_ACK, 0, payload));
        }
        return;
      }
      case HTTP2_FRAME_WINDOW_UPDATE: {
        if (payload.byteLength < 4) return;
        const increment =
          new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(0, false) &
          0x7fffffff;
        if (increment <= 0) return;
        if (streamId === 0) {
          this.outboundConnectionWindow += increment;
        } else {
          const currentWindow =
            this.outboundStreamWindows.get(streamId) ?? this.peerInitialWindowSize;
          this.outboundStreamWindows.set(streamId, currentWindow + increment);
        }
        this.flushOutboundQueue();
        return;
      }
      case HTTP2_FRAME_DATA: {
        if (payload.byteLength > 0 && this.isOpen) {
          this.socket.write(
            streamId > 0
              ? concatChunks([
                  encodeWindowUpdateFrame(0, payload.byteLength),
                  encodeWindowUpdateFrame(streamId, payload.byteLength),
                ])
              : encodeWindowUpdateFrame(0, payload.byteLength),
          );
        }
        let dataBytes = payload;
        if ((frameFlags & HTTP2_FLAG_PADDED) !== 0 && payload.byteLength > 0) {
          const padLength = payload[0] ?? 0;
          const endOffset = payload.byteLength - padLength;
          if (endOffset < 1) return;
          dataBytes = payload.subarray(1, endOffset);
        }
        if (
          dataBytes.byteLength === 0 ||
          (streamId !== ROOT_CHANNEL && streamId !== REPLY_CHANNEL)
        ) {
          return;
        }
        this.processIncomingStreamData(streamId, dataBytes);
        return;
      }
      case HTTP2_FRAME_GOAWAY: {
        this.close();
        return;
      }
      case HTTP2_FRAME_RST_STREAM: {
        if (streamId === ROOT_CHANNEL || streamId === REPLY_CHANNEL) {
          this.close();
        }
        return;
      }
      default:
        return;
    }
  }

  private processIncomingStreamData(streamId: number, chunk: Uint8Array): void {
    let queue = this.streamQueues.get(streamId);
    if (!queue) {
      queue = { chunks: [], length: 0 };
      this.streamQueues.set(streamId, queue);
    }
    // [NOTE] Copy each DATA frame slice so queued multi-frame replies (e.g. PNG screenshots) avoid O(N^2) copies and do not pin TCP buffers.
    queue.chunks.push(new Uint8Array(chunk));
    queue.length += chunk.byteLength;

    while (queue.length >= XPC_WRAPPER_HEADER_SIZE) {
      const firstChunk = queue.chunks[0];
      let headerBytes: Uint8Array;
      if (firstChunk && firstChunk.byteLength >= XPC_WRAPPER_HEADER_SIZE) {
        headerBytes = firstChunk;
      } else {
        const merged = concatChunks(queue.chunks);
        queue.chunks = [merged];
        headerBytes = merged;
      }

      const view = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength);
      const magic = view.getUint32(0, true);
      if (magic !== XPC_WRAPPER_MAGIC) {
        this.streamQueues.delete(streamId);
        return;
      }
      const payloadSize = Number(view.getBigUint64(8, true));
      const totalSize = XPC_WRAPPER_HEADER_SIZE + payloadSize;
      if (queue.length < totalSize) break;

      const fullBuffer =
        queue.chunks.length === 1 && queue.chunks[0] ? queue.chunks[0] : concatChunks(queue.chunks);
      const wrapperBytes = fullBuffer.subarray(0, totalSize);
      if (totalSize === fullBuffer.byteLength) {
        queue.chunks = [];
        queue.length = 0;
      } else {
        const remaining = fullBuffer.subarray(totalSize);
        queue.chunks = [remaining];
        queue.length = remaining.byteLength;
      }

      const wrapper = decodeXpcWrapper(wrapperBytes);
      const dictionary = asXpcDictionary(wrapper?.payload);
      // [NOTE] Ignore empty message-0 server handshake dictionaries while still delivering empty RPC replies (messageId > 0).
      if (dictionary && (Object.keys(dictionary).length > 0 || (wrapper?.messageId ?? 0n) > 0n)) {
        const waiter = this.responseWaiters.shift();
        if (waiter) {
          waiter.resolve(dictionary);
        } else {
          this.queuedResponses.push(dictionary);
        }
      }
    }

    if (queue.length === 0) {
      this.streamQueues.delete(streamId);
    }
  }
}

export function buildDigitizerEvent(
  normalizedX: number,
  normalizedY: number,
  eventType: IosHidDigitizerEventType,
  edge: IosHidEdge = "none",
): XpcDictionary {
  if (!Number.isFinite(normalizedX) || !Number.isFinite(normalizedY)) {
    throw new RangeError(`Invalid HID digitizer coordinates: (${normalizedX}, ${normalizedY})`);
  }
  const clampedX = Math.min(1, Math.max(0, normalizedX));
  const clampedY = Math.min(1, Math.max(0, normalizedY));
  return {
    messageType: "IndigoDigitizerEvent",
    featureIdentifier: "com.apple.coredevice.feature.remote.hid.digitizer",
    payload: {
      pointOne: { x: clampedX, y: clampedY },
      eventType: uint64(DIGITIZER_EVENT_CODES[eventType]),
      edge: uint64(DIGITIZER_EDGE_CODES[edge]),
      target: uint64(0n),
    },
  };
}

export function buildButtonEvent(
  usagePage: number,
  usageCode: number,
  state: IosHidButtonState,
): XpcDictionary {
  return {
    messageType: "IndigoButtonEvent",
    featureIdentifier: "com.apple.coredevice.feature.remote.hid.button",
    payload: {
      state: uint64(BUTTON_STATE_CODES[state]),
      usagePage: uint64(BigInt(usagePage)),
      usageCode: uint64(BigInt(usageCode)),
    },
  };
}

class IndigoHidClient implements IosHidClient {
  constructor(
    readonly endpoint: IosHidEndpoint,
    private readonly channel: RemoteXpcChannel,
  ) {}

  get isOpen(): boolean {
    return this.channel.isOpen;
  }

  sendDigitizer(
    normalizedX: number,
    normalizedY: number,
    eventType: IosHidDigitizerEventType,
    edge: IosHidEdge = "none",
  ): void {
    this.channel.sendRequest(buildDigitizerEvent(normalizedX, normalizedY, eventType, edge));
  }

  sendButton(usagePage: number, usageCode: number, state: IosHidButtonState): void {
    this.channel.sendRequest(buildButtonEvent(usagePage, usageCode, state));
  }

  async tap(
    normalizedX: number,
    normalizedY: number,
    holdMs = 50,
    signal?: AbortSignal,
  ): Promise<void> {
    this.sendDigitizer(normalizedX, normalizedY, "start");
    await abortableSleep(holdMs, signal);
    if (this.isOpen) {
      this.sendDigitizer(normalizedX, normalizedY, "end");
    }
  }

  async drag(
    startX: number,
    startY: number,
    endX: number,
    endY: number,
    options?: IosHidDragOptions,
  ): Promise<void> {
    const steps = Math.max(1, Math.round(options?.steps ?? 12));
    const durationMs = Math.max(0, options?.durationMs ?? 250);
    const edge = options?.edge ?? "none";
    const signal = options?.signal;
    const stepDelayMs = durationMs / steps;
    let lastX = startX;
    let lastY = startY;

    for (let i = 0; i <= steps; i++) {
      if (i > 0) {
        await abortableSleep(stepDelayMs, signal);
      }
      if (!this.isOpen || (i > 0 && signal?.aborted)) break;
      const ratio = i / steps;
      lastX = startX + (endX - startX) * ratio;
      lastY = startY + (endY - startY) * ratio;
      this.sendDigitizer(lastX, lastY, i === 0 ? "start" : "move", edge);
    }
    if (this.isOpen) {
      this.sendDigitizer(lastX, lastY, "end", edge);
    }
  }

  async pressButton(
    usagePage: number,
    usageCode: number,
    holdMs = 30,
    signal?: AbortSignal,
  ): Promise<void> {
    this.sendButton(usagePage, usageCode, "down");
    await abortableSleep(holdMs, signal);
    if (this.isOpen) {
      this.sendButton(usagePage, usageCode, "up");
    }
  }

  pressHome(signal?: AbortSignal): Promise<void> {
    return this.pressButton(CONSUMER_USAGE_PAGE, USAGE_HOME, 30, signal);
  }

  async pressAppSwitcher(signal?: AbortSignal): Promise<void> {
    // [NOTE] Double-clicking Consumer Menu/Home (0x0C/0x40) opens SBSwitcherWindow:Main on Face ID iPhones without a bottom-edge drag.
    await this.pressButton(CONSUMER_USAGE_PAGE, USAGE_HOME, 30, signal);
    await abortableSleep(70, signal);
    if (!this.isOpen || signal?.aborted) return;
    await this.pressButton(CONSUMER_USAGE_PAGE, USAGE_HOME, 30, signal);
  }

  pressVolumeUp(signal?: AbortSignal): Promise<void> {
    return this.pressButton(CONSUMER_USAGE_PAGE, USAGE_VOLUME_UP, 30, signal);
  }

  pressVolumeDown(signal?: AbortSignal): Promise<void> {
    return this.pressButton(CONSUMER_USAGE_PAGE, USAGE_VOLUME_DOWN, 30, signal);
  }

  pressLock(signal?: AbortSignal): Promise<void> {
    return this.pressButton(CONSUMER_USAGE_PAGE, USAGE_POWER_LOCK, 30, signal);
  }

  async flushAndClose(drainMs = 60): Promise<void> {
    if (!this.isOpen) {
      this.close();
      return;
    }
    // [NOTE] dtuhidd dispatches RemoteXPC HID messages asynchronously; waiting briefly before FIN prevents dropping the final END/UP frame.
    if (drainMs > 0) {
      await Bun.sleep(drainMs);
    }
    this.close();
  }

  close(): void {
    this.channel.close();
  }
}

function parseIpv6Hextets(address: string): number[] | undefined {
  const withoutZone = address.split("%")[0]?.trim() ?? "";
  if (!withoutZone.includes(":")) return undefined;

  const doubleColonParts = withoutZone.split("::");
  if (doubleColonParts.length > 2) return undefined;

  const parseGroups = (segment: string): number[] | undefined => {
    if (!segment) return [];
    const groups = segment.split(":");
    const parsed: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return undefined;
      parsed.push(Number.parseInt(group, 16));
    }
    return parsed;
  };

  const left = parseGroups(doubleColonParts[0] ?? "");
  if (!left) return undefined;
  if (doubleColonParts.length === 1) {
    return left.length === 8 ? left : undefined;
  }
  const right = parseGroups(doubleColonParts[1] ?? "");
  if (!right) return undefined;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return undefined;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function formatIpv6Hextets(hextets: readonly number[]): string {
  let bestStart = -1;
  let bestLength = 0;
  let runStart = -1;
  let runLength = 0;

  for (let i = 0; i < hextets.length; i++) {
    if (hextets[i] === 0) {
      if (runStart === -1) runStart = i;
      runLength += 1;
      if (runLength > bestLength) {
        bestStart = runStart;
        bestLength = runLength;
      }
    } else {
      runStart = -1;
      runLength = 0;
    }
  }

  if (bestLength < 2) {
    return hextets.map((group) => group.toString(16)).join(":");
  }
  const left = hextets
    .slice(0, bestStart)
    .map((group) => group.toString(16))
    .join(":");
  const right = hextets
    .slice(bestStart + bestLength)
    .map((group) => group.toString(16))
    .join(":");
  return `${left}::${right}`;
}

export function deriveTunnelPeerAddress(localAddress: string): string | undefined {
  const hextets = parseIpv6Hextets(localAddress);
  if (!hextets) return undefined;
  // [NOTE] CoreDevice tunnels use IPv6 ULA addresses (fc00::/7) with host on ::2 and device on ::1.
  if (((hextets[0] ?? 0) & 0xfe00) !== 0xfc00) return undefined;
  const hostPart = hextets[7];
  if (hostPart === 2) {
    hextets[7] = 1;
  } else if (hostPart === 1) {
    hextets[7] = 2;
  } else {
    return undefined;
  }
  return formatIpv6Hextets(hextets);
}

export function parseRemotectlDumpstate(output: string): RemotectlDumpstate {
  const localUuidMatch = output.match(/^Local device\r?\n\s+UUID:\s*([0-9a-fA-F-]{36})\b/m);
  const localHostUuid = localUuidMatch?.[1];
  const devices: RemotectlDevice[] = [];

  const blocks = output.split(/^Found\s+/m).slice(1);
  for (const block of blocks) {
    const udidMatch = block.match(/^\s+UniqueDeviceID\s*=>\s*(\S+)/m);
    if (!udidMatch?.[1]) continue;
    const interfaceMatch = block.match(/^\s+InterfaceName\s*=>\s*(\S+)/m);
    devices.push({
      udid: udidMatch[1],
      ...(interfaceMatch?.[1] ? { interfaceName: interfaceMatch[1] } : {}),
      hasIndigoService: block.includes(INDIGO_SERVICE_NAME),
    });
  }

  return {
    ...(localHostUuid ? { localHostUuid } : {}),
    devices,
  };
}

export function parseDnsSdPort(output: string): number | undefined {
  const match = output.match(/can be reached at\s+\S+:(\d+)\b/);
  if (!match?.[1]) return undefined;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : undefined;
}

function normalizeUdid(udid: string): string {
  return udid.replaceAll("-", "").toLowerCase();
}

function udidMatches(first: string, second: string): boolean {
  return first === second || normalizeUdid(first) === normalizeUdid(second);
}

function isValidPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65_535;
}

function extractXpcPort(value: XpcValue | undefined): number | undefined {
  let numeric: number | undefined;
  if (typeof value === "string") {
    numeric = Number(value.trim());
  } else if (typeof value === "number") {
    numeric = value;
  } else if (isTaggedValue(value) && (value.kind === "uint64" || value.kind === "int64")) {
    numeric = Number(value.value);
  }
  return isValidPort(numeric) ? numeric : undefined;
}

function cachePathForUdid(udid: string): string | undefined {
  if (!udid || udid.includes("/") || udid.includes("\\") || udid.includes("..")) {
    return undefined;
  }
  return join(env.iosCacheRoot(), `hid-${udid}.json`);
}

async function readCachedEndpoint(udid: string): Promise<IosHidEndpoint | undefined> {
  const filePath = cachePathForUdid(udid);
  if (!filePath) return undefined;
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as Partial<IosHidEndpoint>;
    if (
      typeof parsed.host === "string" &&
      parsed.host.length > 0 &&
      isValidPort(parsed.rsdPort) &&
      isValidPort(parsed.indigoPort)
    ) {
      return {
        host: parsed.host,
        rsdPort: parsed.rsdPort,
        indigoPort: parsed.indigoPort,
        ...(isValidPort(parsed.appServicePort) ? { appServicePort: parsed.appServicePort } : {}),
        ...(isValidPort(parsed.screenCapturePort)
          ? { screenCapturePort: parsed.screenCapturePort }
          : {}),
        ...(isValidPort(parsed.deviceInfoPort) ? { deviceInfoPort: parsed.deviceInfoPort } : {}),
        ...(isValidPort(parsed.pasteboardPort) ? { pasteboardPort: parsed.pasteboardPort } : {}),
        ...(isValidPort(parsed.axAuditPort) ? { axAuditPort: parsed.axAuditPort } : {}),
      };
    }
  } catch {}
  return undefined;
}

async function writeCachedEndpoint(udid: string, endpoint: IosHidEndpoint): Promise<void> {
  const filePath = cachePathForUdid(udid);
  if (!filePath) return;
  try {
    const resolvedPath = resolve(filePath);
    await mkdir(dirname(resolvedPath), { recursive: true });
    const stagingFolder = await mkdtemp(join(dirname(resolvedPath), ".agent-phone-hid-"));
    try {
      const stagedPath = join(stagingFolder, "endpoint.json");
      await writeFile(stagedPath, JSON.stringify(endpoint), "utf8");
      await rename(stagedPath, resolvedPath);
    } finally {
      await rm(stagingFolder, { recursive: true, force: true });
    }
  } catch {}
}

async function deleteCachedEndpoint(udid: string): Promise<void> {
  const filePath = cachePathForUdid(udid);
  if (!filePath) return;
  await rm(filePath, { force: true }).catch(() => {});
}

async function queryTunneld(
  udid: string,
  signal?: AbortSignal,
): Promise<{ host: string; rsdPort: number } | undefined> {
  let tunneldUrl: string;
  try {
    tunneldUrl = env.iosTunneldUrl();
  } catch {
    return undefined;
  }
  const timeoutSignal = AbortSignal.timeout(TUNNELD_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  try {
    const response = await fetch(tunneldUrl, {
      redirect: "error",
      keepalive: false,
      signal: combinedSignal,
    });
    if (!response.ok) return undefined;
    const payload = (await response.json()) as Record<
      string,
      Array<{ "tunnel-address"?: unknown; "tunnel-port"?: unknown }>
    >;
    if (!payload || typeof payload !== "object") return undefined;
    for (const [entryUdid, tunnels] of Object.entries(payload)) {
      if (!udidMatches(entryUdid, udid) || !Array.isArray(tunnels)) continue;
      for (const tunnel of tunnels) {
        const host = tunnel?.["tunnel-address"];
        const rsdPort = tunnel?.["tunnel-port"];
        if (
          typeof host === "string" &&
          host.length > 0 &&
          typeof rsdPort === "number" &&
          Number.isInteger(rsdPort) &&
          rsdPort >= 1 &&
          rsdPort <= 65_535
        ) {
          return { host, rsdPort };
        }
      }
    }
  } catch {}
  return undefined;
}

async function readRemotectlDumpstate(
  signal?: AbortSignal,
): Promise<RemotectlDumpstate | undefined> {
  if (process.platform !== "darwin" || signal?.aborted) return undefined;
  try {
    const { stdout } = await execFileAsync("/usr/libexec/remotectl", ["dumpstate"], {
      timeout: REMOTECTL_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      signal,
    });
    return parseRemotectlDumpstate(stdout);
  } catch {
    return undefined;
  }
}

async function queryDnsSdRemotedPort(signal?: AbortSignal): Promise<number | undefined> {
  if (process.platform !== "darwin" || signal?.aborted) return undefined;
  let subprocess: ReturnType<typeof Bun.spawn> | undefined;
  try {
    // [NOTE] dns-sd full-buffers stdout on pipes; wrapping in script forces a PTY flush.
    subprocess = Bun.spawn(
      ["/usr/bin/script", "-q", "/dev/null", "dns-sd", "-L", "ncm", "_remoted._tcp", "local."],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      },
    );
  } catch {
    return undefined;
  }
  const stdout = subprocess.stdout;
  if (!stdout || typeof stdout === "number") {
    try {
      subprocess.kill("SIGTERM");
    } catch {}
    await subprocess.exited.catch(() => {});
    return undefined;
  }

  const reader = stdout.getReader();
  let accumulated = "";
  let stopPromise: Promise<void> | undefined;
  const stopProcess = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      try {
        subprocess.kill("SIGTERM");
      } catch {}
      const forceKillTimer = setTimeout(() => {
        try {
          subprocess.kill("SIGKILL");
        } catch {}
      }, 100);
      try {
        await reader.cancel().catch(() => {});
        await subprocess.exited;
      } catch {
      } finally {
        clearTimeout(forceKillTimer);
      }
    })();
    return stopPromise;
  };

  const onAbort = () => {
    void stopProcess();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    void stopProcess();
  }, DNSSD_TIMEOUT_MS);

  try {
    while (!stopPromise) {
      const { value, done: streamDone } = await reader.read();
      if (streamDone) break;
      if (!value) continue;
      accumulated += textDecoder.decode(value, { stream: true });
      const port = parseDnsSdPort(accumulated);
      if (port !== undefined) {
        return port;
      }
    }
    return parseDnsSdPort(accumulated);
  } catch {
    return parseDnsSdPort(accumulated);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    await stopProcess();
  }
}

function tunnelPeerForInterface(interfaceName: string): string | undefined {
  const entries = networkInterfaces()[interfaceName];
  if (!entries) return undefined;
  for (const entry of entries) {
    if (entry.family !== "IPv6") continue;
    const peer = deriveTunnelPeerAddress(entry.address);
    if (peer) return peer;
  }
  return undefined;
}

function collectFallbackUtunPeers(excludedInterfaces: ReadonlySet<string>): string[] {
  const peers: string[] = [];
  const seen = new Set<string>();
  const allInterfaces = networkInterfaces();
  for (const [interfaceName, entries] of Object.entries(allInterfaces)) {
    const isTunnelInterface =
      interfaceName.startsWith("utun") ||
      (process.platform === "linux" && interfaceName.startsWith("tun"));
    if (!isTunnelInterface || excludedInterfaces.has(interfaceName) || !entries) {
      continue;
    }
    for (const entry of entries) {
      if (entry.family !== "IPv6") continue;
      const peer = deriveTunnelPeerAddress(entry.address);
      if (peer && !seen.has(peer)) {
        seen.add(peer);
        peers.push(peer);
      }
    }
  }
  return peers;
}

type RsdProbeOutcome =
  | { matchedDevice: true; endpoint?: IosHidEndpoint }
  | { matchedDevice: false };

async function probeRsd(
  host: string,
  rsdPort: number,
  udid: string,
  hostUuidBytes: Uint8Array,
  signal?: AbortSignal,
  existingConnection?: ConnectedSocket,
  replyTimeoutMs = RSD_PEER_INFO_TIMEOUT_MS,
): Promise<RsdProbeOutcome> {
  const connection =
    existingConnection ??
    (await connectTcpSocket(host, rsdPort, FAST_PORT_PROBE_TIMEOUT_MS, signal).catch(
      () => undefined,
    ));
  if (!connection) return { matchedDevice: false };

  const channel = new RemoteXpcChannel(connection);
  try {
    await channel.handshake(Math.min(HANDSHAKE_TIMEOUT_MS, replyTimeoutMs), signal);
    channel.sendRequest({
      MessageType: "Handshake",
      MessagingProtocolVersion: uint64(MESSAGING_PROTOCOL_VERSION),
      UUID: uuidValue(hostUuidBytes),
      Properties: {
        RemoteXPCVersionFlags: uint64(REMOTE_XPC_VERSION_FLAGS),
        SensitivePropertiesVisible: true,
      },
      Services: {},
    });
    const peerInfo = await channel.receiveResponse(replyTimeoutMs, signal);
    const properties = asXpcDictionary(peerInfo.Properties);
    const remoteUdid =
      typeof properties?.UniqueDeviceID === "string" ? properties.UniqueDeviceID : undefined;
    if (!remoteUdid || !udidMatches(remoteUdid, udid)) {
      return { matchedDevice: false };
    }
    const services = asXpcDictionary(peerInfo.Services);
    const servicePort = (serviceName: string): number | undefined =>
      extractXpcPort(asXpcDictionary(services?.[serviceName])?.Port);
    const indigoPort = servicePort(INDIGO_SERVICE_NAME);
    if (indigoPort === undefined) return { matchedDevice: true };
    const appServicePort = servicePort(APP_SERVICE_NAME);
    const screenCapturePort = servicePort(SCREEN_CAPTURE_SERVICE_NAME);
    const deviceInfoPort = servicePort(DEVICE_INFO_SERVICE_NAME);
    const pasteboardPort = servicePort(PASTEBOARD_SERVICE_NAME);
    const axAuditPort = servicePort(AX_AUDIT_SERVICE_NAME);
    return {
      matchedDevice: true,
      endpoint: {
        host,
        rsdPort,
        indigoPort,
        ...(appServicePort !== undefined ? { appServicePort } : {}),
        ...(screenCapturePort !== undefined ? { screenCapturePort } : {}),
        ...(deviceInfoPort !== undefined ? { deviceInfoPort } : {}),
        ...(pasteboardPort !== undefined ? { pasteboardPort } : {}),
        ...(axAuditPort !== undefined ? { axAuditPort } : {}),
      },
    };
  } catch {
    return { matchedDevice: false };
  } finally {
    channel.close();
  }
}

async function discoverEndpointOnHost(
  host: string,
  udid: string,
  hostUuidBytes: Uint8Array,
  dnsSdPort: number | undefined,
  signal?: AbortSignal,
): Promise<IosHidEndpoint | undefined> {
  const fastPorts: number[] = [DEFAULT_RSD_PORT];
  if (dnsSdPort !== undefined) {
    const offsets = [2, 1, 0, 3, 4, -1, -2];
    for (const offset of offsets) {
      const candidate = dnsSdPort + offset;
      if (candidate >= 1 && candidate <= 65_535 && !fastPorts.includes(candidate)) {
        fastPorts.push(candidate);
      }
    }
  }

  const fastProbeResults = await Promise.all(
    fastPorts.map(async (port) => {
      const connection = await connectTcpSocket(
        host,
        port,
        FAST_PORT_PROBE_TIMEOUT_MS,
        signal,
      ).catch(() => undefined);
      return connection ? { port, connection } : undefined;
    }),
  );

  const openFastConnections = fastProbeResults.filter(
    (entry): entry is { port: number; connection: ConnectedSocket } => entry !== undefined,
  );
  let matchedDevice = false;
  let matchedEndpoint: IosHidEndpoint | undefined;
  for (let i = 0; i < openFastConnections.length; i++) {
    const entry = openFastConnections[i];
    if (!entry) continue;
    if (matchedDevice || signal?.aborted) {
      entry.connection.destroy();
      continue;
    }
    const outcome = await probeRsd(host, entry.port, udid, hostUuidBytes, signal, entry.connection);
    if (outcome.matchedDevice) {
      matchedDevice = true;
      matchedEndpoint = outcome.endpoint;
    }
  }
  if (matchedDevice || signal?.aborted) return matchedEndpoint;

  const probedFastSet = new Set(fastPorts);
  const scanPorts: number[] = [];
  for (let port = TUNNEL_CONTROL_PORT + 1; port <= 65_535; port++) {
    if (port === LOCKDOWN_PORT || probedFastSet.has(port)) continue;
    scanPorts.push(port);
  }
  if (!probedFastSet.has(TUNNEL_CONTROL_PORT)) scanPorts.push(TUNNEL_CONTROL_PORT);
  if (!probedFastSet.has(LOCKDOWN_PORT)) scanPorts.push(LOCKDOWN_PORT);

  let cursor = 0;
  let discovered: IosHidEndpoint | undefined;
  let stopped = false;
  const worker = async () => {
    while (!stopped && !signal?.aborted) {
      const nextIndex = cursor;
      if (nextIndex >= scanPorts.length) return;
      cursor += 1;
      const port = scanPorts[nextIndex];
      if (port === undefined) return;
      const connection = await connectTcpSocket(
        host,
        port,
        SCAN_PORT_PROBE_TIMEOUT_MS,
        signal,
      ).catch(() => undefined);
      if (!connection) continue;
      if (stopped || signal?.aborted) {
        connection.destroy();
        continue;
      }
      const outcome = await probeRsd(
        host,
        port,
        udid,
        hostUuidBytes,
        signal,
        connection,
        SCAN_RSD_REPLY_TIMEOUT_MS,
      );
      if (outcome.matchedDevice) {
        stopped = true;
        discovered = outcome.endpoint;
        return;
      }
    }
  };

  const workerCount = Math.min(SCAN_CONCURRENCY, scanPorts.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return discovered;
}

async function discoverEndpoint(udid: string, signal?: AbortSignal): Promise<IosHidEndpoint> {
  if (signal?.aborted) throw new Error("hid_aborted");

  const [tunneldMatch, dumpstate] = await Promise.all([
    queryTunneld(udid, signal),
    readRemotectlDumpstate(signal),
  ]);
  if (signal?.aborted) throw new Error("hid_aborted");

  // [NOTE] Presenting macOS remoted's own local UUID on remoted's tunnel prevents iOS 26+/27+ from tearing down active service listeners.
  const hostUuidBytes = dumpstate?.localHostUuid
    ? parseUuidBytes(dumpstate.localHostUuid)
    : parseUuidBytes(randomUUID());

  if (tunneldMatch) {
    const outcome = await probeRsd(
      tunneldMatch.host,
      tunneldMatch.rsdPort,
      udid,
      hostUuidBytes,
      signal,
    );
    if (outcome.matchedDevice && outcome.endpoint) return outcome.endpoint;
  }

  const candidateHosts: string[] = [];
  const seenHosts = new Set<string>();
  const excludedInterfaces = new Set<string>();

  if (dumpstate) {
    const matchingDevices = dumpstate.devices.filter((device) => udidMatches(device.udid, udid));

    for (const device of matchingDevices) {
      if (!device.interfaceName || !device.hasIndigoService) continue;
      const peer = tunnelPeerForInterface(device.interfaceName);
      if (peer && !seenHosts.has(peer)) {
        seenHosts.add(peer);
        candidateHosts.push(peer);
      }
    }

    for (const device of dumpstate.devices) {
      if (!udidMatches(device.udid, udid) && device.interfaceName) {
        excludedInterfaces.add(device.interfaceName);
      }
    }
  }

  for (const fallbackPeer of collectFallbackUtunPeers(excludedInterfaces)) {
    if (!seenHosts.has(fallbackPeer)) {
      seenHosts.add(fallbackPeer);
      candidateHosts.push(fallbackPeer);
    }
  }

  if (candidateHosts.length === 0) {
    throw new Error(`No CoreDevice tunnel found for ${udid}.`);
  }

  const dnsSdPort = await queryDnsSdRemotedPort(signal);
  for (const host of candidateHosts) {
    if (signal?.aborted) throw new Error("hid_aborted");
    const discovered = await discoverEndpointOnHost(host, udid, hostUuidBytes, dnsSdPort, signal);
    if (discovered) return discovered;
  }

  throw new Error(`Indigo HID service not found for ${udid}.`);
}

export async function resolveEndpoint(
  udid: string,
  options?: { forceRefresh?: boolean; signal?: AbortSignal },
): Promise<IosHidEndpoint> {
  const signal = options?.signal;
  if (signal?.aborted) throw new Error("hid_aborted");

  if (!options?.forceRefresh) {
    const cached = await readCachedEndpoint(udid);
    if (cached) return cached;
  }

  const endpoint = await discoverEndpoint(udid, signal);
  await writeCachedEndpoint(udid, endpoint);
  if (signal?.aborted) throw new Error("hid_aborted");
  return endpoint;
}

export async function connectEndpoint(
  endpoint: IosHidEndpoint,
  timeoutMs = HANDSHAKE_TIMEOUT_MS,
  signal?: AbortSignal,
  handshakeTimeoutMs = timeoutMs,
): Promise<IosHidClient> {
  const channel = await openRawServiceChannel(
    endpoint.host,
    endpoint.indigoPort,
    timeoutMs,
    handshakeTimeoutMs,
    signal,
  );
  return new IndigoHidClient(endpoint, channel);
}

export async function connect(udid: string, signal?: AbortSignal): Promise<IosHidClient> {
  if (signal?.aborted) throw new Error("hid_aborted");

  const cached = await readCachedEndpoint(udid);
  if (cached) {
    try {
      // [NOTE] Once TCP connects within 400ms, dtuhidd can take up to ~450ms to reply HTTP/2 SETTINGS on back-to-back calls.
      return await connectEndpoint(
        cached,
        CACHED_CONNECT_TIMEOUT_MS,
        signal,
        CACHED_HANDSHAKE_TIMEOUT_MS,
      );
    } catch {
      if (signal?.aborted) throw new Error("hid_aborted");
      await deleteCachedEndpoint(udid);
    }
  }

  const endpoint = await discoverEndpoint(udid, signal);
  const client = await connectEndpoint(endpoint, HANDSHAKE_TIMEOUT_MS, signal);
  await writeCachedEndpoint(udid, endpoint);
  if (signal?.aborted) {
    client.close();
    throw new Error("hid_aborted");
  }
  return client;
}

class CoreDeviceServiceError extends Error {}

function extractXpcNumber(value: XpcValue | undefined): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (isTaggedValue(value) && (value.kind === "int64" || value.kind === "uint64")) {
    const numeric = Number(value.value);
    return Number.isFinite(numeric) ? numeric : undefined;
  }
  return undefined;
}

function formatCoreDeviceError(
  errorValue: XpcValue | undefined,
  featureIdentifier: string,
): string {
  if (typeof errorValue === "string" && errorValue.trim().length > 0) {
    return errorValue.trim();
  }
  const errorDict = asXpcDictionary(errorValue);
  if (errorDict) {
    const userInfo = asXpcDictionary(errorDict.userInfo);
    const candidates = [
      userInfo?.NSLocalizedDescription,
      userInfo?.NSDebugDescription,
      userInfo?.NSLocalizedFailureReason,
      userInfo?.["com.apple.dt.CoreDevice.Error.Description"],
      errorDict.localizedDescription,
      errorDict.message,
      errorDict.description,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
    const domain = typeof errorDict.domain === "string" ? errorDict.domain : undefined;
    const code = extractXpcNumber(errorDict.code);
    if (domain && code !== undefined) {
      return `${domain} (${code})`;
    }
    if (domain) return domain;
  }
  return `CoreDevice ${featureIdentifier} failed.`;
}

async function openRawServiceChannel(
  host: string,
  port: number,
  connectTimeoutMs: number,
  handshakeTimeoutMs: number,
  signal?: AbortSignal,
): Promise<RemoteXpcChannel> {
  const socket = await connectTcpSocket(host, port, connectTimeoutMs, signal);
  const channel = new RemoteXpcChannel(socket);
  try {
    await channel.handshake(handshakeTimeoutMs, signal);
    return channel;
  } catch (error) {
    channel.close();
    throw error;
  }
}

async function connectServiceChannel(
  udid: string,
  selectPort: (endpoint: IosHidEndpoint) => number | undefined,
  serviceName: string,
  signal?: AbortSignal,
  forceRefresh = false,
): Promise<{ channel: RemoteXpcChannel; fromCache: boolean }> {
  if (signal?.aborted) throw new Error("hid_aborted");

  if (!forceRefresh) {
    const cached = await readCachedEndpoint(udid);
    const cachedPort = cached ? selectPort(cached) : undefined;
    if (cached && cachedPort !== undefined) {
      try {
        const channel = await openRawServiceChannel(
          cached.host,
          cachedPort,
          CACHED_CONNECT_TIMEOUT_MS,
          CACHED_HANDSHAKE_TIMEOUT_MS,
          signal,
        );
        return { channel, fromCache: true };
      } catch {
        if (signal?.aborted) throw new Error("hid_aborted");
        await deleteCachedEndpoint(udid);
      }
    }
  }

  const endpoint = await discoverEndpoint(udid, signal);
  await writeCachedEndpoint(udid, endpoint);
  const port = selectPort(endpoint);
  if (port === undefined) {
    throw new Error(`CoreDevice service ${serviceName} not available for ${udid}.`);
  }
  const channel = await openRawServiceChannel(
    endpoint.host,
    port,
    HANDSHAKE_TIMEOUT_MS,
    HANDSHAKE_TIMEOUT_MS,
    signal,
  );
  if (signal?.aborted) {
    channel.close();
    throw new Error("hid_aborted");
  }
  return { channel, fromCache: false };
}

async function withServiceChannel<T>(
  udid: string,
  selectPort: (endpoint: IosHidEndpoint) => number | undefined,
  serviceName: string,
  signal: AbortSignal | undefined,
  operation: (channel: RemoteXpcChannel) => Promise<T>,
): Promise<T> {
  const first = await connectServiceChannel(udid, selectPort, serviceName, signal, false);
  try {
    return await operation(first.channel);
  } catch (error) {
    if (!first.fromCache || error instanceof CoreDeviceServiceError || signal?.aborted) {
      throw error;
    }
    await deleteCachedEndpoint(udid);
  } finally {
    first.channel.close();
  }

  const retry = await connectServiceChannel(udid, selectPort, serviceName, signal, true);
  try {
    return await operation(retry.channel);
  } finally {
    retry.channel.close();
  }
}

async function invokeCoreDevice(
  channel: RemoteXpcChannel,
  featureIdentifier: string,
  input: XpcDictionary,
  actionIdentifier?: string,
  timeoutMs = COREDEVICE_RPC_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<XpcDictionary> {
  channel.sendRequest(
    {
      "CoreDevice.CoreDeviceDDIProtocolVersion": int64(COREDEVICE_PROTOCOL_VERSION),
      "CoreDevice.coreDeviceVersion": {
        components: [uint64(COREDEVICE_VERSION_MAJOR), uint64(COREDEVICE_VERSION_MINOR)],
        originalComponentsCount: int64(2n),
        stringValue: COREDEVICE_VERSION_STRING,
      },
      "CoreDevice.deviceIdentifier": randomUUID(),
      "CoreDevice.featureIdentifier": featureIdentifier,
      "CoreDevice.action": {},
      ...(actionIdentifier ? { "CoreDevice.actionIdentifier": actionIdentifier } : {}),
      "CoreDevice.input": input,
      "CoreDevice.invocationIdentifier": randomUUID(),
    },
    true,
  );
  const response = await channel.receiveResponse(timeoutMs, signal);
  const output = asXpcDictionary(response["CoreDevice.output"]);
  if (output) return output;
  throw new CoreDeviceServiceError(
    formatCoreDeviceError(response["CoreDevice.error"], featureIdentifier),
  );
}

export async function launchApp(
  udid: string,
  bundleId: string,
  options?: { fresh?: boolean; url?: string; signal?: AbortSignal },
): Promise<void> {
  await withServiceChannel(
    udid,
    (endpoint) => endpoint.appServicePort,
    APP_SERVICE_NAME,
    options?.signal,
    async (channel) => {
      await invokeCoreDevice(
        channel,
        LAUNCH_APP_FEATURE,
        {
          applicationSpecifier: { bundleIdentifier: { _0: bundleId } },
          options: {
            arguments: [],
            environmentVariables: {},
            standardIOUsesPseudoterminals: true,
            startStopped: false,
            terminateExisting: Boolean(options?.fresh),
            ...(options?.url ? { payloadURL: { relative: options.url } } : {}),
            user: { shortName: "mobile" },
            platformSpecificOptions: EMPTY_XML_PLIST_BYTES,
          },
          standardIOIdentifiers: {},
        },
        undefined,
        COREDEVICE_RPC_TIMEOUT_MS,
        options?.signal,
      );
    },
  );
}

function extractSizePair(value: XpcValue | undefined): [number, number] | undefined {
  if (Array.isArray(value) && value.length >= 2) {
    const width = extractXpcNumber(value[0]);
    const height = extractXpcNumber(value[1]);
    if (width !== undefined && height !== undefined && width > 0 && height > 0) {
      return [width, height];
    }
    return undefined;
  }
  const sizeDict = asXpcDictionary(value);
  if (sizeDict) {
    const width = extractXpcNumber(sizeDict.width);
    const height = extractXpcNumber(sizeDict.height);
    if (width !== undefined && height !== undefined && width > 0 && height > 0) {
      return [width, height];
    }
  }
  return undefined;
}

function isRotatedOrientation(orientation: XpcValue | undefined): boolean {
  if (typeof orientation === "string") {
    return orientation === "rot90" || orientation === "rot270";
  }
  const orientationDict = asXpcDictionary(orientation);
  return (
    orientationDict !== undefined && ("rot90" in orientationDict || "rot270" in orientationDict)
  );
}

function parseBacklightScreenOn(backlightState: XpcValue | undefined): boolean | null {
  if (backlightState === "activeOn") return true;
  if (backlightState === "off") return false;
  const stateDict = asXpcDictionary(backlightState);
  if (stateDict) {
    if ("activeOn" in stateDict) return true;
    if ("off" in stateDict) return false;
  }
  return null;
}

export function parseDisplayInfo(output: XpcDictionary): IosDisplayInfo {
  let display: XpcDictionary | undefined;
  if (Array.isArray(output.displays)) {
    const displays = output.displays
      .map((entry) => asXpcDictionary(entry))
      .filter((entry): entry is XpcDictionary => entry !== undefined);
    display =
      displays.find((entry) => entry.external !== true && entry.primary === true) ??
      displays.find((entry) => entry.external !== true) ??
      displays[0];
  } else {
    display = asXpcDictionary(output.display) ?? output;
  }
  if (!display) {
    throw new CoreDeviceServiceError("CoreDevice DeviceInfo returned no displays.");
  }

  const currentMode = asXpcDictionary(display.currentMode);
  const rawSize = extractSizePair(display.nativeSize) ?? extractSizePair(currentMode?.size);
  if (!rawSize) {
    throw new CoreDeviceServiceError("CoreDevice DeviceInfo returned no display size.");
  }

  const rotated = isRotatedOrientation(display.currentOrientation);
  const nativeWidth = Math.round(rotated ? rawSize[1] : rawSize[0]);
  const nativeHeight = Math.round(rotated ? rawSize[0] : rawSize[1]);
  const rawScale =
    extractXpcNumber(display.pointScale) ?? extractXpcNumber(currentMode?.preferredUIScale);
  const pointScale = rawScale !== undefined && rawScale > 0 ? rawScale : 2;
  const displayInfoDict = asXpcDictionary(output.displayInfo);
  return {
    nativeWidth,
    nativeHeight,
    width: Math.max(1, Math.round(nativeWidth / pointScale)),
    height: Math.max(1, Math.round(nativeHeight / pointScale)),
    pointScale,
    screenOn:
      parseBacklightScreenOn(display.backlightState) ??
      parseBacklightScreenOn(output.backlightState) ??
      parseBacklightScreenOn(displayInfoDict?.backlightState),
  };
}

export function parseLockState(output: XpcDictionary | Record<string, unknown>): IosLockState {
  const source =
    typeof output.result === "object" &&
    output.result !== null &&
    !Array.isArray(output.result) &&
    !(output.result instanceof Uint8Array)
      ? (output.result as Record<string, unknown>)
      : output;
  const passcodeRequired = Boolean(source.isPasscodeRequired ?? source.passcodeRequired ?? false);
  const locked = Boolean(
    source.isLocked ?? source.locked ?? source.deviceIsLocked ?? passcodeRequired,
  );
  const rawUnlockedSinceBoot = source.hasBeenUnlockedSinceBoot ?? source.unlockedSinceBoot;
  const unlockedSinceBoot = typeof rawUnlockedSinceBoot === "boolean" ? rawUnlockedSinceBoot : null;
  return { locked, passcodeRequired, unlockedSinceBoot };
}

export type DevicectlLockStateRunner = (
  udid: string,
  signal?: AbortSignal,
) => Promise<Record<string, unknown> | null>;

async function runDevicectlLockState(
  udid: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  if (process.platform !== "darwin") return null;
  if (signal?.aborted) throw new Error("hid_aborted");
  const directory = await appleDevices.developerDirectory().catch(() => undefined);
  if (!directory) return null;
  if (signal?.aborted) throw new Error("hid_aborted");

  try {
    const { stdout } = await execFileAsync(
      "xcrun",
      [
        "devicectl",
        "device",
        "info",
        "lockState",
        "--device",
        udid,
        "--quiet",
        "--json-output",
        "-",
      ],
      {
        env: env.withDeveloperDir(directory),
        timeout: COREDEVICE_RPC_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        signal,
      },
    );
    const parsed: unknown = JSON.parse(stdout);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch (error) {
    if (signal?.aborted) throw new Error("hid_aborted");
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return null;
    throw error;
  }
}

export async function getLockState(
  udid: string,
  signal?: AbortSignal,
  options?: { devicectlRunner?: DevicectlLockStateRunner },
): Promise<IosLockState> {
  if (signal?.aborted) throw new Error("hid_aborted");
  if (options?.devicectlRunner) {
    const devicectlReport = await options.devicectlRunner(udid, signal);
    if (devicectlReport !== null) {
      return parseLockState(devicectlReport);
    }
  }
  try {
    return await withServiceChannel(
      udid,
      (endpoint) => endpoint.deviceInfoPort,
      DEVICE_INFO_SERVICE_NAME,
      signal,
      async (channel) => {
        const output = await invokeCoreDevice(
          channel,
          GET_LOCK_STATE_FEATURE,
          {},
          GET_LOCK_STATE_ACTION,
          COREDEVICE_RPC_TIMEOUT_MS,
          signal,
        );
        return parseLockState(output);
      },
    );
  } catch (error) {
    if (signal?.aborted) throw new Error("hid_aborted");
    // iOS 18.7 DeviceInfoService rejects RemoteXPC getlockstate with ActionError;
    // fall back to macOS devicectl when available.
    if (error instanceof CoreDeviceServiceError && !options?.devicectlRunner) {
      const devicectlReport = await runDevicectlLockState(udid, signal);
      if (devicectlReport !== null) {
        return parseLockState(devicectlReport);
      }
    }
    throw error;
  }
}

export async function getDisplayInfo(udid: string, signal?: AbortSignal): Promise<IosDisplayInfo> {
  return withServiceChannel(
    udid,
    (endpoint) => endpoint.deviceInfoPort,
    DEVICE_INFO_SERVICE_NAME,
    signal,
    async (channel) => {
      const output = await invokeCoreDevice(
        channel,
        GET_DISPLAY_INFO_FEATURE,
        {},
        undefined,
        COREDEVICE_RPC_TIMEOUT_MS,
        signal,
      );
      return parseDisplayInfo(output);
    },
  );
}

async function capturePngOnChannel(
  channel: RemoteXpcChannel,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const output = await invokeCoreDevice(
    channel,
    CAPTURE_SCREENSHOT_FEATURE,
    { requestedFormat: "png" },
    CAPTURE_SCREENSHOT_ACTION,
    COREDEVICE_RPC_TIMEOUT_MS,
    signal,
  );
  if (!(output.image instanceof Uint8Array) || output.image.byteLength === 0) {
    throw new CoreDeviceServiceError("CoreDevice ScreenCaptureService returned no image bytes.");
  }
  return output.image;
}

export async function captureScreenshot(udid: string, signal?: AbortSignal): Promise<Uint8Array> {
  return withServiceChannel(
    udid,
    (endpoint) => endpoint.screenCapturePort,
    SCREEN_CAPTURE_SERVICE_NAME,
    signal,
    (channel) => capturePngOnChannel(channel, signal),
  );
}

class CoreDeviceScreenCaptureClient implements IosScreenCaptureClient {
  constructor(private readonly channel: RemoteXpcChannel) {}

  get isOpen(): boolean {
    return this.channel.isOpen;
  }

  capture(signal?: AbortSignal): Promise<Uint8Array> {
    return capturePngOnChannel(this.channel, signal);
  }

  close(): void {
    this.channel.close();
  }
}

export async function openScreenCapture(
  udid: string,
  signal?: AbortSignal,
): Promise<IosScreenCaptureClient> {
  const { channel } = await connectServiceChannel(
    udid,
    (endpoint) => endpoint.screenCapturePort,
    SCREEN_CAPTURE_SERVICE_NAME,
    signal,
    false,
  );
  return new CoreDeviceScreenCaptureClient(channel);
}

export async function setPasteboardText(
  udid: string,
  text: string,
  signal?: AbortSignal,
): Promise<void> {
  const utf8Bytes = textEncoder.encode(text);
  await withServiceChannel(
    udid,
    (endpoint) => endpoint.pasteboardPort,
    PASTEBOARD_SERVICE_NAME,
    signal,
    async (channel) => {
      // [NOTE] PasteboardService uses direct command dictionaries rather than the CoreDevice.featureIdentifier envelope.
      channel.sendRequest(
        {
          command: "SET",
          pasteboardName: "general",
          items: [
            {
              types: ["public.utf8-plain-text", "public.plain-text", "public.text"],
              data: {
                "public.utf8-plain-text": { data: utf8Bytes },
                "public.plain-text": { data: utf8Bytes },
                "public.text": { data: utf8Bytes },
              },
            },
          ],
          sourceMetadata: null,
        },
        true,
      );
      const response = await channel.receiveResponse(COREDEVICE_RPC_TIMEOUT_MS, signal);
      if (response.error !== undefined && response.error !== null) {
        throw new CoreDeviceServiceError(
          formatCoreDeviceError(response.error, PASTEBOARD_SERVICE_NAME),
        );
      }
    },
  );
}
