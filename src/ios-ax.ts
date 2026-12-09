import { createConnection, type Socket } from "node:net";
import type { IosAxElement, IosAxSnapshot } from "./types";

const BPLIST_HEADER = new Uint8Array([0x62, 0x70, 0x6c, 0x69, 0x73, 0x74, 0x30, 0x30]);
const BPLIST_TRAILER_SIZE = 32;
const APPLE_EPOCH_OFFSET_SECONDS = 978_307_200;
const MAX_BPLIST_OBJECTS = 1_000_000;
const MAX_BPLIST_DEPTH = 256;

export const DTX_MAGIC = 0x1f3d5b79;
export const DTX_FRAGMENT_HEADER_SIZE = 32;
export const DTX_PAYLOAD_HEADER_SIZE = 16;
export const DTX_PRIMITIVE_DICT_MAGIC = 0x1f0;

export const DTX_MSG_OK = 0;
export const DTX_MSG_DATA = 1;
export const DTX_MSG_DISPATCH = 2;
export const DTX_MSG_OBJECT = 3;
export const DTX_MSG_ERROR = 4;
export const DTX_MSG_PRIMITIVE = 6;

export const DTX_PRIM_STRING = 1;
export const DTX_PRIM_BUFFER = 2;
export const DTX_PRIM_INT32 = 3;
export const DTX_PRIM_INT64_ALT = 4;
export const DTX_PRIM_INT64 = 6;
export const DTX_PRIM_DOUBLE = 9;
export const DTX_PRIM_NULL = 10;

const MAX_DTX_FRAGMENTS = 4_096;
const MAX_DTX_MESSAGE_BYTES = 32 * 1024 * 1024;
const MAX_DTX_INFLIGHT_MESSAGES = 128;
const DEFAULT_MAX_FRAGMENT_PAYLOAD_BYTES = 65_536;

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_SNAPSHOT_MAX_ELEMENTS = 80;
const DEFAULT_SNAPSHOT_STEP_TIMEOUT_MS = 1_500;
const DEFAULT_SNAPSHOT_TOTAL_TIMEOUT_MS = 15_000;
const DEFAULT_RPC_TIMEOUT_MS = 3_000;

const DIRECTION_NEXT = 4;
const AX_ACTION_ACTIVATE = "AXAction-2010";
const HOST_API_VERSION = 157;
const MAX_RSD_PLIST_BYTES = 4 * 1024 * 1024;
const RSD_CHECKIN_XML =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
  '<plist version="1.0"><dict><key>Label</key><string>agent-phone</string><key>ProtocolVersion</key><string>2</string><key>Request</key><string>RSDCheckin</string></dict></plist>';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

export interface PlistUid {
  readonly $uid: number;
}

export type PlistDictionary = {
  [key: string]: PlistValue;
};

export type PlistValue =
  | null
  | boolean
  | number
  | bigint
  | Date
  | Uint8Array
  | string
  | PlistUid
  | PlistValue[]
  | PlistDictionary;

export type DtxPrimitiveValue =
  | { type: "string"; value: string }
  | { type: "buffer"; value: Uint8Array; decoded?: unknown }
  | { type: "i32"; value: number }
  | { type: "i64"; value: bigint }
  | { type: "f64"; value: number }
  | { type: "null" };

export type DtxPrimitivePair = {
  key: string | null;
  value: DtxPrimitiveValue;
};

export type DtxFragmentHeader = {
  magic: number;
  headerSize: number;
  index: number;
  count: number;
  dataSize: number;
  identifier: number;
  conversationIndex: number;
  channelCode: number;
  flags: number;
};

export type DtxPayloadHeader = {
  msgType: number;
  flagsA: number;
  flagsB: number;
  reserved: number;
  auxSize: number;
  totalSize: number;
  flags: number;
};

export type DtxOutboundMessage = {
  identifier: number;
  conversationIndex?: number;
  channelCode: number;
  expectsReply?: boolean;
  flags?: number;
  msgType: number;
  aux?: readonly DtxPrimitivePair[];
  object?: unknown;
  rawObject?: Uint8Array;
};

export type DtxDecodedMessage = {
  identifier: number;
  conversationIndex: number;
  channelCode: number;
  expectsReply: boolean;
  flags: number;
  msgType: number;
  payloadHeader?: DtxPayloadHeader;
  aux: DtxPrimitivePair[];
  auxValues: unknown[];
  object: unknown;
  rawObject?: Uint8Array;
  selector?: string;
};

export type AxRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type AxElementAttribute = {
  objectType: "AXAuditElementAttribute_v1";
  attributeName: string;
  humanReadableName?: string;
  value?: unknown;
  performsAction: boolean;
  settable: boolean;
  valueType?: number;
  raw: Record<string, unknown>;
};

export type AxInspectorSection = {
  objectType: "AXAuditInspectorSection_v1";
  identifier: string;
  title: string;
  attributes: AxElementAttribute[];
  raw: Record<string, unknown>;
};

export type AxAuditElement = {
  objectType: "AXAuditElement_v1";
  platformElement?: Uint8Array;
  accessibilityIdentifier?: string;
  raw: Record<string, unknown>;
};

export type AxAuditNode = {
  objectType: "AXAuditNode_v1";
  element?: AxAuditElement;
  humanReadableDescription?: string;
  humanReadableRoleDescription?: string;
  children: AxAuditNode[];
  raw: Record<string, unknown>;
};

export type AxInspectorFocus = {
  objectType: "AXAuditInspectorFocus_v1";
  captionText?: string;
  spokenDescription?: string;
  element?: AxAuditElement;
  sections: AxInspectorSection[];
  raw: Record<string, unknown>;
};

export type ConnectAxAuditOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  rsdCheckin?: boolean;
};

export type AxSnapshotOptions = {
  maxElements?: number;
  stepTimeoutMs?: number;
  totalTimeoutMs?: number;
  fetchMissingAttributes?: boolean;
  signal?: AbortSignal;
};

export type AxAuditSession = {
  readonly isOpen: boolean;
  snapshot(options?: AxSnapshotOptions): Promise<IosAxSnapshot>;
  frontmostApp(timeoutMs?: number): Promise<string | null>;
  setElementValue(platformElement: Uint8Array, value: string): Promise<void>;
  performActivate(platformElement: Uint8Array): Promise<void>;
  close(): void;
};

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function byteAt(bytes: Uint8Array, offset: number): number {
  const value = bytes[offset];
  if (value === undefined) {
    throw new RangeError(`Unexpected end of buffer at offset ${offset}`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array) &&
    !(value instanceof Date)
  );
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += byteAt(bytes, i).toString(16).padStart(2, "0");
  }
  return out;
}

function hasBplistHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < BPLIST_HEADER.byteLength) return false;
  for (let i = 0; i < BPLIST_HEADER.byteLength; i++) {
    if (bytes[i] !== BPLIST_HEADER[i]) return false;
  }
  return true;
}

export function plistUid(value: number): PlistUid {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`Invalid plist UID: ${value}`);
  }
  return { $uid: value };
}

export function isPlistUid(value: unknown): value is PlistUid {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === "$uid" && typeof value.$uid === "number";
}

function readBigEndianUint(bytes: Uint8Array, offset: number, size: number): number {
  if (offset < 0 || offset + size > bytes.byteLength) {
    throw new RangeError(`Out-of-bounds integer read at ${offset} (size ${size})`);
  }
  let value = 0;
  for (let i = 0; i < size; i++) {
    value = value * 256 + byteAt(bytes, offset + i);
  }
  return value;
}

function readBigEndianBigUint(bytes: Uint8Array, offset: number, size: number): bigint {
  if (offset < 0 || offset + size > bytes.byteLength) {
    throw new RangeError(`Out-of-bounds integer read at ${offset} (size ${size})`);
  }
  let value = 0n;
  for (let i = 0; i < size; i++) {
    value = (value << 8n) | BigInt(byteAt(bytes, offset + i));
  }
  return value;
}

function writeBigEndianUint(target: Uint8Array, offset: number, size: number, value: number): void {
  let remaining = BigInt(value);
  for (let i = size - 1; i >= 0; i--) {
    target[offset + i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
}

function writeBigEndianBigInt(
  target: Uint8Array,
  offset: number,
  size: number,
  value: bigint,
): void {
  let remaining = BigInt.asUintN(size * 8, value);
  for (let i = size - 1; i >= 0; i--) {
    target[offset + i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
}

function minUnsignedByteSize(maxValue: number): 1 | 2 | 4 | 8 {
  if (maxValue <= 0xff) return 1;
  if (maxValue <= 0xffff) return 2;
  if (maxValue <= 0xffff_ffff) return 4;
  return 8;
}

function isAsciiString(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

function encodeBplistLengthPrefix(highNibble: number, length: number): Uint8Array {
  if (length < 0x0f) {
    return new Uint8Array([(highNibble << 4) | length]);
  }
  const lenSize = minUnsignedByteSize(length);
  const exponent = lenSize === 1 ? 0 : lenSize === 2 ? 1 : lenSize === 4 ? 2 : 3;
  const out = new Uint8Array(2 + lenSize);
  out[0] = (highNibble << 4) | 0x0f;
  out[1] = 0x10 | exponent;
  writeBigEndianUint(out, 2, lenSize, length);
  return out;
}

function encodeBplistInteger(value: number | bigint): Uint8Array {
  const big = typeof value === "bigint" ? value : BigInt(value);
  if (big < 0n) {
    const out = new Uint8Array(9);
    out[0] = 0x13;
    writeBigEndianBigInt(out, 1, 8, big);
    return out;
  }
  if (big <= 0xffn) {
    return new Uint8Array([0x10, Number(big)]);
  }
  if (big <= 0xffffn) {
    const out = new Uint8Array(3);
    out[0] = 0x11;
    writeBigEndianBigInt(out, 1, 2, big);
    return out;
  }
  if (big <= 0xffff_ffffn) {
    const out = new Uint8Array(5);
    out[0] = 0x12;
    writeBigEndianBigInt(out, 1, 4, big);
    return out;
  }
  if (big <= 0x7fff_ffff_ffff_ffffn) {
    const out = new Uint8Array(9);
    out[0] = 0x13;
    writeBigEndianBigInt(out, 1, 8, big);
    return out;
  }
  const out = new Uint8Array(17);
  out[0] = 0x14;
  writeBigEndianBigInt(out, 1, 16, big);
  return out;
}

function encodeBplistReal(value: number): Uint8Array {
  const out = new Uint8Array(9);
  out[0] = 0x23;
  viewOf(out).setFloat64(1, value, false);
  return out;
}

function encodeBplistDate(value: Date): Uint8Array {
  const out = new Uint8Array(9);
  out[0] = 0x33;
  const seconds = value.getTime() / 1_000 - APPLE_EPOCH_OFFSET_SECONDS;
  viewOf(out).setFloat64(1, seconds, false);
  return out;
}

function encodeBplistUid(uid: number): Uint8Array {
  if (!Number.isInteger(uid) || uid < 0) {
    throw new RangeError(`Invalid bplist UID value: ${uid}`);
  }
  const size = minUnsignedByteSize(uid);
  const out = new Uint8Array(1 + size);
  out[0] = 0x80 | (size - 1);
  writeBigEndianUint(out, 1, size, uid);
  return out;
}

function encodeBplistString(value: string): Uint8Array {
  if (isAsciiString(value)) {
    const prefix = encodeBplistLengthPrefix(0x05, value.length);
    const out = new Uint8Array(prefix.byteLength + value.length);
    out.set(prefix, 0);
    for (let i = 0; i < value.length; i++) {
      out[prefix.byteLength + i] = value.charCodeAt(i);
    }
    return out;
  }
  const prefix = encodeBplistLengthPrefix(0x06, value.length);
  const out = new Uint8Array(prefix.byteLength + value.length * 2);
  out.set(prefix, 0);
  const view = viewOf(out);
  for (let i = 0; i < value.length; i++) {
    view.setUint16(prefix.byteLength + i * 2, value.charCodeAt(i), false);
  }
  return out;
}

function encodeBplistData(bytes: Uint8Array): Uint8Array {
  const prefix = encodeBplistLengthPrefix(0x04, bytes.byteLength);
  const out = new Uint8Array(prefix.byteLength + bytes.byteLength);
  out.set(prefix, 0);
  out.set(bytes, prefix.byteLength);
  return out;
}

function bplistPrimitiveKey(value: PlistValue): string | undefined {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "bool:1" : "bool:0";
  if (typeof value === "string") return `str:${value}`;
  if (typeof value === "bigint") return `bigint:${value.toString()}`;
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "real:NaN";
    if (Object.is(value, -0)) return "real:-0";
    if (Number.isInteger(value) && Number.isSafeInteger(value)) {
      return `int:${value}`;
    }
    return `real:${value}`;
  }
  if (isPlistUid(value)) return `uid:${value.$uid}`;
  return undefined;
}

type FlatPlistEntry =
  | { kind: "primitive"; value: PlistValue }
  | { kind: "array"; items: number[] }
  | { kind: "dict"; keys: number[]; values: number[] };

export function encodeBplist(root: PlistValue): Uint8Array {
  const entries: FlatPlistEntry[] = [];
  const primitiveIds = new Map<string, number>();
  const activeContainers = new Set<object>();

  const register = (value: PlistValue): number => {
    const primKey = bplistPrimitiveKey(value);
    if (primKey !== undefined) {
      const existing = primitiveIds.get(primKey);
      if (existing !== undefined) return existing;
      const id = entries.length;
      entries.push({ kind: "primitive", value });
      primitiveIds.set(primKey, id);
      return id;
    }

    if (value instanceof Uint8Array || value instanceof Date) {
      const id = entries.length;
      entries.push({ kind: "primitive", value });
      return id;
    }

    if (Array.isArray(value)) {
      if (activeContainers.has(value)) {
        throw new Error("Cannot encode cyclic array in bplist00.");
      }
      activeContainers.add(value);
      const id = entries.length;
      const entry: FlatPlistEntry = { kind: "array", items: [] };
      entries.push(entry);
      for (const item of value) {
        entry.items.push(register(item));
      }
      activeContainers.delete(value);
      return id;
    }

    if (isRecord(value)) {
      if (activeContainers.has(value)) {
        throw new Error("Cannot encode cyclic dictionary in bplist00.");
      }
      activeContainers.add(value);
      const id = entries.length;
      const entry: FlatPlistEntry = { kind: "dict", keys: [], values: [] };
      entries.push(entry);
      for (const [k, v] of Object.entries(value)) {
        if (v === undefined) continue;
        entry.keys.push(register(k));
        entry.values.push(register(v as PlistValue));
      }
      activeContainers.delete(value);
      return id;
    }

    throw new TypeError(`Unsupported bplist value type: ${typeof value}`);
  };

  const topObject = register(root);
  const numObjects = entries.length;
  const objectRefSize = minUnsignedByteSize(Math.max(0, numObjects - 1));

  const encodedObjects: Uint8Array[] = [];
  const offsets: number[] = [];
  let currentOffset = BPLIST_HEADER.byteLength;

  for (const entry of entries) {
    offsets.push(currentOffset);
    let encoded: Uint8Array;
    if (entry.kind === "primitive") {
      const value = entry.value;
      if (value === null) {
        encoded = new Uint8Array([0x00]);
      } else if (typeof value === "boolean") {
        encoded = new Uint8Array([value ? 0x09 : 0x08]);
      } else if (typeof value === "bigint") {
        encoded = encodeBplistInteger(value);
      } else if (typeof value === "number") {
        if (!Object.is(value, -0) && Number.isInteger(value) && Number.isSafeInteger(value)) {
          encoded = encodeBplistInteger(value);
        } else {
          encoded = encodeBplistReal(value);
        }
      } else if (value instanceof Date) {
        encoded = encodeBplistDate(value);
      } else if (value instanceof Uint8Array) {
        encoded = encodeBplistData(value);
      } else if (typeof value === "string") {
        encoded = encodeBplistString(value);
      } else if (isPlistUid(value)) {
        encoded = encodeBplistUid(value.$uid);
      } else {
        throw new TypeError("Unexpected primitive bplist entry.");
      }
    } else if (entry.kind === "array") {
      const prefix = encodeBplistLengthPrefix(0x0a, entry.items.length);
      encoded = new Uint8Array(prefix.byteLength + entry.items.length * objectRefSize);
      encoded.set(prefix, 0);
      for (let i = 0; i < entry.items.length; i++) {
        writeBigEndianUint(
          encoded,
          prefix.byteLength + i * objectRefSize,
          objectRefSize,
          entry.items[i] ?? 0,
        );
      }
    } else {
      const count = entry.keys.length;
      const prefix = encodeBplistLengthPrefix(0x0d, count);
      encoded = new Uint8Array(prefix.byteLength + count * 2 * objectRefSize);
      encoded.set(prefix, 0);
      for (let i = 0; i < count; i++) {
        writeBigEndianUint(
          encoded,
          prefix.byteLength + i * objectRefSize,
          objectRefSize,
          entry.keys[i] ?? 0,
        );
      }
      const valuesBase = prefix.byteLength + count * objectRefSize;
      for (let i = 0; i < count; i++) {
        writeBigEndianUint(
          encoded,
          valuesBase + i * objectRefSize,
          objectRefSize,
          entry.values[i] ?? 0,
        );
      }
    }
    encodedObjects.push(encoded);
    currentOffset += encoded.byteLength;
  }

  const offsetTableOffset = currentOffset;
  const offsetIntSize = minUnsignedByteSize(offsetTableOffset);
  const offsetTable = new Uint8Array(numObjects * offsetIntSize);
  for (let i = 0; i < numObjects; i++) {
    writeBigEndianUint(offsetTable, i * offsetIntSize, offsetIntSize, offsets[i] ?? 0);
  }

  const trailer = new Uint8Array(BPLIST_TRAILER_SIZE);
  const trailerView = viewOf(trailer);
  trailer[6] = offsetIntSize;
  trailer[7] = objectRefSize;
  trailerView.setBigUint64(8, BigInt(numObjects), false);
  trailerView.setBigUint64(16, BigInt(topObject), false);
  trailerView.setBigUint64(24, BigInt(offsetTableOffset), false);

  return concatBytes([BPLIST_HEADER, ...encodedObjects, offsetTable, trailer]);
}

export function decodeBplist(bytes: Uint8Array): PlistValue {
  if (bytes.byteLength < BPLIST_HEADER.byteLength + BPLIST_TRAILER_SIZE) {
    throw new Error("Invalid bplist00: buffer too small.");
  }
  if (!hasBplistHeader(bytes)) {
    throw new Error("Invalid bplist00: missing bplist00 header.");
  }

  const trailerOffset = bytes.byteLength - BPLIST_TRAILER_SIZE;
  const view = viewOf(bytes);
  const offsetIntSize = byteAt(bytes, trailerOffset + 6);
  const objectRefSize = byteAt(bytes, trailerOffset + 7);
  if (![1, 2, 4, 8].includes(offsetIntSize)) {
    throw new Error(`Invalid bplist00: unsupported offsetIntSize ${offsetIntSize}.`);
  }
  if (![1, 2, 4, 8].includes(objectRefSize)) {
    throw new Error(`Invalid bplist00: unsupported objectRefSize ${objectRefSize}.`);
  }

  const numObjectsBig = view.getBigUint64(trailerOffset + 8, false);
  const topObjectBig = view.getBigUint64(trailerOffset + 16, false);
  const offsetTableOffsetBig = view.getBigUint64(trailerOffset + 24, false);

  if (numObjectsBig === 0n || numObjectsBig > BigInt(MAX_BPLIST_OBJECTS)) {
    throw new Error(`Invalid bplist00: numObjects out of range (${numObjectsBig}).`);
  }
  const numObjects = Number(numObjectsBig);
  const topObject = Number(topObjectBig);
  const offsetTableOffset = Number(offsetTableOffsetBig);

  if (topObject < 0 || topObject >= numObjects) {
    throw new Error(`Invalid bplist00: topObject ${topObject} out of range.`);
  }
  const offsetTableEnd = offsetTableOffset + numObjects * offsetIntSize;
  if (
    offsetTableOffset < BPLIST_HEADER.byteLength ||
    offsetTableEnd > trailerOffset ||
    !Number.isSafeInteger(offsetTableEnd)
  ) {
    throw new Error("Invalid bplist00: offset table out of bounds.");
  }

  const offsets = new Array<number>(numObjects);
  for (let i = 0; i < numObjects; i++) {
    const objOffset = readBigEndianUint(
      bytes,
      offsetTableOffset + i * offsetIntSize,
      offsetIntSize,
    );
    if (objOffset < BPLIST_HEADER.byteLength || objOffset >= offsetTableOffset) {
      throw new Error(`Invalid bplist00: object ${i} offset ${objOffset} out of bounds.`);
    }
    offsets[i] = objOffset;
  }

  const readLength = (
    markerPos: number,
    lowNibble: number,
  ): { length: number; nextPos: number } => {
    if (lowNibble < 0x0f) {
      return { length: lowNibble, nextPos: markerPos + 1 };
    }
    const intMarker = byteAt(bytes, markerPos + 1);
    if ((intMarker & 0xf0) !== 0x10) {
      throw new Error(`Invalid bplist00: expected int length marker at ${markerPos + 1}.`);
    }
    const byteCount = 1 << (intMarker & 0x0f);
    if (byteCount > 8) {
      throw new Error(`Invalid bplist00: length integer too large (${byteCount} bytes).`);
    }
    const lenBig = readBigEndianBigUint(bytes, markerPos + 2, byteCount);
    if (lenBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error("Invalid bplist00: object length exceeds safe integer range.");
    }
    return { length: Number(lenBig), nextPos: markerPos + 2 + byteCount };
  };

  const visiting = new Set<number>();

  const decodeAtIndex = (index: number, depth: number): PlistValue => {
    if (depth > MAX_BPLIST_DEPTH) {
      throw new Error("Invalid bplist00: maximum nesting depth exceeded.");
    }
    if (index < 0 || index >= numObjects) {
      throw new Error(`Invalid bplist00: object reference ${index} out of bounds.`);
    }
    if (visiting.has(index)) {
      throw new Error(`Invalid bplist00: cyclic reference at object ${index}.`);
    }
    const offset = offsets[index];
    if (offset === undefined) {
      throw new Error(`Invalid bplist00: missing offset for object ${index}.`);
    }

    const marker = byteAt(bytes, offset);
    const highNibble = (marker & 0xf0) >> 4;
    const lowNibble = marker & 0x0f;

    if (highNibble === 0x0) {
      if (lowNibble === 0x0 || lowNibble === 0xf) return null;
      if (lowNibble === 0x8) return false;
      if (lowNibble === 0x9) return true;
      throw new Error(`Invalid bplist00: unknown primitive marker 0x${marker.toString(16)}.`);
    }

    if (highNibble === 0x1) {
      const byteCount = 1 << lowNibble;
      if (offset + 1 + byteCount > offsetTableOffset) {
        throw new Error("Invalid bplist00: integer extends past object section.");
      }
      if (byteCount === 1) return byteAt(bytes, offset + 1);
      if (byteCount === 2) return view.getUint16(offset + 1, false);
      if (byteCount === 4) return view.getUint32(offset + 1, false);
      if (byteCount === 8) {
        const signed = view.getBigInt64(offset + 1, false);
        if (
          signed >= BigInt(Number.MIN_SAFE_INTEGER) &&
          signed <= BigInt(Number.MAX_SAFE_INTEGER)
        ) {
          return Number(signed);
        }
        return signed;
      }
      if (byteCount === 16) {
        const unsigned = readBigEndianBigUint(bytes, offset + 1, 16);
        const signed = BigInt.asIntN(128, unsigned);
        if (
          signed >= BigInt(Number.MIN_SAFE_INTEGER) &&
          signed <= BigInt(Number.MAX_SAFE_INTEGER)
        ) {
          return Number(signed);
        }
        return signed;
      }
      throw new Error(`Invalid bplist00: unsupported integer size ${byteCount}.`);
    }

    if (highNibble === 0x2) {
      const byteCount = 1 << lowNibble;
      if (offset + 1 + byteCount > offsetTableOffset) {
        throw new Error("Invalid bplist00: real extends past object section.");
      }
      if (byteCount === 4) return view.getFloat32(offset + 1, false);
      if (byteCount === 8) return view.getFloat64(offset + 1, false);
      throw new Error(`Invalid bplist00: unsupported real size ${byteCount}.`);
    }

    if (highNibble === 0x3) {
      if (lowNibble !== 0x3 || offset + 9 > offsetTableOffset) {
        throw new Error("Invalid bplist00: malformed date object.");
      }
      const seconds = view.getFloat64(offset + 1, false);
      return new Date((seconds + APPLE_EPOCH_OFFSET_SECONDS) * 1_000);
    }

    if (highNibble === 0x4) {
      const { length, nextPos } = readLength(offset, lowNibble);
      if (nextPos + length > offsetTableOffset) {
        throw new Error("Invalid bplist00: data extends past object section.");
      }
      return bytes.slice(nextPos, nextPos + length);
    }

    if (highNibble === 0x5) {
      const { length, nextPos } = readLength(offset, lowNibble);
      if (nextPos + length > offsetTableOffset) {
        throw new Error("Invalid bplist00: ASCII string extends past object section.");
      }
      let out = "";
      for (let i = 0; i < length; i++) {
        out += String.fromCharCode(byteAt(bytes, nextPos + i));
      }
      return out;
    }

    if (highNibble === 0x6) {
      const { length, nextPos } = readLength(offset, lowNibble);
      if (nextPos + length * 2 > offsetTableOffset) {
        throw new Error("Invalid bplist00: UTF-16BE string extends past object section.");
      }
      let out = "";
      for (let i = 0; i < length; i++) {
        out += String.fromCharCode(view.getUint16(nextPos + i * 2, false));
      }
      return out;
    }

    if (highNibble === 0x8) {
      const byteCount = lowNibble + 1;
      if (offset + 1 + byteCount > offsetTableOffset) {
        throw new Error("Invalid bplist00: UID extends past object section.");
      }
      return { $uid: readBigEndianUint(bytes, offset + 1, byteCount) };
    }

    if (highNibble === 0xa || highNibble === 0xc) {
      const { length, nextPos } = readLength(offset, lowNibble);
      if (nextPos + length * objectRefSize > offsetTableOffset) {
        throw new Error("Invalid bplist00: array extends past object section.");
      }
      visiting.add(index);
      const arr = new Array<PlistValue>(length);
      for (let i = 0; i < length; i++) {
        const ref = readBigEndianUint(bytes, nextPos + i * objectRefSize, objectRefSize);
        arr[i] = decodeAtIndex(ref, depth + 1);
      }
      visiting.delete(index);
      return arr;
    }

    if (highNibble === 0xd) {
      const { length, nextPos } = readLength(offset, lowNibble);
      if (nextPos + length * 2 * objectRefSize > offsetTableOffset) {
        throw new Error("Invalid bplist00: dictionary extends past object section.");
      }
      visiting.add(index);
      const dict: PlistDictionary = {};
      const valuesBase = nextPos + length * objectRefSize;
      for (let i = 0; i < length; i++) {
        const keyRef = readBigEndianUint(bytes, nextPos + i * objectRefSize, objectRefSize);
        const valRef = readBigEndianUint(bytes, valuesBase + i * objectRefSize, objectRefSize);
        const keyVal = decodeAtIndex(keyRef, depth + 1);
        const keyStr = typeof keyVal === "string" ? keyVal : String(keyVal);
        dict[keyStr] = decodeAtIndex(valRef, depth + 1);
      }
      visiting.delete(index);
      return dict;
    }

    throw new Error(`Invalid bplist00: unsupported marker 0x${marker.toString(16)}.`);
  };

  return decodeAtIndex(topObject, 0);
}

export function archiveKeyedObject(value: unknown): Uint8Array {
  const objects: PlistValue[] = ["$null"];
  const classUids = new Map<string, PlistUid>();
  const seenObjects = new Map<object, PlistUid>();

  const ensureClass = (className: string, hierarchy: readonly string[]): PlistUid => {
    const existing = classUids.get(className);
    if (existing) return existing;
    const index = objects.length;
    objects.push({
      $classname: className,
      $classes: [...hierarchy],
    });
    const uid = plistUid(index);
    classUids.set(className, uid);
    return uid;
  };

  const archiveValue = (item: unknown): PlistUid => {
    if (item === null || item === undefined) {
      return plistUid(0);
    }
    if (
      typeof item === "string" ||
      typeof item === "number" ||
      typeof item === "boolean" ||
      typeof item === "bigint"
    ) {
      const index = objects.length;
      objects.push(item);
      return plistUid(index);
    }
    if (item instanceof Uint8Array) {
      const index = objects.length;
      objects.push(item);
      return plistUid(index);
    }
    if (item instanceof Date) {
      const classRef = ensureClass("NSDate", ["NSDate", "NSObject"]);
      const index = objects.length;
      objects.push({
        $class: classRef,
        "NS.time": item.getTime() / 1_000 - APPLE_EPOCH_OFFSET_SECONDS,
      });
      return plistUid(index);
    }
    if (Array.isArray(item)) {
      const cached = seenObjects.get(item);
      if (cached) return cached;
      const index = objects.length;
      const uid = plistUid(index);
      seenObjects.set(item, uid);
      const placeholder: PlistDictionary = {};
      objects.push(placeholder);
      const itemRefs = item.map((entry) => archiveValue(entry));
      placeholder["NS.objects"] = itemRefs;
      placeholder.$class = ensureClass("NSArray", ["NSArray", "NSObject"]);
      return uid;
    }
    if (isRecord(item)) {
      const cached = seenObjects.get(item);
      if (cached) return cached;
      const index = objects.length;
      const uid = plistUid(index);
      seenObjects.set(item, uid);
      const placeholder: PlistDictionary = {};
      objects.push(placeholder);
      const keyRefs: PlistUid[] = [];
      const valRefs: PlistUid[] = [];
      for (const [k, v] of Object.entries(item)) {
        if (v === undefined) continue;
        keyRefs.push(archiveValue(k));
        valRefs.push(archiveValue(v));
      }
      placeholder["NS.keys"] = keyRefs;
      placeholder["NS.objects"] = valRefs;
      placeholder.$class = ensureClass("NSDictionary", ["NSDictionary", "NSObject"]);
      return uid;
    }

    throw new TypeError(`Cannot NSKeyedArchive value of type ${typeof item}.`);
  };

  const rootUid = archiveValue(value);
  return encodeBplist({
    $version: 100_000,
    $archiver: "NSKeyedArchiver",
    $top: { root: rootUid },
    $objects: objects,
  });
}

function isPlistDict(value: unknown): value is PlistDictionary {
  return isRecord(value) && !isPlistUid(value);
}

export function unarchiveKeyedObject(bytes: Uint8Array): unknown {
  const plist = decodeBplist(bytes);
  if (!isPlistDict(plist)) return plist;
  if (plist.$archiver !== "NSKeyedArchiver" || !Array.isArray(plist.$objects)) {
    return plist;
  }

  const objects = plist.$objects as PlistValue[];
  const top = plist.$top;
  if (!isPlistDict(top)) return null;

  const resolved = new Map<number, unknown>();

  const getClassName = (classRef: unknown): string | undefined => {
    if (!isPlistUid(classRef)) return undefined;
    const descriptor = objects[classRef.$uid];
    if (isPlistDict(descriptor) && typeof descriptor.$classname === "string") {
      return descriptor.$classname;
    }
    return undefined;
  };

  const resolveUid = (uidIndex: number): unknown => {
    if (uidIndex === 0) return null;
    if (resolved.has(uidIndex)) return resolved.get(uidIndex);
    const raw = objects[uidIndex];
    if (raw === undefined || raw === "$null") {
      resolved.set(uidIndex, null);
      return null;
    }

    if (
      raw === null ||
      typeof raw === "boolean" ||
      typeof raw === "number" ||
      typeof raw === "bigint" ||
      typeof raw === "string" ||
      raw instanceof Date ||
      raw instanceof Uint8Array
    ) {
      resolved.set(uidIndex, raw);
      return raw;
    }

    if (isPlistUid(raw)) {
      resolved.set(uidIndex, null);
      const value = resolveUid(raw.$uid);
      resolved.set(uidIndex, value);
      return value;
    }

    if (Array.isArray(raw)) {
      const out: unknown[] = [];
      resolved.set(uidIndex, out);
      for (const item of raw) {
        out.push(resolveValue(item));
      }
      return out;
    }

    if (isRecord(raw)) {
      const className = getClassName(raw.$class);

      if (className === "NSNull") {
        resolved.set(uidIndex, null);
        return null;
      }

      if (
        (className === "NSData" || className === "NSMutableData") &&
        raw["NS.data"] instanceof Uint8Array
      ) {
        const data = raw["NS.data"];
        resolved.set(uidIndex, data);
        return data;
      }

      if (
        (className === "NSString" || className === "NSMutableString") &&
        typeof raw["NS.string"] === "string"
      ) {
        const str = raw["NS.string"];
        resolved.set(uidIndex, str);
        return str;
      }

      if (className === "NSDate" && typeof raw["NS.time"] === "number") {
        const date = new Date((raw["NS.time"] + APPLE_EPOCH_OFFSET_SECONDS) * 1_000);
        resolved.set(uidIndex, date);
        return date;
      }

      if (
        className === "NSArray" ||
        className === "NSMutableArray" ||
        className === "NSSet" ||
        className === "NSMutableSet" ||
        className === "NSOrderedSet" ||
        className === "NSMutableOrderedSet"
      ) {
        const out: unknown[] = [];
        resolved.set(uidIndex, out);
        const items = raw["NS.objects"];
        if (Array.isArray(items)) {
          for (const item of items) {
            out.push(resolveValue(item));
          }
        }
        return out;
      }

      if (className === "NSDictionary" || className === "NSMutableDictionary") {
        const out: Record<string, unknown> = {};
        resolved.set(uidIndex, out);
        const keys = raw["NS.keys"];
        const values = raw["NS.objects"];
        if (Array.isArray(keys) && Array.isArray(values)) {
          const count = Math.min(keys.length, values.length);
          for (let i = 0; i < count; i++) {
            const k = resolveValue(keys[i]);
            const v = resolveValue(values[i]);
            out[typeof k === "string" ? k : String(k)] = v;
          }
        }
        return out;
      }

      const out: Record<string, unknown> = {};
      resolved.set(uidIndex, out);
      if (className) {
        out.$class = className;
      }
      for (const [k, v] of Object.entries(raw)) {
        if (k === "$class") continue;
        out[k] = resolveValue(v);
      }
      return out;
    }

    return raw;
  };

  const resolveValue = (val: unknown): unknown => {
    if (isPlistUid(val)) return resolveUid(val.$uid);
    if (Array.isArray(val)) return val.map((item) => resolveValue(item));
    if (isRecord(val)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = resolveValue(v);
      }
      return out;
    }
    return val;
  };

  if ("root" in top) {
    return resolveValue(top.root);
  }
  if ("$0" in top) {
    return resolveValue(top.$0);
  }
  const topKeys = Object.keys(top);
  if (topKeys.length === 1 && topKeys[0] !== undefined) {
    return resolveValue(top[topKeys[0]]);
  }
  return resolveValue(top);
}

function encodePrimitiveItem(item: DtxPrimitiveValue): Uint8Array {
  switch (item.type) {
    case "null": {
      const out = new Uint8Array(4);
      viewOf(out).setUint32(0, DTX_PRIM_NULL, true);
      return out;
    }
    case "string": {
      const utf8 = textEncoder.encode(item.value);
      const out = new Uint8Array(8 + utf8.byteLength);
      const view = viewOf(out);
      view.setUint32(0, DTX_PRIM_STRING, true);
      view.setUint32(4, utf8.byteLength, true);
      out.set(utf8, 8);
      return out;
    }
    case "buffer": {
      const out = new Uint8Array(8 + item.value.byteLength);
      const view = viewOf(out);
      view.setUint32(0, DTX_PRIM_BUFFER, true);
      view.setUint32(4, item.value.byteLength, true);
      out.set(item.value, 8);
      return out;
    }
    case "i32": {
      const out = new Uint8Array(8);
      const view = viewOf(out);
      view.setUint32(0, DTX_PRIM_INT32, true);
      view.setInt32(4, item.value | 0, true);
      return out;
    }
    case "i64": {
      const out = new Uint8Array(12);
      const view = viewOf(out);
      view.setUint32(0, DTX_PRIM_INT64, true);
      view.setBigInt64(4, item.value, true);
      return out;
    }
    case "f64": {
      const out = new Uint8Array(12);
      const view = viewOf(out);
      view.setUint32(0, DTX_PRIM_DOUBLE, true);
      view.setFloat64(4, item.value, true);
      return out;
    }
  }
}

export function encodePrimitiveDictionary(entries: readonly DtxPrimitivePair[]): Uint8Array {
  const bodyChunks: Uint8Array[] = [];
  let bodyLength = 0;
  for (const entry of entries) {
    const keyChunk =
      entry.key === null
        ? encodePrimitiveItem({ type: "null" })
        : encodePrimitiveItem({ type: "string", value: entry.key });
    const valChunk = encodePrimitiveItem(entry.value);
    bodyChunks.push(keyChunk, valChunk);
    bodyLength += keyChunk.byteLength + valChunk.byteLength;
  }

  const header = new Uint8Array(16);
  const view = viewOf(header);
  view.setUint32(0, DTX_PRIMITIVE_DICT_MAGIC, true);
  view.setUint32(4, 0, true);
  view.setBigUint64(8, BigInt(bodyLength), true);
  return concatBytes([header, ...bodyChunks]);
}

function decodePrimitiveItem(
  bytes: Uint8Array,
  offset: number,
  limit: number,
): { item: DtxPrimitiveValue; nextOffset: number } {
  if (offset + 4 > limit) {
    throw new RangeError(`Truncated PrimitiveDictionary type code at offset ${offset}.`);
  }
  const view = viewOf(bytes);
  const typeCode = view.getUint32(offset, true);
  const pos = offset + 4;

  switch (typeCode) {
    case DTX_PRIM_NULL:
      return { item: { type: "null" }, nextOffset: pos };
    case DTX_PRIM_STRING: {
      if (pos + 4 > limit) {
        throw new RangeError("Truncated PrimitiveDictionary string length.");
      }
      const len = view.getUint32(pos, true);
      if (pos + 4 + len > limit) {
        throw new RangeError("Truncated PrimitiveDictionary string payload.");
      }
      const value = textDecoder.decode(bytes.subarray(pos + 4, pos + 4 + len));
      return { item: { type: "string", value }, nextOffset: pos + 4 + len };
    }
    case DTX_PRIM_BUFFER: {
      if (pos + 4 > limit) {
        throw new RangeError("Truncated PrimitiveDictionary buffer length.");
      }
      const len = view.getUint32(pos, true);
      if (pos + 4 + len > limit) {
        throw new RangeError("Truncated PrimitiveDictionary buffer payload.");
      }
      const slice = bytes.slice(pos + 4, pos + 4 + len);
      let decoded: unknown;
      if (hasBplistHeader(slice)) {
        try {
          decoded = unarchiveKeyedObject(slice);
        } catch {
          decoded = undefined;
        }
      }
      return {
        item:
          decoded !== undefined
            ? { type: "buffer", value: slice, decoded }
            : { type: "buffer", value: slice },
        nextOffset: pos + 4 + len,
      };
    }
    case DTX_PRIM_INT32: {
      if (pos + 4 > limit) {
        throw new RangeError("Truncated PrimitiveDictionary i32 payload.");
      }
      return { item: { type: "i32", value: view.getInt32(pos, true) }, nextOffset: pos + 4 };
    }
    case DTX_PRIM_INT64:
    case DTX_PRIM_INT64_ALT: {
      if (pos + 8 > limit) {
        throw new RangeError("Truncated PrimitiveDictionary i64 payload.");
      }
      return { item: { type: "i64", value: view.getBigInt64(pos, true) }, nextOffset: pos + 8 };
    }
    case DTX_PRIM_DOUBLE: {
      if (pos + 8 > limit) {
        throw new RangeError("Truncated PrimitiveDictionary f64 payload.");
      }
      return { item: { type: "f64", value: view.getFloat64(pos, true) }, nextOffset: pos + 8 };
    }
    default:
      throw new Error(`Unsupported PrimitiveDictionary type code: ${typeCode}.`);
  }
}

export function decodePrimitiveDictionary(bytes: Uint8Array): DtxPrimitivePair[] {
  if (bytes.byteLength === 0) return [];
  if (bytes.byteLength < 16) {
    throw new Error("Invalid PrimitiveDictionary: header shorter than 16 bytes.");
  }
  const view = viewOf(bytes);
  const magic = view.getUint32(0, true);
  if ((magic & 0xff) !== (DTX_PRIMITIVE_DICT_MAGIC & 0xff)) {
    throw new Error(`Invalid PrimitiveDictionary magic: 0x${magic.toString(16)}.`);
  }
  const bodyLengthBig = view.getBigUint64(8, true);
  const bodyLength = Number(bodyLengthBig);
  if (!Number.isSafeInteger(bodyLength) || 16 + bodyLength > bytes.byteLength) {
    throw new Error(`Invalid PrimitiveDictionary bodyLength: ${bodyLengthBig}.`);
  }

  const limit = 16 + bodyLength;
  let offset = 16;
  const pairs: DtxPrimitivePair[] = [];

  while (offset < limit) {
    const keyRes = decodePrimitiveItem(bytes, offset, limit);
    const valRes = decodePrimitiveItem(bytes, keyRes.nextOffset, limit);
    let key: string | null;
    if (keyRes.item.type === "null") {
      key = null;
    } else if (keyRes.item.type === "string") {
      key = keyRes.item.value;
    } else {
      throw new Error(`Invalid PrimitiveDictionary key type: ${keyRes.item.type}.`);
    }
    pairs.push({ key, value: valRes.item });
    offset = valRes.nextOffset;
  }

  return pairs;
}

function unwrapPrimitiveValue(value: DtxPrimitiveValue): unknown {
  switch (value.type) {
    case "null":
      return null;
    case "string":
    case "i32":
    case "i64":
    case "f64":
      return value.value;
    case "buffer":
      return value.decoded !== undefined ? value.decoded : value.value;
  }
}

function buildDtxFragmentHeader(header: DtxFragmentHeader): Uint8Array {
  const out = new Uint8Array(DTX_FRAGMENT_HEADER_SIZE);
  const view = viewOf(out);
  view.setUint32(0, header.magic >>> 0, true);
  view.setUint32(4, header.headerSize >>> 0, true);
  view.setUint16(8, header.index & 0xffff, true);
  view.setUint16(10, header.count & 0xffff, true);
  view.setUint32(12, header.dataSize >>> 0, true);
  view.setUint32(16, header.identifier >>> 0, true);
  view.setUint32(20, header.conversationIndex >>> 0, true);
  view.setInt32(24, header.channelCode | 0, true);
  view.setUint32(28, header.flags >>> 0, true);
  return out;
}

function parseDtxFragmentHeader(bytes: Uint8Array, offset = 0): DtxFragmentHeader {
  if (offset + DTX_FRAGMENT_HEADER_SIZE > bytes.byteLength) {
    throw new RangeError("Truncated DTX fragment header.");
  }
  const view = viewOf(bytes);
  return {
    magic: view.getUint32(offset + 0, true),
    headerSize: view.getUint32(offset + 4, true),
    index: view.getUint16(offset + 8, true),
    count: view.getUint16(offset + 10, true),
    dataSize: view.getUint32(offset + 12, true),
    identifier: view.getUint32(offset + 16, true),
    conversationIndex: view.getUint32(offset + 20, true),
    channelCode: view.getInt32(offset + 24, true),
    flags: view.getUint32(offset + 28, true),
  };
}

function buildDtxPayloadBytes(message: DtxOutboundMessage): Uint8Array {
  const auxBytes =
    message.aux && message.aux.length > 0
      ? encodePrimitiveDictionary(message.aux)
      : new Uint8Array(0);
  let objectBytes: Uint8Array;
  if (message.rawObject !== undefined) {
    objectBytes = message.rawObject;
  } else if (message.object !== undefined) {
    objectBytes =
      message.msgType === DTX_MSG_DATA && message.object instanceof Uint8Array
        ? message.object
        : archiveKeyedObject(message.object);
  } else {
    objectBytes = new Uint8Array(0);
  }

  const totalSize = auxBytes.byteLength + objectBytes.byteLength;
  const payloadHeader = new Uint8Array(DTX_PAYLOAD_HEADER_SIZE);
  const view = viewOf(payloadHeader);
  payloadHeader[0] = message.msgType & 0xff;
  payloadHeader[1] = 0;
  payloadHeader[2] = 0;
  payloadHeader[3] = 0;
  view.setUint32(4, auxBytes.byteLength >>> 0, true);
  view.setUint32(8, totalSize >>> 0, true);
  view.setUint32(12, 0, true);

  return concatBytes([payloadHeader, auxBytes, objectBytes]);
}

export function encodeDtxFragments(
  message: DtxOutboundMessage,
  maxFragmentPayloadSize = DEFAULT_MAX_FRAGMENT_PAYLOAD_BYTES,
): Uint8Array[] {
  if (maxFragmentPayloadSize < DTX_PAYLOAD_HEADER_SIZE) {
    throw new RangeError(`maxFragmentPayloadSize must be at least ${DTX_PAYLOAD_HEADER_SIZE}.`);
  }
  const payload = buildDtxPayloadBytes(message);
  const flags = (message.flags ?? 0) | (message.expectsReply ? 1 : 0);
  const conversationIndex = message.conversationIndex ?? 0;

  if (payload.byteLength <= maxFragmentPayloadSize) {
    const header = buildDtxFragmentHeader({
      magic: DTX_MAGIC,
      headerSize: DTX_FRAGMENT_HEADER_SIZE,
      index: 0,
      count: 1,
      dataSize: payload.byteLength,
      identifier: message.identifier,
      conversationIndex,
      channelCode: message.channelCode,
      flags,
    });
    return [concatBytes([header, payload])];
  }

  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < payload.byteLength; offset += maxFragmentPayloadSize) {
    chunks.push(
      payload.subarray(offset, Math.min(payload.byteLength, offset + maxFragmentPayloadSize)),
    );
  }

  const totalCount = chunks.length + 1;
  if (totalCount > MAX_DTX_FRAGMENTS) {
    throw new RangeError(`DTX message exceeds maximum fragment count (${MAX_DTX_FRAGMENTS}).`);
  }

  const frames: Uint8Array[] = [];
  frames.push(
    buildDtxFragmentHeader({
      magic: DTX_MAGIC,
      headerSize: DTX_FRAGMENT_HEADER_SIZE,
      index: 0,
      count: totalCount,
      dataSize: payload.byteLength,
      identifier: message.identifier,
      conversationIndex,
      channelCode: message.channelCode,
      flags,
    }),
  );

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (!chunk) continue;
    const header = buildDtxFragmentHeader({
      magic: DTX_MAGIC,
      headerSize: DTX_FRAGMENT_HEADER_SIZE,
      index: i + 1,
      count: totalCount,
      dataSize: chunk.byteLength,
      identifier: message.identifier,
      conversationIndex,
      channelCode: message.channelCode,
      flags,
    });
    frames.push(concatBytes([header, chunk]));
  }

  return frames;
}

export function encodeDtxMessage(message: DtxOutboundMessage): Uint8Array {
  return concatBytes(encodeDtxFragments(message));
}

export function encodeDtxDispatch(
  identifier: number,
  channelCode: number,
  selector: string,
  args: readonly unknown[] = [],
  expectsReply = false,
): Uint8Array {
  const aux: DtxPrimitivePair[] = args.map((arg) => ({
    key: null,
    value: { type: "buffer", value: archiveKeyedObject(arg) },
  }));
  return encodeDtxMessage({
    identifier,
    conversationIndex: 0,
    channelCode,
    expectsReply,
    msgType: DTX_MSG_DISPATCH,
    aux,
    object: selector,
  });
}

function decodeReassembledPayload(
  header: DtxFragmentHeader,
  payload: Uint8Array,
): DtxDecodedMessage {
  const base = {
    identifier: header.identifier,
    conversationIndex: header.conversationIndex,
    channelCode: header.channelCode,
    expectsReply: (header.flags & 1) !== 0,
    flags: header.flags,
  };

  if (payload.byteLength === 0) {
    return {
      ...base,
      msgType: DTX_MSG_OK,
      aux: [],
      auxValues: [],
      object: undefined,
    };
  }

  if (payload.byteLength < DTX_PAYLOAD_HEADER_SIZE) {
    throw new Error(`Invalid DTX payload: shorter than ${DTX_PAYLOAD_HEADER_SIZE} bytes.`);
  }

  const view = viewOf(payload);
  const payloadHeader: DtxPayloadHeader = {
    msgType: byteAt(payload, 0),
    flagsA: byteAt(payload, 1),
    flagsB: byteAt(payload, 2),
    reserved: byteAt(payload, 3),
    auxSize: view.getUint32(4, true),
    totalSize: view.getUint32(8, true),
    flags: view.getUint32(12, true),
  };

  if (payloadHeader.auxSize > payloadHeader.totalSize) {
    throw new Error(
      `Invalid DTX payload header: auxSize (${payloadHeader.auxSize}) > totalSize (${payloadHeader.totalSize}).`,
    );
  }
  const availableBody = payload.byteLength - DTX_PAYLOAD_HEADER_SIZE;
  if (payloadHeader.totalSize > availableBody) {
    throw new Error(
      `Invalid DTX payload: totalSize (${payloadHeader.totalSize}) exceeds available bytes (${availableBody}).`,
    );
  }

  const auxStart = DTX_PAYLOAD_HEADER_SIZE;
  const auxEnd = auxStart + payloadHeader.auxSize;
  const objEnd = auxStart + payloadHeader.totalSize;

  const aux =
    payloadHeader.auxSize > 0 ? decodePrimitiveDictionary(payload.subarray(auxStart, auxEnd)) : [];
  const auxValues = aux.map((pair) => unwrapPrimitiveValue(pair.value));

  const rawObject = objEnd > auxEnd ? payload.slice(auxEnd, objEnd) : undefined;
  let object: unknown;
  if (rawObject && rawObject.byteLength > 0) {
    if (payloadHeader.msgType === DTX_MSG_DATA) {
      object = rawObject;
    } else if (hasBplistHeader(rawObject)) {
      object = unarchiveKeyedObject(rawObject);
    } else {
      object = rawObject;
    }
  }

  const selector =
    payloadHeader.msgType === DTX_MSG_DISPATCH && typeof object === "string" ? object : undefined;

  return {
    ...base,
    msgType: payloadHeader.msgType,
    payloadHeader,
    aux,
    auxValues,
    object,
    rawObject,
    selector,
  };
}

type FragmentAssembly = {
  header: DtxFragmentHeader;
  count: number;
  headerOnlyZero: boolean;
  chunks: Map<number, Uint8Array>;
  receivedBytes: number;
};

export class DtxFrameReader {
  private buffer: Uint8Array = new Uint8Array(0);
  private readonly assemblies = new Map<string, FragmentAssembly>();

  push(chunk: Uint8Array): DtxDecodedMessage[] {
    if (chunk.byteLength > 0) {
      this.buffer =
        this.buffer.byteLength === 0 ? chunk.slice() : concatBytes([this.buffer, chunk]);
    }

    const completed: DtxDecodedMessage[] = [];

    while (this.buffer.byteLength >= DTX_FRAGMENT_HEADER_SIZE) {
      const header = parseDtxFragmentHeader(this.buffer, 0);
      if (header.magic !== DTX_MAGIC) {
        throw new Error(`Invalid DTX magic: 0x${header.magic.toString(16)}.`);
      }
      if (header.headerSize !== DTX_FRAGMENT_HEADER_SIZE) {
        throw new Error(`Unsupported DTX headerSize: ${header.headerSize}.`);
      }
      if (header.count < 1 || header.count > MAX_DTX_FRAGMENTS) {
        throw new Error(`Invalid DTX fragment count: ${header.count}.`);
      }
      if (header.index >= header.count) {
        throw new Error(`Invalid DTX fragment index ${header.index} for count ${header.count}.`);
      }
      if (header.dataSize > MAX_DTX_MESSAGE_BYTES) {
        throw new Error(`DTX fragment dataSize exceeds limit (${header.dataSize}).`);
      }

      if (header.count === 1) {
        const frameEnd = DTX_FRAGMENT_HEADER_SIZE + header.dataSize;
        if (this.buffer.byteLength < frameEnd) break;
        const payload = this.buffer.slice(DTX_FRAGMENT_HEADER_SIZE, frameEnd);
        this.buffer = this.buffer.subarray(frameEnd);
        completed.push(decodeReassembledPayload(header, payload));
        continue;
      }

      const key = `${header.identifier}:${header.conversationIndex}`;

      if (header.index === 0) {
        if (header.dataSize === 0) {
          this.buffer = this.buffer.subarray(DTX_FRAGMENT_HEADER_SIZE);
          this.startAssembly(key, header, true, undefined);
          continue;
        }
        if (this.buffer.byteLength < DTX_FRAGMENT_HEADER_SIZE + 4) {
          break;
        }
        const peekMagic = viewOf(this.buffer).getUint32(DTX_FRAGMENT_HEADER_SIZE, true);
        if (peekMagic === DTX_MAGIC) {
          this.buffer = this.buffer.subarray(DTX_FRAGMENT_HEADER_SIZE);
          this.startAssembly(key, header, true, undefined);
          continue;
        }
        const frameEnd = DTX_FRAGMENT_HEADER_SIZE + header.dataSize;
        if (this.buffer.byteLength < frameEnd) break;
        const payload = this.buffer.slice(DTX_FRAGMENT_HEADER_SIZE, frameEnd);
        this.buffer = this.buffer.subarray(frameEnd);
        this.startAssembly(key, header, false, payload);
        continue;
      }

      const frameEnd = DTX_FRAGMENT_HEADER_SIZE + header.dataSize;
      if (this.buffer.byteLength < frameEnd) break;
      const payload = this.buffer.slice(DTX_FRAGMENT_HEADER_SIZE, frameEnd);
      this.buffer = this.buffer.subarray(frameEnd);

      const assembly = this.assemblies.get(key);
      if (!assembly) {
        throw new Error(`Unexpected DTX continuation fragment ${header.index} for ${key}.`);
      }
      if (assembly.count !== header.count) {
        this.assemblies.delete(key);
        throw new Error(`Mismatched DTX fragment count for ${key}.`);
      }
      if (assembly.chunks.has(header.index)) {
        this.assemblies.delete(key);
        throw new Error(`Duplicate DTX fragment ${header.index} for ${key}.`);
      }

      assembly.receivedBytes += payload.byteLength;
      if (assembly.receivedBytes > MAX_DTX_MESSAGE_BYTES) {
        this.assemblies.delete(key);
        throw new Error(`Reassembled DTX message exceeds ${MAX_DTX_MESSAGE_BYTES} bytes.`);
      }
      assembly.chunks.set(header.index, payload);

      const expectedChunks = assembly.headerOnlyZero ? assembly.count - 1 : assembly.count;
      if (assembly.chunks.size === expectedChunks) {
        this.assemblies.delete(key);
        const startIdx = assembly.headerOnlyZero ? 1 : 0;
        const ordered: Uint8Array[] = [];
        for (let i = startIdx; i < assembly.count; i++) {
          const part = assembly.chunks.get(i);
          if (!part) {
            throw new Error(`Missing DTX fragment ${i} during reassembly of ${key}.`);
          }
          ordered.push(part);
        }
        completed.push(decodeReassembledPayload(assembly.header, concatBytes(ordered)));
      }
    }

    return completed;
  }

  private startAssembly(
    key: string,
    header: DtxFragmentHeader,
    headerOnlyZero: boolean,
    firstChunk: Uint8Array | undefined,
  ): void {
    if (!this.assemblies.has(key) && this.assemblies.size >= MAX_DTX_INFLIGHT_MESSAGES) {
      throw new Error(`Too many in-flight fragmented DTX messages (${MAX_DTX_INFLIGHT_MESSAGES}).`);
    }
    const chunks = new Map<number, Uint8Array>();
    let receivedBytes = 0;
    if (firstChunk) {
      chunks.set(0, firstChunk);
      receivedBytes = firstChunk.byteLength;
    }
    this.assemblies.set(key, {
      header,
      count: header.count,
      headerOnlyZero,
      chunks,
      receivedBytes,
    });
  }

  clear(): void {
    this.buffer = new Uint8Array(0);
    this.assemblies.clear();
  }
}

export function decodeDtxMessage(raw: Uint8Array): DtxDecodedMessage {
  const reader = new DtxFrameReader();
  const messages = reader.push(raw);
  const first = messages[0];
  if (!first) {
    throw new Error("Incomplete DTX message buffer.");
  }
  return first;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === 1n || value === "1" || value === "true";
}

function asExplicitDisabled(value: unknown): boolean {
  return value === false || value === 0 || value === 0n || value === "0" || value === "false";
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  return undefined;
}

function deserializeRecordFields(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    out[k] = deserializeAxObject(v);
  }
  return out;
}

export function deserializeAxObject(raw: unknown): unknown {
  if (
    raw === null ||
    raw === undefined ||
    typeof raw === "boolean" ||
    typeof raw === "number" ||
    typeof raw === "bigint" ||
    typeof raw === "string" ||
    raw instanceof Uint8Array ||
    raw instanceof Date
  ) {
    return raw;
  }

  if (Array.isArray(raw)) {
    return raw.map((item) => deserializeAxObject(item));
  }

  if (!isRecord(raw)) {
    return raw;
  }

  const objectType = asString(raw.ObjectType);
  if (objectType !== undefined && "Value" in raw) {
    const inner = deserializeAxObject(raw.Value);
    if (objectType === "passthrough") {
      return inner;
    }

    const innerRecord = isRecord(inner) ? inner : {};

    if (objectType === "AXAuditElement_v1") {
      const element: AxAuditElement = {
        objectType: "AXAuditElement_v1",
        platformElement:
          innerRecord.PlatformElementValue_v1 instanceof Uint8Array
            ? innerRecord.PlatformElementValue_v1
            : undefined,
        accessibilityIdentifier: asString(
          innerRecord.AccessibilityIdentifierValue_v1 ?? innerRecord.AccessibilityIdentifier_v1,
        ),
        raw: innerRecord,
      };
      return element;
    }

    if (objectType === "AXAuditElementAttribute_v1") {
      const inlineValue =
        "Value_v1" in innerRecord
          ? innerRecord.Value_v1
          : "AttributeValue_v1" in innerRecord
            ? innerRecord.AttributeValue_v1
            : "Value" in innerRecord
              ? innerRecord.Value
              : undefined;
      const attr: AxElementAttribute = {
        objectType: "AXAuditElementAttribute_v1",
        attributeName: asString(innerRecord.AttributeNameValue_v1) ?? "",
        humanReadableName: asString(innerRecord.HumanReadableNameValue_v1),
        value: inlineValue,
        performsAction: asBoolean(innerRecord.PerformsActionValue_v1),
        settable: asBoolean(innerRecord.SettableValue_v1),
        valueType: asNumber(innerRecord.ValueTypeValue_v1),
        raw: innerRecord,
      };
      return attr;
    }

    if (objectType === "AXAuditInspectorSection_v1") {
      const rawAttrs = Array.isArray(innerRecord.ElementAttributesValue_v1)
        ? innerRecord.ElementAttributesValue_v1
        : [];
      const attributes: AxElementAttribute[] = [];
      for (const item of rawAttrs) {
        if (isRecord(item) && item.objectType === "AXAuditElementAttribute_v1") {
          attributes.push(item as AxElementAttribute);
        }
      }
      const section: AxInspectorSection = {
        objectType: "AXAuditInspectorSection_v1",
        identifier: asString(innerRecord.IdentifierValue_v1) ?? "",
        title: asString(innerRecord.TitleValue_v1) ?? "",
        attributes,
        raw: innerRecord,
      };
      return section;
    }

    if (objectType === "AXAuditNode_v1") {
      const rawElement = innerRecord.AuditElementValue_v1 ?? innerRecord.ElementValue_v1;
      const element =
        isRecord(rawElement) && rawElement.objectType === "AXAuditElement_v1"
          ? (rawElement as AxAuditElement)
          : undefined;
      const rawChildren = Array.isArray(innerRecord.ChildrenValue_v1)
        ? innerRecord.ChildrenValue_v1
        : [];
      const children: AxAuditNode[] = [];
      for (const child of rawChildren) {
        if (isRecord(child) && child.objectType === "AXAuditNode_v1") {
          children.push(child as AxAuditNode);
        }
      }
      const node: AxAuditNode = {
        objectType: "AXAuditNode_v1",
        element,
        humanReadableDescription: asString(innerRecord.HumanReadableDescriptionValue_v1),
        humanReadableRoleDescription: asString(innerRecord.HumanReadableRoleDescriptionValue_v1),
        children,
        raw: innerRecord,
      };
      return node;
    }

    if (objectType === "AXAuditInspectorFocus_v1") {
      const rawElement = innerRecord.ElementValue_v1;
      const element =
        isRecord(rawElement) && rawElement.objectType === "AXAuditElement_v1"
          ? (rawElement as AxAuditElement)
          : undefined;
      const rawSections = Array.isArray(innerRecord.InspectorSectionsValue_v1)
        ? innerRecord.InspectorSectionsValue_v1
        : [];
      const sections: AxInspectorSection[] = [];
      for (const section of rawSections) {
        if (isRecord(section) && section.objectType === "AXAuditInspectorSection_v1") {
          sections.push(section as AxInspectorSection);
        }
      }
      const focus: AxInspectorFocus = {
        objectType: "AXAuditInspectorFocus_v1",
        captionText: asString(innerRecord.CaptionTextValue_v1),
        spokenDescription: asString(innerRecord.SpokenDescriptionValue_v1),
        element,
        sections,
        raw: innerRecord,
      };
      return focus;
    }

    if (isRecord(inner)) {
      return { objectType, ...inner };
    }
    return inner;
  }

  return deserializeRecordFields(raw);
}

const AX_RECT_PATTERN =
  /\{\s*\{\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*\}\s*,\s*\{\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*\}\s*\}/;

function buildValidRect(x: number, y: number, width: number, height: number): AxRect | undefined {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width < 0 ||
    height < 0
  ) {
    return undefined;
  }
  return { x, y, width, height };
}

export function parseAxRect(raw: unknown): AxRect | undefined {
  const value = deserializeAxObject(raw);
  if (typeof value === "string") {
    const match = AX_RECT_PATTERN.exec(value);
    if (!match) return undefined;
    return buildValidRect(Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4]));
  }

  if (isRecord(value)) {
    if (typeof value["NS.rectval"] === "string") {
      return parseAxRect(value["NS.rectval"]);
    }
    if ("rect" in value) {
      return parseAxRect(value.rect);
    }

    const x = asNumber(value.x ?? value.X);
    const y = asNumber(value.y ?? value.Y);
    const width = asNumber(value.width ?? value.Width ?? value.w);
    const height = asNumber(value.height ?? value.Height ?? value.h);
    if (x !== undefined && y !== undefined && width !== undefined && height !== undefined) {
      return buildValidRect(x, y, width, height);
    }

    const origin = value.origin ?? value.Origin;
    const size = value.size ?? value.Size;
    if (isRecord(origin) && isRecord(size)) {
      const ox = asNumber(origin.x ?? origin.X);
      const oy = asNumber(origin.y ?? origin.Y);
      const sw = asNumber(size.width ?? size.Width ?? size.w);
      const sh = asNumber(size.height ?? size.Height ?? size.h);
      if (ox !== undefined && oy !== undefined && sw !== undefined && sh !== undefined) {
        return buildValidRect(ox, oy, sw, sh);
      }
    }
  }

  return undefined;
}

const UI_ACCESSIBILITY_TRAIT_BITS: readonly (readonly [bigint, string])[] = [
  [1n << 0n, "Button"],
  [1n << 1n, "Link"],
  [1n << 2n, "Image"],
  [1n << 3n, "Selected"],
  [1n << 4n, "PlaysSound"],
  [1n << 5n, "KeyboardKey"],
  [1n << 6n, "StaticText"],
  [1n << 7n, "SummaryElement"],
  [1n << 8n, "NotEnabled"],
  [1n << 9n, "UpdatesFrequently"],
  [1n << 10n, "SearchField"],
  [1n << 11n, "StartsMediaSession"],
  [1n << 12n, "Adjustable"],
  [1n << 13n, "AllowsDirectInteraction"],
  [1n << 14n, "CausesPageTurn"],
  [1n << 15n, "Tab"],
  [1n << 16n, "Header"],
];

const CLICKABLE_TRAIT_NAMES = new Set([
  "button",
  "backbutton",
  "link",
  "searchfield",
  "keyboardkey",
  "adjustable",
  "tab",
  "tabbar",
  "selected",
  "allowsdirectinteraction",
  "switch",
  "switchbutton",
  "toggle",
  "textfield",
  "securetextfield",
  "textview",
]);

const EDITABLE_TRAIT_NAMES = new Set([
  "textfield",
  "securetextfield",
  "searchfield",
  "textview",
  "textarea",
]);

const CAPTION_ROLE_SUFFIXES: readonly (readonly [RegExp, string])[] = [
  [/,\s*Secure text field\.?\s*$/i, "SecureTextField"],
  [/,\s*Search field\.?\s*$/i, "SearchField"],
  [/,\s*Text field\.?\s*$/i, "TextField"],
  [/,\s*Text view\.?\s*$/i, "TextView"],
  [/,\s*Switch button\.?\s*$/i, "Switch"],
  [/,\s*Back button\.?\s*$/i, "Button"],
  [/,\s*Keyboard key\.?\s*$/i, "KeyboardKey"],
  [/,\s*Adjustable\.?\s*$/i, "Adjustable"],
  [/,\s*Heading\.?\s*$/i, "Heading"],
  [/,\s*Header\.?\s*$/i, "Header"],
  [/,\s*Button\.?\s*$/i, "Button"],
  [/,\s*Link\.?\s*$/i, "Link"],
  [/,\s*Tab\.?\s*$/i, "Tab"],
];

function parseCaptionRoleSuffix(caption: string): { cleanedText: string; inferredRole?: string } {
  for (const [pattern, role] of CAPTION_ROLE_SUFFIXES) {
    const match = pattern.exec(caption);
    if (match && match.index > 0) {
      const stripped = caption.slice(0, match.index).trim();
      if (stripped.length > 0) {
        return { cleanedText: stripped, inferredRole: role };
      }
    }
  }
  return { cleanedText: caption };
}

function normalizeToken(value: string): string {
  return value
    .replace(/^(?:XCUIElementType|UIAccessibilityTrait|AXTrait|AX)/i, "")
    .replace(/[\s_-]+/g, "")
    .toLowerCase();
}

function parseTraitsList(raw: unknown): string[] {
  const value = deserializeAxObject(raw);
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed) out.push(trimmed);
      }
    }
    return out;
  }
  if (typeof value === "string") {
    return value
      .split(/[,;\n]+/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0 && part.toLowerCase() !== "none");
  }
  if (typeof value === "number" || typeof value === "bigint") {
    const bits = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
    if (bits <= 0n) return [];
    const out: string[] = [];
    for (const [mask, name] of UI_ACCESSIBILITY_TRAIT_BITS) {
      if ((bits & mask) !== 0n) out.push(name);
    }
    return out;
  }
  return [];
}

function normalizeAttrKey(name: string): string {
  return name
    .replace(/^AX/i, "")
    .replace(/[\s_-]+/g, "")
    .toLowerCase();
}

function valueToText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  return "";
}

function computeInteractionFlags(params: {
  traits: readonly string[];
  role?: string;
  hasSettable: boolean;
  hasAction: boolean;
  enabledRaw?: unknown;
}): { clickable: boolean; editable: boolean } {
  const normalizedTraits = params.traits.map(normalizeToken);
  const normalizedRole = params.role ? normalizeToken(params.role) : "";

  const editable =
    params.hasSettable ||
    EDITABLE_TRAIT_NAMES.has(normalizedRole) ||
    normalizedTraits.some((trait) => EDITABLE_TRAIT_NAMES.has(trait));

  const disabled =
    (params.enabledRaw !== undefined && asExplicitDisabled(params.enabledRaw)) ||
    normalizedTraits.includes("notenabled");

  const traitClickable =
    CLICKABLE_TRAIT_NAMES.has(normalizedRole) ||
    normalizedTraits.some((trait) => CLICKABLE_TRAIT_NAMES.has(trait));

  const clickable = !disabled && (traitClickable || editable || params.hasAction);

  return { clickable, editable };
}

type FocusSectionContext = {
  element: IosAxElement;
  attributeNames: Map<string, string>;
  hasSettable: boolean;
  hasAction: boolean;
  enabledRaw?: unknown;
  role?: string;
  rawValue: string;
  spokenDescription: string;
};

function parseFocusWithContext(focus: unknown): FocusSectionContext | undefined {
  const unwrapped = deserializeAxObject(focus);
  if (!isRecord(unwrapped)) return undefined;

  let captionText: string | undefined;
  let spokenDescription: string | undefined;
  let elementObj: AxAuditElement | undefined;
  let sections: AxInspectorSection[] = [];
  let extraRaw: Record<string, unknown> = unwrapped;

  if (unwrapped.objectType === "AXAuditInspectorFocus_v1") {
    const typed = unwrapped as AxInspectorFocus;
    captionText = typed.captionText;
    spokenDescription = typed.spokenDescription;
    elementObj = typed.element;
    sections = typed.sections;
    extraRaw = typed.raw;
  } else {
    captionText = asString(unwrapped.CaptionTextValue_v1 ?? unwrapped.captionText);
    spokenDescription = asString(
      unwrapped.SpokenDescriptionValue_v1 ?? unwrapped.spokenDescription,
    );
    const rawEl = unwrapped.ElementValue_v1 ?? unwrapped.element;
    if (isRecord(rawEl)) {
      if (rawEl.objectType === "AXAuditElement_v1") {
        elementObj = rawEl as AxAuditElement;
      } else {
        elementObj = {
          objectType: "AXAuditElement_v1",
          platformElement:
            rawEl.PlatformElementValue_v1 instanceof Uint8Array
              ? rawEl.PlatformElementValue_v1
              : rawEl.platformElement instanceof Uint8Array
                ? rawEl.platformElement
                : undefined,
          accessibilityIdentifier: asString(
            rawEl.AccessibilityIdentifierValue_v1 ??
              rawEl.AccessibilityIdentifier_v1 ??
              rawEl.accessibilityIdentifier,
          ),
          raw: rawEl,
        };
      }
    }
    const rawSections = unwrapped.InspectorSectionsValue_v1 ?? unwrapped.sections;
    if (Array.isArray(rawSections)) {
      for (const item of rawSections) {
        if (isRecord(item) && item.objectType === "AXAuditInspectorSection_v1") {
          sections.push(item as AxInspectorSection);
        }
      }
    }
  }

  const attrValues = new Map<string, unknown>();
  const attributeNames = new Map<string, string>();
  let hasSettable = false;
  let hasAction = false;

  for (const [k, v] of Object.entries(extraRaw)) {
    const norm = normalizeAttrKey(k);
    if (
      norm === "frame" ||
      norm === "label" ||
      norm === "identifier" ||
      norm === "value" ||
      norm === "traits" ||
      norm === "enabled" ||
      norm === "focused" ||
      norm === "role"
    ) {
      attrValues.set(norm, v);
    }
  }

  for (const section of sections) {
    for (const attr of section.attributes) {
      if (attr.settable) hasSettable = true;
      if (attr.performsAction) hasAction = true;
      const norm = normalizeAttrKey(attr.attributeName || attr.humanReadableName || "");
      if (norm) {
        if (attr.attributeName) {
          attributeNames.set(norm, attr.attributeName);
        }
        if (attr.value !== undefined) {
          attrValues.set(norm, attr.value);
        }
      }
    }
  }

  const frame = parseAxRect(attrValues.get("frame"));
  const id =
    valueToText(attrValues.get("identifier")).trim() ||
    elementObj?.accessibilityIdentifier?.trim() ||
    asString(elementObj?.raw?.AccessibilityIdentifier_v1)?.trim() ||
    asString(elementObj?.raw?.AccessibilityIdentifierValue_v1)?.trim() ||
    "";
  const parsedCaption = captionText ? parseCaptionRoleSuffix(captionText) : undefined;
  const labelAttr = valueToText(attrValues.get("label"));
  const rawLabel = labelAttr || captionText || "";
  const cleanLabel = labelAttr || parsedCaption?.cleanedText || "";
  const rawValue = valueToText(attrValues.get("value"));
  const spoken = spokenDescription || "";
  const traits = parseTraitsList(attrValues.get("traits"));
  const role = asString(attrValues.get("role")) ?? parsedCaption?.inferredRole;
  const enabledRaw = attrValues.get("enabled");
  const focused = asBoolean(attrValues.get("focused"));

  const { clickable, editable } = computeInteractionFlags({
    traits,
    role,
    hasSettable,
    hasAction,
    enabledRaw,
  });

  const text = editable ? rawValue || cleanLabel || spoken : cleanLabel || rawValue || spoken;
  const desc = spoken && spoken !== text ? spoken : rawLabel && rawLabel !== text ? rawLabel : "";
  const center: [number, number] = frame
    ? [Math.floor(frame.x + frame.width / 2), Math.floor(frame.y + frame.height / 2)]
    : [0, 0];

  const platformElement = elementObj?.platformElement;
  if (!platformElement && !text && !desc && !id && !frame) {
    return undefined;
  }

  const element: IosAxElement = {
    text,
    desc,
    id,
    center,
    clickable,
    focused,
    rawLabel,
    editable,
    ...(platformElement ? { platformElement } : {}),
    ...(frame ? { frame } : {}),
    ...(traits.length > 0 ? { traits } : {}),
  };

  return {
    element,
    attributeNames,
    hasSettable,
    hasAction,
    enabledRaw,
    role,
    rawValue,
    spokenDescription: spoken,
  };
}

export function parseAxFocusToElement(focus: unknown): IosAxElement | undefined {
  return parseFocusWithContext(focus)?.element;
}

function makePassthroughEnvelope(value: unknown): Record<string, unknown> {
  return {
    ObjectType: "passthrough",
    Value: value,
  };
}

function makeAxElementEnvelope(platformElement: Uint8Array): Record<string, unknown> {
  return {
    ObjectType: "AXAuditElement_v1",
    Value: {
      PlatformElementValue_v1: platformElement,
    },
  };
}

function makeAxAttributeEnvelope(
  attributeName: string,
  extras?: { settable?: boolean; performsAction?: boolean },
): Record<string, unknown> {
  const value: Record<string, unknown> = {
    AttributeNameValue_v1: attributeName,
  };
  if (extras?.settable) value.SettableValue_v1 = 1;
  if (extras?.performsAction) value.PerformsActionValue_v1 = 1;
  return {
    ObjectType: "AXAuditElementAttribute_v1",
    Value: value,
  };
}

function formatDtxError(object: unknown): string {
  if (typeof object === "string") return object;
  if (isRecord(object)) {
    const domain = asString(object.NSDomain);
    const code = asNumber(object.NSCode);
    const userInfo = isRecord(object.NSUserInfo) ? object.NSUserInfo : undefined;
    const desc =
      asString(userInfo?.NSLocalizedDescription) ??
      asString(userInfo?.NSDebugDescription) ??
      asString(object.localizedDescription);
    const parts: string[] = [];
    if (domain) parts.push(domain);
    if (code !== undefined) parts.push(`code=${code}`);
    if (desc) parts.push(desc);
    if (parts.length > 0) return `DTX error (${parts.join(", ")})`;
  }
  return "DTX remote call returned an error.";
}

function extractAppFromRecord(
  record: Record<string, unknown>,
  targetPid?: number,
): { app?: string; pid?: number; frontmost?: boolean } {
  const pid = asNumber(
    record.pid ?? record.PID ?? record.frontmostAppPid ?? record.processIdentifier,
  );
  const app =
    asString(record.bundleIdentifier) ??
    asString(record.BundleIdentifier) ??
    asString(record.bundleId) ??
    asString(record.bundleID) ??
    asString(record.displayName) ??
    asString(record.name) ??
    asString(record.processName);
  const frontmost =
    asBoolean(record.frontmost ?? record.isFrontmost ?? record.active) ||
    (targetPid !== undefined && pid !== undefined && pid === targetPid);
  return { app, pid, frontmost };
}

function extractFrontmostApp(raw: unknown, targetPid?: number): string | null {
  const value = deserializeAxObject(raw);
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 && !/^\d+$/.test(trimmed) ? trimmed : null;
  }
  if (Array.isArray(value)) {
    let fallback: string | null = null;
    for (const item of value) {
      if (typeof item === "string" && item.trim()) {
        if (!fallback) fallback = item.trim();
        continue;
      }
      if (isRecord(item)) {
        const parsed = extractAppFromRecord(item, targetPid);
        if (parsed.app) {
          if (parsed.frontmost) return parsed.app;
          if (!fallback) fallback = parsed.app;
        }
      }
    }
    return fallback;
  }
  if (isRecord(value)) {
    const direct = extractAppFromRecord(value, targetPid);
    if (direct.app) return direct.app;
    if (targetPid !== undefined && String(targetPid) in value) {
      const matched = extractFrontmostApp(value[String(targetPid)], targetPid);
      if (matched) return matched;
    }
    for (const entry of Object.values(value)) {
      const candidate = extractFrontmostApp(entry, targetPid);
      if (candidate) return candidate;
    }
  }
  return null;
}

type PendingWaiter<T> = {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
};

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" ? reason : "Operation aborted.");
  err.name = "AbortError";
  return err;
}

function encodeLengthPrefixedPlist(xml: string): Uint8Array {
  const body = textEncoder.encode(xml);
  const frame = new Uint8Array(4 + body.byteLength);
  viewOf(frame).setUint32(0, body.byteLength, false);
  frame.set(body, 4);
  return frame;
}

export async function connectAxAudit(
  host: string,
  port: number,
  options?: ConnectAxAuditOptions,
): Promise<AxAuditSession> {
  const connectTimeoutMs = options?.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const connectSignal = options?.signal;
  const useRsdCheckin = options?.rsdCheckin !== false;
  if (connectSignal?.aborted) {
    throw createAbortError(connectSignal);
  }

  const deadline = Date.now() + connectTimeoutMs;
  const connected = await new Promise<{ socket: Socket; takeEarlyData: () => Uint8Array[] }>(
    (resolveSocket, rejectSocket) => {
      const sock = createConnection({ host, port });
      sock.setNoDelay(true);
      let settled = false;

      const earlyChunks: Uint8Array[] = [];
      const onEarlyData = (chunk: Buffer) => {
        if (chunk.byteLength > 0) earlyChunks.push(new Uint8Array(chunk));
      };
      const onIdleError = () => {};
      sock.on("data", onEarlyData);

      const cleanup = () => {
        clearTimeout(timer);
        sock.off("connect", onConnect);
        sock.off("error", onError);
        connectSignal?.removeEventListener("abort", onAbort);
      };

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        sock.off("data", onEarlyData);
        sock.destroy();
        rejectSocket(error);
      };

      const onConnect = () => {
        if (settled) return;
        settled = true;
        cleanup();
        sock.on("error", onIdleError);
        let detached = false;
        resolveSocket({
          socket: sock,
          takeEarlyData: () => {
            if (detached) return [];
            detached = true;
            sock.off("data", onEarlyData);
            sock.off("error", onIdleError);
            return earlyChunks.splice(0);
          },
        });
      };

      const onError = (error: Error) => fail(error);
      const onAbort = () => fail(createAbortError(connectSignal));
      const timer = setTimeout(
        () => fail(new Error(`Timed out connecting to AXAuditDaemon at ${host}:${port}.`)),
        connectTimeoutMs,
      );

      sock.once("connect", onConnect);
      sock.once("error", onError);
      connectSignal?.addEventListener("abort", onAbort, { once: true });
    },
  );
  const { socket } = connected;

  let open = true;
  let nextIdentifier = 1;
  let lastFrontmostApp: string | null = null;
  let lastFrontmostPid: number | undefined;
  let cleanupSent = false;

  const reader = new DtxFrameReader();
  const pendingReplies = new Map<number, PendingWaiter<DtxDecodedMessage>>();
  const focusQueue: unknown[] = [];
  const focusWaiters: PendingWaiter<unknown>[] = [];
  let rsdWaiter: PendingWaiter<void> | undefined;
  let rsdComplete = !useRsdCheckin;
  let rsdPlistsRead = 0;
  let rsdBuffer: Uint8Array = new Uint8Array(0);
  let handshakeWaiter: PendingWaiter<void> | undefined;
  let handshakeComplete = false;

  const rejectAll = (error: Error) => {
    if (rsdWaiter) {
      const waiter = rsdWaiter;
      rsdWaiter = undefined;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.cleanupAbort?.();
      waiter.reject(error);
    }
    if (handshakeWaiter) {
      const waiter = handshakeWaiter;
      handshakeWaiter = undefined;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.cleanupAbort?.();
      waiter.reject(error);
    }
    for (const [id, waiter] of pendingReplies) {
      pendingReplies.delete(id);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.cleanupAbort?.();
      waiter.reject(error);
    }
    while (focusWaiters.length > 0) {
      const waiter = focusWaiters.shift();
      if (!waiter) break;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.cleanupAbort?.();
      waiter.reject(error);
    }
  };

  const closeWithError = (error: Error) => {
    if (!open) return;
    open = false;
    reader.clear();
    socket.destroy();
    rejectAll(error);
  };

  const sendRaw = (frame: Uint8Array) => {
    if (!open) {
      throw new Error("AXAuditDaemon session is closed.");
    }
    socket.write(frame);
  };

  const sendOkAck = (msg: DtxDecodedMessage) => {
    if (!open) return;
    const ack = encodeDtxMessage({
      identifier: msg.identifier,
      conversationIndex: msg.conversationIndex + 1,
      channelCode: msg.channelCode,
      expectsReply: false,
      msgType: DTX_MSG_OK,
    });
    socket.write(ack);
  };

  const sendObjectReply = (msg: DtxDecodedMessage, value: unknown) => {
    if (!open) return;
    const reply = encodeDtxMessage({
      identifier: msg.identifier,
      conversationIndex: msg.conversationIndex + 1,
      channelCode: msg.channelCode,
      expectsReply: false,
      msgType: DTX_MSG_OBJECT,
      object: value,
    });
    socket.write(reply);
  };

  const deliverFocus = (rawFocus: unknown) => {
    const waiter = focusWaiters.shift();
    if (waiter) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.cleanupAbort?.();
      waiter.resolve(rawFocus);
      return;
    }
    focusQueue.push(rawFocus);
    if (focusQueue.length > 64) {
      focusQueue.shift();
    }
  };

  const updateFrontmostFromArgs = (args: readonly unknown[]) => {
    for (const arg of args) {
      const unwrapped = deserializeAxObject(arg);
      if (typeof unwrapped === "number" && Number.isInteger(unwrapped) && unwrapped > 0) {
        lastFrontmostPid = unwrapped;
      } else if (typeof unwrapped === "bigint" && unwrapped > 0n) {
        lastFrontmostPid = Number(unwrapped);
      } else if (isRecord(unwrapped)) {
        const parsed = extractAppFromRecord(unwrapped, lastFrontmostPid);
        if (parsed.pid !== undefined) lastFrontmostPid = parsed.pid;
        if (parsed.app) lastFrontmostApp = parsed.app;
      } else if (typeof unwrapped === "string") {
        const trimmed = unwrapped.trim();
        if (trimmed && !/^\d+$/.test(trimmed)) {
          lastFrontmostApp = trimmed;
        }
      }
    }
  };

  const handleMessage = (msg: DtxDecodedMessage) => {
    if (msg.conversationIndex >= 1) {
      const pending = pendingReplies.get(msg.identifier);
      if (pending) {
        pendingReplies.delete(msg.identifier);
        if (pending.timer) clearTimeout(pending.timer);
        pending.cleanupAbort?.();
        if (msg.msgType === DTX_MSG_ERROR) {
          pending.reject(new Error(formatDtxError(msg.object)));
        } else {
          pending.resolve(msg);
        }
        return;
      }
    }

    if (msg.msgType === DTX_MSG_DISPATCH) {
      const selector = msg.selector ?? "";
      if (msg.expectsReply) {
        if (selector === "hostApiVersion") {
          sendObjectReply(msg, HOST_API_VERSION);
        } else {
          sendOkAck(msg);
        }
      }
      if (selector === "_notifyOfPublishedCapabilities:") {
        handshakeComplete = true;
        if (handshakeWaiter) {
          const waiter = handshakeWaiter;
          handshakeWaiter = undefined;
          if (waiter.timer) clearTimeout(waiter.timer);
          waiter.cleanupAbort?.();
          waiter.resolve();
        }
        return;
      }
      if (
        selector === "hostInspectorCurrentElementChanged:" ||
        selector === "deviceInspectorFocus:"
      ) {
        deliverFocus(msg.auxValues[0]);
        return;
      }
      if (
        selector === "deviceFrontmostAppPidDidUpdate:frontmostAppPid:" ||
        selector === "hostAppStateChanged:info:"
      ) {
        updateFrontmostFromArgs(msg.auxValues);
        return;
      }
    }
  };

  const processDtxBytes = (bytes: Uint8Array) => {
    if (!open || bytes.byteLength === 0) return;
    const messages = reader.push(bytes);
    for (const msg of messages) {
      handleMessage(msg);
    }
  };

  const processIncomingBytes = (bytes: Uint8Array) => {
    if (!open || bytes.byteLength === 0) return;
    if (!rsdComplete) {
      rsdBuffer = rsdBuffer.byteLength === 0 ? bytes.slice() : concatBytes([rsdBuffer, bytes]);
      while (rsdPlistsRead < 2 && rsdBuffer.byteLength >= 4) {
        const length = viewOf(rsdBuffer).getUint32(0, false);
        if (length === 0 || length > MAX_RSD_PLIST_BYTES) {
          throw new Error(`Invalid RSDCheckin plist length: ${length}.`);
        }
        if (rsdBuffer.byteLength < 4 + length) return;
        const xml = textDecoder.decode(rsdBuffer.subarray(4, 4 + length));
        rsdBuffer = rsdBuffer.subarray(4 + length);
        rsdPlistsRead += 1;
        if (xml.includes("<key>Error</key>")) {
          const match = /<key>Error<\/key>\s*<string>([^<]*)<\/string>/.exec(xml);
          const detail = match?.[1]?.trim() || "unknown error";
          throw new Error(`RSDCheckin failed: ${detail}.`);
        }
      }
      if (rsdPlistsRead < 2) return;
      rsdComplete = true;
      const trailing = rsdBuffer.byteLength > 0 ? rsdBuffer.slice() : new Uint8Array(0);
      rsdBuffer = new Uint8Array(0);
      if (rsdWaiter) {
        const waiter = rsdWaiter;
        rsdWaiter = undefined;
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.cleanupAbort?.();
        waiter.resolve();
      }
      if (trailing.byteLength > 0) {
        processDtxBytes(trailing);
      }
      return;
    }
    processDtxBytes(bytes);
  };

  const earlyChunks = connected.takeEarlyData();

  socket.on("data", (chunk: Buffer) => {
    if (!open) return;
    try {
      processIncomingBytes(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    } catch (error) {
      closeWithError(error instanceof Error ? error : new Error(String(error)));
    }
  });

  socket.on("error", (error: Error) => {
    closeWithError(error);
  });

  socket.on("close", () => {
    closeWithError(new Error("AXAuditDaemon connection closed."));
  });

  const dispatchNoReply = (selector: string, args: readonly unknown[] = []) => {
    const id = nextIdentifier++;
    sendRaw(encodeDtxDispatch(id, 0, selector, args, false));
  };

  const dispatchWithReply = (
    selector: string,
    args: readonly unknown[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<DtxDecodedMessage> => {
    if (!open) {
      return Promise.reject(new Error("AXAuditDaemon session is closed."));
    }
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }
    const id = nextIdentifier++;
    return new Promise<DtxDecodedMessage>((resolveReply, rejectReply) => {
      const waiter: PendingWaiter<DtxDecodedMessage> = {
        resolve: resolveReply,
        reject: rejectReply,
      };
      waiter.timer = setTimeout(
        () => {
          pendingReplies.delete(id);
          waiter.cleanupAbort?.();
          rejectReply(new Error(`Timed out waiting for DTX reply to ${selector}.`));
        },
        Math.max(1, timeoutMs),
      );

      if (signal) {
        const onAbort = () => {
          pendingReplies.delete(id);
          if (waiter.timer) clearTimeout(waiter.timer);
          rejectReply(createAbortError(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }

      pendingReplies.set(id, waiter);
      try {
        sendRaw(encodeDtxDispatch(id, 0, selector, args, true));
      } catch (error) {
        pendingReplies.delete(id);
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.cleanupAbort?.();
        rejectReply(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  const waitForNextFocus = (timeoutMs: number, signal?: AbortSignal): Promise<unknown> => {
    if (focusQueue.length > 0) {
      return Promise.resolve(focusQueue.shift());
    }
    if (!open) {
      return Promise.reject(new Error("AXAuditDaemon session is closed."));
    }
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }
    return new Promise<unknown>((resolveFocus, rejectFocus) => {
      const waiter: PendingWaiter<unknown> = {
        resolve: resolveFocus,
        reject: rejectFocus,
      };
      const removeWaiter = () => {
        const idx = focusWaiters.indexOf(waiter);
        if (idx >= 0) focusWaiters.splice(idx, 1);
      };
      waiter.timer = setTimeout(
        () => {
          removeWaiter();
          waiter.cleanupAbort?.();
          resolveFocus(undefined);
        },
        Math.max(1, timeoutMs),
      );

      if (signal) {
        const onAbort = () => {
          removeWaiter();
          if (waiter.timer) clearTimeout(waiter.timer);
          rejectFocus(createAbortError(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }

      focusWaiters.push(waiter);
    });
  };

  try {
    if (earlyChunks.length > 0) {
      processIncomingBytes(concatBytes(earlyChunks));
    }

    if (useRsdCheckin && !rsdComplete) {
      const rsdRemaining = Math.max(1, deadline - Date.now());
      const rsdPromise = new Promise<void>((resolveRsd, rejectRsd) => {
        if (rsdComplete) {
          resolveRsd();
          return;
        }
        const waiter: PendingWaiter<void> = {
          resolve: resolveRsd,
          reject: rejectRsd,
        };
        waiter.timer = setTimeout(() => {
          rsdWaiter = undefined;
          waiter.cleanupAbort?.();
          rejectRsd(new Error("Timed out waiting for RSDCheckin response."));
        }, rsdRemaining);
        if (connectSignal) {
          const onAbort = () => {
            rsdWaiter = undefined;
            if (waiter.timer) clearTimeout(waiter.timer);
            rejectRsd(createAbortError(connectSignal));
          };
          connectSignal.addEventListener("abort", onAbort, { once: true });
          waiter.cleanupAbort = () => connectSignal.removeEventListener("abort", onAbort);
        }
        rsdWaiter = waiter;
      });
      sendRaw(encodeLengthPrefixedPlist(RSD_CHECKIN_XML));
      await rsdPromise;
    }

    const handshakeRemaining = Math.max(1, deadline - Date.now());
    const handshakePromise = new Promise<void>((resolveHandshake, rejectHandshake) => {
      if (handshakeComplete) {
        resolveHandshake();
        return;
      }
      const waiter: PendingWaiter<void> = {
        resolve: resolveHandshake,
        reject: rejectHandshake,
      };
      waiter.timer = setTimeout(() => {
        handshakeWaiter = undefined;
        waiter.cleanupAbort?.();
        rejectHandshake(new Error("Timed out waiting for DTX capabilities handshake."));
      }, handshakeRemaining);
      if (connectSignal) {
        const onAbort = () => {
          handshakeWaiter = undefined;
          if (waiter.timer) clearTimeout(waiter.timer);
          rejectHandshake(createAbortError(connectSignal));
        };
        connectSignal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanupAbort = () => connectSignal.removeEventListener("abort", onAbort);
      }
      handshakeWaiter = waiter;
    });
    await handshakePromise;
  } catch (error) {
    closeWithError(error instanceof Error ? error : new Error(String(error)));
    throw error;
  }

  const queryElementAttribute = async (
    platformElement: Uint8Array,
    attributeName: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const reply = await dispatchWithReply(
      "deviceElement:valueForAttribute:",
      [makeAxElementEnvelope(platformElement), makeAxAttributeEnvelope(attributeName)],
      timeoutMs,
      signal,
    );
    return deserializeAxObject(reply.object);
  };

  const resolveFrontmostApp = async (
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<string | null> => {
    if (lastFrontmostApp) return lastFrontmostApp;
    if (!open) return null;
    try {
      const reply = await dispatchWithReply("deviceRunningApplications", [], timeoutMs, signal);
      const found = extractFrontmostApp(reply.object, lastFrontmostPid);
      if (found) {
        lastFrontmostApp = found;
        return found;
      }
      return lastFrontmostApp;
    } catch {
      return lastFrontmostApp;
    }
  };

  const session: AxAuditSession = {
    get isOpen() {
      return open;
    },

    async snapshot(snapshotOptions?: AxSnapshotOptions): Promise<IosAxSnapshot> {
      if (!open) {
        throw new Error("AXAuditDaemon session is closed.");
      }
      const maxElements = snapshotOptions?.maxElements ?? DEFAULT_SNAPSHOT_MAX_ELEMENTS;
      const stepTimeoutMs = snapshotOptions?.stepTimeoutMs ?? DEFAULT_SNAPSHOT_STEP_TIMEOUT_MS;
      const totalTimeoutMs = snapshotOptions?.totalTimeoutMs ?? DEFAULT_SNAPSHOT_TOTAL_TIMEOUT_MS;
      const fetchMissingAttributes = snapshotOptions?.fetchMissingAttributes ?? false;
      const signal = snapshotOptions?.signal;
      if (signal?.aborted) {
        throw createAbortError(signal);
      }

      const snapshotDeadline = Date.now() + totalTimeoutMs;
      const remainingMs = () => snapshotDeadline - Date.now();

      cleanupSent = false;
      dispatchNoReply("deviceInspectorShowVisuals:", [0]);
      dispatchNoReply("deviceSetAppMonitoringEnabled:", [true]);
      dispatchNoReply("deviceInspectorSetMonitoredEventType:", [0]);

      focusQueue.length = 0;

      const elements: IosAxElement[] = [];
      const seenKeys = new Set<string>();

      try {
        for (let step = 0; step < maxElements; step++) {
          const left = remainingMs();
          if (left <= 0 || !open) break;
          if (signal?.aborted) throw createAbortError(signal);

          dispatchNoReply("deviceInspectorMoveWithOptions:", [
            makePassthroughEnvelope({
              allowNonAX: 0,
              direction: DIRECTION_NEXT,
              includeContainers: 1,
            }),
          ]);

          const rawFocus = await waitForNextFocus(Math.min(stepTimeoutMs, left), signal);
          if (rawFocus === undefined) break;

          const parsed = parseFocusWithContext(rawFocus);
          if (!parsed) continue;

          const { element } = parsed;
          const elementKey =
            element.platformElement && element.platformElement.byteLength > 0
              ? `pe:${toHex(element.platformElement)}`
              : `fb:${element.text}|${element.desc}|${element.id}|${element.center[0]},${element.center[1]}`;

          if (seenKeys.has(elementKey)) {
            break;
          }
          seenKeys.add(elementKey);

          if (
            fetchMissingAttributes &&
            element.platformElement &&
            element.platformElement.byteLength > 0
          ) {
            const pe = element.platformElement;

            if (!element.frame && remainingMs() > 0) {
              try {
                const attrName = parsed.attributeNames.get("frame") ?? "Frame";
                const rawFrame = await queryElementAttribute(
                  pe,
                  attrName,
                  Math.min(stepTimeoutMs, remainingMs()),
                  signal,
                );
                const rect = parseAxRect(rawFrame);
                if (rect) {
                  element.frame = rect;
                  element.center = [
                    Math.floor(rect.x + rect.width / 2),
                    Math.floor(rect.y + rect.height / 2),
                  ];
                }
              } catch {
                if (signal?.aborted) throw createAbortError(signal);
              }
            }

            if (!element.id && remainingMs() > 0) {
              try {
                const attrName = parsed.attributeNames.get("identifier") ?? "Identifier";
                const rawId = await queryElementAttribute(
                  pe,
                  attrName,
                  Math.min(stepTimeoutMs, remainingMs()),
                  signal,
                );
                const idText = valueToText(rawId).trim();
                if (idText) {
                  element.id = idText;
                }
              } catch {
                if (signal?.aborted) throw createAbortError(signal);
              }
            }

            if ((!element.traits || element.traits.length === 0) && remainingMs() > 0) {
              try {
                const attrName = parsed.attributeNames.get("traits") ?? "Traits";
                const rawTraits = await queryElementAttribute(
                  pe,
                  attrName,
                  Math.min(stepTimeoutMs, remainingMs()),
                  signal,
                );
                const traits = parseTraitsList(rawTraits);
                if (traits.length > 0) {
                  element.traits = traits;
                }
              } catch {
                if (signal?.aborted) throw createAbortError(signal);
              }
            }

            const recomputed = computeInteractionFlags({
              traits: element.traits ?? [],
              role: parsed.role,
              hasSettable: parsed.hasSettable,
              hasAction: parsed.hasAction,
              enabledRaw: parsed.enabledRaw,
            });
            element.clickable = recomputed.clickable;
            element.editable = recomputed.editable;
            if (recomputed.editable && parsed.rawValue && element.text !== parsed.rawValue) {
              element.text = parsed.rawValue;
              element.desc =
                parsed.spokenDescription && parsed.spokenDescription !== element.text
                  ? parsed.spokenDescription
                  : element.rawLabel && element.rawLabel !== element.text
                    ? element.rawLabel
                    : "";
            }
          }

          elements.push(element);
        }

        const appLeft = remainingMs();
        const app =
          lastFrontmostApp ??
          (appLeft > 50
            ? await resolveFrontmostApp(Math.min(stepTimeoutMs, appLeft), signal)
            : null);

        return { elements, app };
      } finally {
        if (open) {
          try {
            dispatchNoReply("devicePerformFinalCleanup", []);
            cleanupSent = true;
          } catch {}
        }
      }
    },

    async frontmostApp(timeoutMs = DEFAULT_RPC_TIMEOUT_MS): Promise<string | null> {
      return resolveFrontmostApp(timeoutMs);
    },

    async setElementValue(platformElement: Uint8Array, value: string): Promise<void> {
      await dispatchWithReply(
        "deviceElement:setValue:attribute:",
        [
          makeAxElementEnvelope(platformElement),
          makePassthroughEnvelope(value),
          makeAxAttributeEnvelope("Value", { settable: true }),
        ],
        DEFAULT_RPC_TIMEOUT_MS,
      );
    },

    async performActivate(platformElement: Uint8Array): Promise<void> {
      await dispatchWithReply(
        "deviceElement:performAction:withValue:",
        [
          makeAxElementEnvelope(platformElement),
          makeAxAttributeEnvelope(AX_ACTION_ACTIVATE, { performsAction: true }),
          makePassthroughEnvelope(null),
        ],
        DEFAULT_RPC_TIMEOUT_MS,
      );
    },

    close(): void {
      if (open && !cleanupSent) {
        try {
          dispatchNoReply("devicePerformFinalCleanup", []);
          cleanupSent = true;
        } catch {}
      }
      closeWithError(new Error("AXAuditDaemon session closed."));
    },
  };

  return session;
}
