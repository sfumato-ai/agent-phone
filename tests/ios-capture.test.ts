import { afterEach, beforeEach, expect, test } from "bun:test";
import { constants } from "node:fs";
import { access, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as env from "../src/env";
import * as iosCapture from "../src/ios-capture";
import type { IosCaptureHeader, MirrorPacket } from "../src/types";

const H264_CODEC_ID = 0x68323634;
const PACKET_FLAG_CONFIG = 1n << 63n;
const PACKET_FLAG_KEY_FRAME = 1n << 62n;

type FramePacket = Extract<MirrorPacket, { kind: "frame" }>;

const savedCapture = process.env.AGENT_PHONE_IOS_CAPTURE;
const savedCacheHome = process.env.XDG_CACHE_HOME;
let tempDirectory: string;

function makeCodecHeader(codecId: number, width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(12);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, codecId, false);
  view.setUint32(4, width, false);
  view.setUint32(8, height, false);
  return bytes;
}

function makePacket(ptsAndFlags: bigint, payload: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(12 + payload.byteLength);
  const view = new DataView(bytes.buffer);
  view.setBigUint64(0, ptsAndFlags, false);
  view.setUint32(8, payload.byteLength, false);
  bytes.set(payload, 12);
  return bytes;
}

function concatAll(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged;
}

beforeEach(async () => {
  tempDirectory = await mkdtemp(join(tmpdir(), "agent-phone-ios-capture-"));
  delete process.env.AGENT_PHONE_IOS_CAPTURE;
  process.env.XDG_CACHE_HOME = tempDirectory;
});

afterEach(async () => {
  if (savedCapture === undefined) delete process.env.AGENT_PHONE_IOS_CAPTURE;
  else process.env.AGENT_PHONE_IOS_CAPTURE = savedCapture;
  if (savedCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = savedCacheHome;
  await rm(tempDirectory, { recursive: true, force: true });
});

test("createH264StreamParser parses codec header, config, keyframe, and delta across arbitrary chunk splits", () => {
  const configPayload = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x2a]);
  const keyframePayload = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84]);
  const deltaPayload = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a]);

  const stream = concatAll([
    makeCodecHeader(H264_CODEC_ID, 828, 1792),
    makePacket(PACKET_FLAG_CONFIG | 0n, configPayload),
    makePacket(PACKET_FLAG_KEY_FRAME | 16_667n, keyframePayload),
    makePacket(33_333n, deltaPayload),
  ]);

  for (const chunkSizes of [[1], [5, 7, 3, 11, 2, 100], [stream.byteLength]]) {
    const headers: IosCaptureHeader[] = [];
    const packets: FramePacket[] = [];
    const parse = iosCapture.createH264StreamParser(
      (header) => headers.push(header),
      (packet) => packets.push(packet),
    );

    let offset = 0;
    let sizeIndex = 0;
    while (offset < stream.byteLength) {
      const step = chunkSizes[sizeIndex % chunkSizes.length] ?? 1;
      sizeIndex += 1;
      parse(stream.subarray(offset, Math.min(stream.byteLength, offset + step)));
      offset += step;
    }

    expect(headers).toEqual([{ width: 828, height: 1792 }]);
    expect(packets).toHaveLength(3);

    expect(packets[0]?.config).toBe(true);
    expect(packets[0]?.keyframe).toBe(false);
    expect(packets[0]?.header.byteLength).toBe(12);
    expect(packets[0]?.payload).toEqual(configPayload);

    expect(packets[1]?.config).toBe(false);
    expect(packets[1]?.keyframe).toBe(true);
    expect(packets[1]?.payload).toEqual(keyframePayload);

    expect(packets[2]?.config).toBe(false);
    expect(packets[2]?.keyframe).toBe(false);
    expect(packets[2]?.payload).toEqual(deltaPayload);
  }
});

test("createH264StreamParser rejects invalid codec magic and zero dimensions", () => {
  const parseInvalidMagic = iosCapture.createH264StreamParser(
    () => {},
    () => {},
  );
  expect(() => parseInvalidMagic(makeCodecHeader(0x61763031, 828, 1792))).toThrow(
    /Unexpected H\.264 codec header/,
  );

  const parseZeroHeight = iosCapture.createH264StreamParser(
    () => {},
    () => {},
  );
  expect(() => parseZeroHeight(makeCodecHeader(H264_CODEC_ID, 828, 0))).toThrow(
    /Unexpected H\.264 codec header/,
  );
});

test("createH264StreamParser rejects oversized packet payloads immediately", () => {
  const headers: IosCaptureHeader[] = [];
  const parse = iosCapture.createH264StreamParser(
    (header) => headers.push(header),
    () => {},
  );

  parse(makeCodecHeader(H264_CODEC_ID, 828, 1792));
  expect(headers).toEqual([{ width: 828, height: 1792 }]);

  const oversizedHeader = new Uint8Array(12);
  const view = new DataView(oversizedHeader.buffer);
  view.setBigUint64(0, PACKET_FLAG_KEY_FRAME, false);
  view.setUint32(8, 16 * 1024 * 1024 + 1, false);

  expect(() => parse(oversizedHeader)).toThrow(/exceeds limit/);
});

test("streamH264 returns false when AGENT_PHONE_IOS_CAPTURE=0", async () => {
  expect(env.iosCaptureEnabled()).toBe(true);
  process.env.AGENT_PHONE_IOS_CAPTURE = "0";
  expect(env.iosCaptureEnabled()).toBe(false);

  const controller = new AbortController();
  let sawHeader = false;
  let sawPacket = false;
  const streamed = await iosCapture.streamH264({
    udid: "00008020-0011223344556677",
    signal: controller.signal,
    onHeader: () => {
      sawHeader = true;
    },
    onPacket: () => {
      sawPacket = true;
    },
  });

  expect(streamed).toBe(false);
  expect(sawHeader).toBe(false);
  expect(sawPacket).toBe(false);
});

test("ensureBinary compiles the Swift capture helper with swiftc -O and caches the executable", async () => {
  if (process.platform !== "darwin") return;

  const [firstPath, secondPath] = await Promise.all([
    iosCapture.ensureBinary(),
    iosCapture.ensureBinary(),
  ]);

  expect(firstPath).toBe(secondPath);
  expect(firstPath.startsWith(env.iosCacheRoot())).toBe(true);
  await access(firstPath, constants.X_OK);
  const info = await stat(firstPath);
  expect(info.size).toBeGreaterThan(0);

  const cachedPath = await iosCapture.ensureBinary();
  expect(cachedPath).toBe(firstPath);
}, 30_000);
