import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as env from "../src/env";
import * as iosHid from "../src/ios-hid";
import type { XpcDictionary, XpcValue } from "../src/types";

const HTTP2_PREFACE = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", "ascii");
const FRAME_DATA = 0x00;
const FRAME_HEADERS = 0x01;
const FRAME_SETTINGS = 0x04;
const FRAME_PING = 0x06;
const FRAME_WINDOW_UPDATE = 0x08;
const FLAG_ACK = 0x01;
const FLAG_END_HEADERS = 0x04;

const savedEnv = {
  xdgCache: process.env.XDG_CACHE_HOME,
  iosDirect: process.env.AGENT_PHONE_IOS_DIRECT,
  iosHid: process.env.AGENT_PHONE_IOS_HID,
  tunneldUrl: process.env.AGENT_PHONE_IOS_TUNNELD_URL,
  appiumUrl: process.env.AGENT_PHONE_APPIUM_URL,
};

let cacheDirectory: string;
let tunneldServer: ReturnType<typeof Bun.serve> | undefined;

type ParsedHttp2Frame = {
  type: number;
  flags: number;
  streamId: number;
  payload: Uint8Array;
};

type MockRemoteXpcServer = {
  port: number;
  frames: ParsedHttp2Frame[];
  receivedMessages: Array<{ messageId: bigint; flags: number; payload: XpcDictionary }>;
  pingAcks: Uint8Array[];
  windowUpdates: Array<{ streamId: number; increment: number }>;
  sendPing: (opaque: Uint8Array) => void;
  stop: () => Promise<void>;
};

function buildHttp2Frame(
  type: number,
  flags: number,
  streamId: number,
  payload: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const frame = new Uint8Array(9 + payload.byteLength);
  frame[0] = (payload.byteLength >>> 16) & 0xff;
  frame[1] = (payload.byteLength >>> 8) & 0xff;
  frame[2] = payload.byteLength & 0xff;
  frame[3] = type & 0xff;
  frame[4] = flags & 0xff;
  new DataView(frame.buffer).setUint32(5, streamId & 0x7fffffff, false);
  frame.set(payload, 9);
  return frame;
}

function buildSettingsPayload(entries: readonly (readonly [number, number])[]): Uint8Array {
  const payload = new Uint8Array(entries.length * 6);
  const view = new DataView(payload.buffer);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    view.setUint16(i * 6, entry[0], false);
    view.setUint32(i * 6 + 2, entry[1] >>> 0, false);
  }
  return payload;
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for condition.");
}

async function startMockRemoteXpcServer(options?: {
  onMessage?: (
    message: { messageId: bigint; flags: number; payload: XpcDictionary },
    socket: Socket,
  ) => void;
  sendWindowUpdateBeforeSettings?: boolean;
  sendSettingsOnAccept?: boolean;
}): Promise<MockRemoteXpcServer> {
  const frames: ParsedHttp2Frame[] = [];
  const receivedMessages: Array<{ messageId: bigint; flags: number; payload: XpcDictionary }> = [];
  const pingAcks: Uint8Array[] = [];
  const windowUpdates: Array<{ streamId: number; increment: number }> = [];
  const activeSockets = new Set<Socket>();

  const sendServerPreface = (socket: Socket) => {
    if (options?.sendWindowUpdateBeforeSettings) {
      const updatePayload = new Uint8Array(4);
      new DataView(updatePayload.buffer).setUint32(0, 1_048_576, false);
      socket.write(buildHttp2Frame(FRAME_WINDOW_UPDATE, 0, 0, updatePayload));
    }
    socket.write(
      buildHttp2Frame(
        FRAME_SETTINGS,
        0,
        0,
        buildSettingsPayload([
          [0x03, 100],
          [0x04, 16 * 1024 * 1024],
        ]),
      ),
    );
  };

  const server: Server = createServer((socket) => {
    activeSockets.add(socket);
    socket.on("close", () => activeSockets.delete(socket));

    if (options?.sendSettingsOnAccept) {
      sendServerPreface(socket);
    }

    let prefaceSeen = false;
    let buffer: Buffer = Buffer.alloc(0);

    socket.on("data", (chunk: Buffer) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      if (!prefaceSeen) {
        if (buffer.length < HTTP2_PREFACE.length) return;
        expect(buffer.subarray(0, HTTP2_PREFACE.length).equals(HTTP2_PREFACE)).toBe(true);
        buffer = buffer.subarray(HTTP2_PREFACE.length);
        prefaceSeen = true;

        if (!options?.sendSettingsOnAccept) {
          sendServerPreface(socket);
        }
      }

      while (buffer.length >= 9) {
        const payloadLength = ((buffer[0] ?? 0) << 16) | ((buffer[1] ?? 0) << 8) | (buffer[2] ?? 0);
        if (buffer.length < 9 + payloadLength) break;
        const type = buffer[3] ?? 0;
        const flags = buffer[4] ?? 0;
        const streamId = buffer.readUInt32BE(5) & 0x7fffffff;
        const payload = new Uint8Array(buffer.subarray(9, 9 + payloadLength));
        buffer = buffer.subarray(9 + payloadLength);

        frames.push({ type, flags, streamId, payload });
        if (type === FRAME_PING && (flags & FLAG_ACK) !== 0) {
          pingAcks.push(payload);
        } else if (type === FRAME_WINDOW_UPDATE && payload.byteLength >= 4) {
          const increment =
            new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(
              0,
              false,
            ) & 0x7fffffff;
          windowUpdates.push({ streamId, increment });
        } else if (type === FRAME_DATA && streamId === 1) {
          const wrapper = iosHid.decodeXpcWrapper(payload);
          if (
            wrapper?.payload &&
            typeof wrapper.payload === "object" &&
            !Array.isArray(wrapper.payload) &&
            !(wrapper.payload instanceof Uint8Array)
          ) {
            const dictionary = wrapper.payload as XpcDictionary;
            if (Object.keys(dictionary).length > 0) {
              const entry = {
                messageId: wrapper.messageId,
                flags: wrapper.flags,
                payload: dictionary,
              };
              receivedMessages.push(entry);
              options?.onMessage?.(entry, socket);
            }
          }
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "::1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected IPv6 TCP server address.");
  }

  return {
    port: address.port,
    frames,
    receivedMessages,
    pingAcks,
    windowUpdates,
    sendPing: (opaque: Uint8Array) => {
      for (const socket of activeSockets) {
        socket.write(buildHttp2Frame(FRAME_PING, 0, 0, opaque));
      }
    },
    stop: async () => {
      for (const socket of activeSockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

beforeEach(async () => {
  cacheDirectory = await mkdtemp(join(tmpdir(), "agent-phone-ios-hid-"));
  process.env.XDG_CACHE_HOME = cacheDirectory;
  delete process.env.AGENT_PHONE_IOS_DIRECT;
  delete process.env.AGENT_PHONE_IOS_HID;
  delete process.env.AGENT_PHONE_IOS_TUNNELD_URL;
  delete process.env.AGENT_PHONE_APPIUM_URL;
  tunneldServer = undefined;
});

afterEach(async () => {
  if (tunneldServer) await tunneldServer.stop(true);
  if (savedEnv.xdgCache === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = savedEnv.xdgCache;
  if (savedEnv.iosDirect === undefined) delete process.env.AGENT_PHONE_IOS_DIRECT;
  else process.env.AGENT_PHONE_IOS_DIRECT = savedEnv.iosDirect;
  if (savedEnv.iosHid === undefined) delete process.env.AGENT_PHONE_IOS_HID;
  else process.env.AGENT_PHONE_IOS_HID = savedEnv.iosHid;
  if (savedEnv.tunneldUrl === undefined) delete process.env.AGENT_PHONE_IOS_TUNNELD_URL;
  else process.env.AGENT_PHONE_IOS_TUNNELD_URL = savedEnv.tunneldUrl;
  if (savedEnv.appiumUrl === undefined) delete process.env.AGENT_PHONE_APPIUM_URL;
  else process.env.AGENT_PHONE_APPIUM_URL = savedEnv.appiumUrl;
  await rm(cacheDirectory, { recursive: true, force: true });
});

test("XPC codec round-trips every supported type with exact 4-byte alignment", () => {
  const sampleUuid = iosHid.parseUuidBytes("11111111-2222-4333-8444-555555555555");
  const sampleDictionary: XpcDictionary = {
    a: null,
    ab: true,
    abc: false,
    abcd: iosHid.int64(-9_223_372_036_854_775n),
    abcde: iosHid.uint64(0x0100000000000006n),
    dbl: 0.735,
    date: iosHid.dateNanoseconds(1_733_670_000_123_456_789n),
    emptyString: "",
    oneChar: "x",
    twoChar: "xy",
    threeChar: "xyz",
    fourChar: "wxyz",
    unicode: "Café 🚀",
    data0: new Uint8Array([]),
    data1: new Uint8Array([0xaa]),
    data2: new Uint8Array([0xaa, 0xbb]),
    data3: new Uint8Array([0xaa, 0xbb, 0xcc]),
    data4: new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]),
    uuid: iosHid.uuidValue(sampleUuid),
    fd: { kind: "fd", value: 42 },
    shmem: { kind: "shmem", length: 8192 },
    fileTransfer: {
      kind: "fileTransfer",
      messageId: 99n,
      value: { size: iosHid.uint64(1234n) },
    },
    nestedArray: [
      null,
      true,
      iosHid.uint64(7n),
      "hi",
      { inner: new Uint8Array([1, 2, 3]) },
    ] satisfies XpcValue[],
  };

  const encoded = iosHid.encodeXpcObject(sampleDictionary);
  expect(encoded.byteLength % 4).toBe(0);

  const decoded = iosHid.decodeXpcObject(encoded);
  expect(decoded.nextOffset).toBe(encoded.byteLength);
  expect(decoded.value).toEqual(sampleDictionary);
});

test("XPC wrapper sets exact flags for empty vs non-empty dictionaries and handles truncation", () => {
  const emptyWrapper = iosHid.encodeXpcWrapper({}, { messageId: 0n });
  const emptyDecoded = iosHid.decodeXpcWrapper(emptyWrapper);
  expect(emptyDecoded).toEqual({
    flags: 0x00000001,
    messageId: 0n,
    payload: {},
  });

  const nonEmptyWrapper = iosHid.encodeXpcWrapper(
    { MessageType: "Handshake" },
    { messageId: 1n, wantingReply: true },
  );
  const nonEmptyDecoded = iosHid.decodeXpcWrapper(nonEmptyWrapper);
  expect(nonEmptyDecoded).toEqual({
    flags: 0x00010101,
    messageId: 1n,
    payload: { MessageType: "Handshake" },
  });

  expect(iosHid.decodeXpcWrapper(nonEmptyWrapper.subarray(0, 10))).toBeUndefined();
  expect(
    iosHid.decodeXpcWrapper(nonEmptyWrapper.subarray(0, nonEmptyWrapper.byteLength - 1)),
  ).toBeUndefined();

  const corrupted = new Uint8Array(emptyWrapper);
  corrupted[0] = 0x00;
  expect(() => iosHid.decodeXpcWrapper(corrupted)).toThrow("Unexpected XPC wrapper magic");
});

test("buildDigitizerEvent and buildButtonEvent construct verified IndigoHID payloads", () => {
  expect(iosHid.buildDigitizerEvent(1.5, -0.2, "start", "bottom")).toEqual({
    messageType: "IndigoDigitizerEvent",
    featureIdentifier: "com.apple.coredevice.feature.remote.hid.digitizer",
    payload: {
      pointOne: { x: 1, y: 0 },
      eventType: iosHid.uint64(0n),
      edge: iosHid.uint64(3n),
      target: iosHid.uint64(0n),
    },
  });

  expect(iosHid.buildDigitizerEvent(0.5, 0.25, "move")).toEqual({
    messageType: "IndigoDigitizerEvent",
    featureIdentifier: "com.apple.coredevice.feature.remote.hid.digitizer",
    payload: {
      pointOne: { x: 0.5, y: 0.25 },
      eventType: iosHid.uint64(1n),
      edge: iosHid.uint64(0n),
      target: iosHid.uint64(0n),
    },
  });

  expect(() => iosHid.buildDigitizerEvent(Number.NaN, 0.5, "end")).toThrow(RangeError);

  expect(iosHid.buildButtonEvent(0x0c, 0x40, "down")).toEqual({
    messageType: "IndigoButtonEvent",
    featureIdentifier: "com.apple.coredevice.feature.remote.hid.button",
    payload: {
      state: iosHid.uint64(1n),
      usagePage: iosHid.uint64(0x0cn),
      usageCode: iosHid.uint64(0x40n),
    },
  });
});

test("parseRemotectlDumpstate, parseDnsSdPort, and deriveTunnelPeerAddress parse real macOS formats", () => {
  const sampleDumpstate = [
    "Local device",
    "\tUUID: 11111111-2222-4333-8444-555555555555",
    "\tProduct Type: Mac14,6",
    "",
    "Found coredevice-44 (coredevice-device)",
    "\tState: connected (connectable)",
    "\tProperties: {",
    "\t\tInterfaceName => utun6",
    "\t\tUniqueDeviceID => 00008020-0011223344556677",
    "\t}",
    "\tServices:",
    "\t\tcom.apple.coredevice.hid.indigo",
    "",
    "Found coredevice-45 (coredevice-device)",
    "\tProperties: {",
    "\t\tInterfaceName => utun7",
    "\t\tUniqueDeviceID => 00008110-0011223344556677",
    "\t}",
    "\tServices:",
    "\t\tcom.apple.coredevice.fileservice.data",
  ].join("\n");

  expect(iosHid.parseRemotectlDumpstate(sampleDumpstate)).toEqual({
    localHostUuid: "11111111-2222-4333-8444-555555555555",
    devices: [
      {
        udid: "00008020-0011223344556677",
        interfaceName: "utun6",
        hasIndigoService: true,
      },
      {
        udid: "00008110-0011223344556677",
        interfaceName: "utun7",
        hasIndigoService: false,
      },
    ],
  });

  expect(
    iosHid.parseDnsSdPort(
      "16:22:34.225  ncm._remoted._tcp.local. can be reached at iPhone.local.:50546 (interface 26)\n",
    ),
  ).toBe(50546);
  expect(iosHid.parseDnsSdPort("no port here")).toBeUndefined();

  expect(iosHid.deriveTunnelPeerAddress("fd00:1234:5678::2")).toBe("fd00:1234:5678::1");
  expect(iosHid.deriveTunnelPeerAddress("fd00:1234:5678:0:0:0:0:2")).toBe("fd00:1234:5678::1");
  expect(iosHid.deriveTunnelPeerAddress("fd00:1234:5678::1%utun6")).toBe("fd00:1234:5678::2");
  expect(iosHid.deriveTunnelPeerAddress("fe80::4cae:bc9a:2a12:b7c5")).toBeUndefined();
  expect(iosHid.deriveTunnelPeerAddress("2001:db8::2")).toBeUndefined();
  expect(iosHid.deriveTunnelPeerAddress("127.0.0.1")).toBeUndefined();
});

test("env helpers gate HID and validate loopback tunneld URLs", () => {
  expect(env.iosHidEnabled()).toBe(true);
  expect(env.iosTunneldUrl()).toBe("http://127.0.0.1:49151");

  process.env.AGENT_PHONE_IOS_HID = "0";
  expect(env.iosHidEnabled()).toBe(false);

  process.env.AGENT_PHONE_IOS_HID = "1";
  process.env.AGENT_PHONE_IOS_DIRECT = "0";
  expect(env.iosHidEnabled()).toBe(false);

  process.env.AGENT_PHONE_IOS_TUNNELD_URL = "http://localhost:49155/";
  expect(env.iosTunneldUrl()).toBe("http://localhost:49155");

  process.env.AGENT_PHONE_IOS_TUNNELD_URL = "http://192.168.1.50:49151";
  expect(() => env.iosTunneldUrl()).toThrow("loopback HTTP address");
});

test("HTTP/2 RemoteXPC client completes handshake, echoes PING ACK, tracks odd message IDs, and delivers touch/button events", async () => {
  const indigoServer = await startMockRemoteXpcServer({ sendWindowUpdateBeforeSettings: true });

  try {
    const client = await iosHid.connectEndpoint({
      host: "::1",
      rsdPort: 58783,
      indigoPort: indigoServer.port,
    });
    expect(client.isOpen).toBe(true);

    await waitFor(() =>
      indigoServer.frames.some(
        (frame) => frame.type === FRAME_SETTINGS && (frame.flags & FLAG_ACK) !== 0,
      ),
    );

    const handshakeTypes = indigoServer.frames.slice(0, 7).map((frame) => ({
      type: frame.type,
      flags: frame.flags,
      streamId: frame.streamId,
    }));
    expect(handshakeTypes).toEqual([
      { type: FRAME_SETTINGS, flags: 0, streamId: 0 },
      { type: FRAME_WINDOW_UPDATE, flags: 0, streamId: 0 },
      { type: FRAME_HEADERS, flags: FLAG_END_HEADERS, streamId: 1 },
      { type: FRAME_DATA, flags: 0, streamId: 1 },
      { type: FRAME_HEADERS, flags: FLAG_END_HEADERS, streamId: 3 },
      { type: FRAME_DATA, flags: 0, streamId: 1 },
      { type: FRAME_DATA, flags: 0, streamId: 3 },
    ]);

    const opaquePing = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    indigoServer.sendPing(opaquePing);
    await waitFor(() => indigoServer.pingAcks.length === 1);
    expect(indigoServer.pingAcks[0]).toEqual(opaquePing);

    client.sendDigitizer(0.25, 0.75, "start");
    client.sendDigitizer(0.3, 0.7, "move");
    client.sendDigitizer(0.35, 0.65, "end");
    await client.pressAppSwitcher();
    await client.pressVolumeUp();
    await client.pressVolumeDown();
    await client.pressLock();

    await waitFor(() => indigoServer.receivedMessages.length === 13);

    expect(indigoServer.receivedMessages.map((entry) => entry.messageId)).toEqual([
      1n,
      3n,
      5n,
      7n,
      9n,
      11n,
      13n,
      15n,
      17n,
      19n,
      21n,
      23n,
      25n,
    ]);
    expect(indigoServer.receivedMessages[0]?.payload).toEqual(
      iosHid.buildDigitizerEvent(0.25, 0.75, "start"),
    );
    expect(indigoServer.receivedMessages[1]?.payload).toEqual(
      iosHid.buildDigitizerEvent(0.3, 0.7, "move"),
    );
    expect(indigoServer.receivedMessages[2]?.payload).toEqual(
      iosHid.buildDigitizerEvent(0.35, 0.65, "end"),
    );
    expect(indigoServer.receivedMessages.slice(3, 7).map((entry) => entry.payload)).toEqual([
      iosHid.buildButtonEvent(0x0c, 0x40, "down"),
      iosHid.buildButtonEvent(0x0c, 0x40, "up"),
      iosHid.buildButtonEvent(0x0c, 0x40, "down"),
      iosHid.buildButtonEvent(0x0c, 0x40, "up"),
    ]);
    expect(indigoServer.receivedMessages[7]?.payload).toEqual(
      iosHid.buildButtonEvent(0x0c, 0xe9, "down"),
    );
    expect(indigoServer.receivedMessages[9]?.payload).toEqual(
      iosHid.buildButtonEvent(0x0c, 0xea, "down"),
    );
    expect(indigoServer.receivedMessages[11]?.payload).toEqual(
      iosHid.buildButtonEvent(0x0c, 0x30, "down"),
    );

    await client.flushAndClose(10);
    expect(client.isOpen).toBe(false);
  } finally {
    await indigoServer.stop();
  }
});

test("connect discovers IndigoHID via tunneld + split-frame RSD handshake, caches endpoint, and invalidates stale cache", async () => {
  const udid = "00008020-0011223344556677";
  const indigoServer = await startMockRemoteXpcServer();
  let rsdHandshakes = 0;

  const rsdServer = await startMockRemoteXpcServer({
    sendSettingsOnAccept: true,
    onMessage: (message, socket) => {
      if (message.payload.MessageType !== "Handshake") return;
      rsdHandshakes += 1;
      const peerInfoWrapper = iosHid.encodeXpcWrapper(
        {
          MessageType: "Handshake",
          Properties: {
            UniqueDeviceID: udid,
          },
          Services: {
            "com.apple.coredevice.hid.indigo": {
              Port: String(indigoServer.port),
            },
          },
        },
        { messageId: 0n },
      );
      const splitPoint = Math.floor(peerInfoWrapper.byteLength / 2);
      socket.write(buildHttp2Frame(FRAME_DATA, 0, 3, peerInfoWrapper.subarray(0, splitPoint)));
      socket.write(buildHttp2Frame(FRAME_DATA, 0, 3, peerInfoWrapper.subarray(splitPoint)));
    },
  });

  let tunneldQueries = 0;
  tunneldServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      tunneldQueries += 1;
      return Response.json({
        [udid]: [{ "tunnel-address": "::1", "tunnel-port": rsdServer.port, interface: "utun9" }],
      });
    },
  });
  process.env.AGENT_PHONE_IOS_TUNNELD_URL = tunneldServer.url.href;

  try {
    const firstClient = await iosHid.connect(udid);
    expect(firstClient.endpoint).toEqual({
      host: "::1",
      rsdPort: rsdServer.port,
      indigoPort: indigoServer.port,
    });
    expect(tunneldQueries).toBe(1);
    expect(rsdHandshakes).toBe(1);
    expect(rsdServer.windowUpdates.some((update) => update.streamId === 0)).toBe(true);
    expect(rsdServer.windowUpdates.some((update) => update.streamId === 3)).toBe(true);

    const cacheFilePath = join(env.iosCacheRoot(), `hid-${udid}.json`);
    expect(JSON.parse(await readFile(cacheFilePath, "utf8"))).toEqual(firstClient.endpoint);
    firstClient.close();

    const cachedClient = await iosHid.connect(udid);
    expect(cachedClient.isOpen).toBe(true);
    expect(tunneldQueries).toBe(1);
    expect(rsdHandshakes).toBe(1);
    cachedClient.close();

    await writeFile(
      cacheFilePath,
      JSON.stringify({ host: "::1", rsdPort: rsdServer.port, indigoPort: 1 }),
      "utf8",
    );
    const recoveredClient = await iosHid.connect(udid);
    expect(recoveredClient.endpoint.indigoPort).toBe(indigoServer.port);
    expect(tunneldQueries).toBe(2);
    expect(rsdHandshakes).toBe(2);
    recoveredClient.close();
  } finally {
    await rsdServer.stop();
    await indigoServer.stop();
  }
});

test("CoreDevice service RPCs discover all ports once, handle launchApp, getDisplayInfo, multi-frame captureScreenshot/openScreenCapture, setPasteboardText, and stale cache recovery", async () => {
  const udid = "00008020-00063DD81AB900CD";
  const indigoServer = await startMockRemoteXpcServer();

  const sendXpcReply = (
    socket: Socket,
    messageId: bigint,
    payload: XpcDictionary,
    maxFrameBytes = 16_384,
  ) => {
    const wrapper = iosHid.encodeXpcWrapper(payload, { messageId });
    for (let offset = 0; offset < wrapper.byteLength; offset += maxFrameBytes) {
      const slice = wrapper.subarray(offset, Math.min(offset + maxFrameBytes, wrapper.byteLength));
      socket.write(buildHttp2Frame(FRAME_DATA, 0, 3, slice));
    }
  };

  let failAppLaunch = false;
  const appServer = await startMockRemoteXpcServer({
    onMessage: (message, socket) => {
      if (failAppLaunch) {
        sendXpcReply(socket, message.messageId, {
          "CoreDevice.error": {
            domain: "com.apple.dt.CoreDeviceError",
            code: iosHid.int64(3002n),
            userInfo: { NSLocalizedDescription: "Application bundle not installed." },
          },
        });
        return;
      }
      sendXpcReply(socket, message.messageId, {
        "CoreDevice.output": { processIdentifier: iosHid.int64(4242n) },
      });
    },
  });

  let displayResponse: XpcDictionary = {
    displays: [
      {
        external: true,
        primary: false,
        nativeSize: [1920, 1080],
        pointScale: 1,
        currentOrientation: "rot0",
        backlightState: "activeOn",
      },
      {
        external: false,
        primary: true,
        nativeSize: [828, 1792],
        pointScale: 2,
        currentOrientation: "rot0",
        backlightState: "activeOn",
      },
    ],
  };
  const deviceInfoServer = await startMockRemoteXpcServer({
    onMessage: (message, socket) => {
      sendXpcReply(socket, message.messageId, {
        "CoreDevice.output": displayResponse,
      });
    },
  });

  const largePng = new Uint8Array(300_000);
  largePng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  for (let i = 8; i < largePng.byteLength; i++) {
    largePng[i] = i & 0xff;
  }
  let captureCount = 0;
  const screenCaptureServer = await startMockRemoteXpcServer({
    onMessage: (message, socket) => {
      captureCount += 1;
      const frame = new Uint8Array(largePng);
      frame[frame.byteLength - 1] = captureCount & 0xff;
      sendXpcReply(socket, message.messageId, {
        "CoreDevice.output": { image: frame },
      });
    },
  });

  const pasteboardServer = await startMockRemoteXpcServer({
    onMessage: (message, socket) => {
      sendXpcReply(socket, message.messageId, {});
    },
  });

  let rsdHandshakes = 0;
  const rsdServer = await startMockRemoteXpcServer({
    sendSettingsOnAccept: true,
    onMessage: (message, socket) => {
      if (message.payload.MessageType !== "Handshake") return;
      rsdHandshakes += 1;
      sendXpcReply(socket, 0n, {
        MessageType: "Handshake",
        Properties: { UniqueDeviceID: udid },
        Services: {
          "com.apple.coredevice.hid.indigo": { Port: String(indigoServer.port) },
          "com.apple.coredevice.appservice": { Port: String(appServer.port) },
          "com.apple.coredevice.screencaptureservice": { Port: String(screenCaptureServer.port) },
          "com.apple.coredevice.deviceinfo": { Port: String(deviceInfoServer.port) },
          "com.apple.coredevice.pasteboardservice": { Port: String(pasteboardServer.port) },
        },
      });
    },
  });

  tunneldServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return Response.json({
        [udid]: [{ "tunnel-address": "::1", "tunnel-port": rsdServer.port }],
      });
    },
  });
  process.env.AGENT_PHONE_IOS_TUNNELD_URL = tunneldServer.url.href;

  try {
    const expectedEndpoint = {
      host: "::1",
      rsdPort: rsdServer.port,
      indigoPort: indigoServer.port,
      appServicePort: appServer.port,
      screenCapturePort: screenCaptureServer.port,
      deviceInfoPort: deviceInfoServer.port,
      pasteboardPort: pasteboardServer.port,
    };
    const cacheFilePath = join(env.iosCacheRoot(), `hid-${udid}.json`);

    await iosHid.launchApp(udid, "com.apple.Preferences", { fresh: true });
    expect(rsdHandshakes).toBe(1);
    expect(JSON.parse(await readFile(cacheFilePath, "utf8"))).toEqual(expectedEndpoint);
    expect(appServer.receivedMessages).toHaveLength(1);
    const launchMessage = appServer.receivedMessages[0];
    expect((launchMessage?.flags ?? 0) & 0x00010000).toBe(0x00010000);
    expect(launchMessage?.payload["CoreDevice.CoreDeviceDDIProtocolVersion"]).toEqual(
      iosHid.int64(2n),
    );
    expect(launchMessage?.payload["CoreDevice.coreDeviceVersion"]).toEqual({
      components: [iosHid.uint64(629n), iosHid.uint64(3n)],
      originalComponentsCount: iosHid.int64(2n),
      stringValue: "629.3",
    });
    expect(launchMessage?.payload["CoreDevice.featureIdentifier"]).toBe(
      "com.apple.coredevice.feature.launchapplication",
    );
    const launchInput = launchMessage?.payload["CoreDevice.input"] as XpcDictionary;
    expect(launchInput.applicationSpecifier).toEqual({
      bundleIdentifier: { _0: "com.apple.Preferences" },
    });
    const launchOptions = launchInput.options as XpcDictionary;
    expect(launchOptions.terminateExisting).toBe(true);
    expect(launchOptions.user).toEqual({ shortName: "mobile" });
    expect(new TextDecoder().decode(launchOptions.platformSpecificOptions as Uint8Array)).toContain(
      "<dict/>",
    );

    failAppLaunch = true;
    await expect(iosHid.launchApp(udid, "com.missing.app")).rejects.toThrow(
      "Application bundle not installed.",
    );
    expect(rsdHandshakes).toBe(1);
    failAppLaunch = false;

    expect(await iosHid.getDisplayInfo(udid)).toEqual({
      nativeWidth: 828,
      nativeHeight: 1792,
      width: 414,
      height: 896,
      pointScale: 2,
      screenOn: true,
    });

    displayResponse = {
      displays: [
        {
          external: false,
          primary: true,
          nativeSize: [828, 1792],
          pointScale: 2,
          currentOrientation: "rot90",
          backlightState: "off",
        },
      ],
    };
    expect(await iosHid.getDisplayInfo(udid)).toEqual({
      nativeWidth: 1792,
      nativeHeight: 828,
      width: 896,
      height: 414,
      pointScale: 2,
      screenOn: false,
    });

    displayResponse = {
      backlightState: "activeOn",
      displays: [
        {
          external: false,
          primary: true,
          nativeSize: [828, 1792],
          pointScale: 2,
          currentOrientation: "rot0",
          backlightState: "unknown",
        },
      ],
    };
    expect(await iosHid.getDisplayInfo(udid)).toEqual({
      nativeWidth: 828,
      nativeHeight: 1792,
      width: 414,
      height: 896,
      pointScale: 2,
      screenOn: true,
    });

    displayResponse = {
      displays: [
        {
          external: false,
          currentMode: { size: [1179, 2556], preferredUIScale: 3 },
          currentOrientation: "rot0",
        },
      ],
    };
    expect(await iosHid.getDisplayInfo(udid)).toEqual({
      nativeWidth: 1179,
      nativeHeight: 2556,
      width: 393,
      height: 852,
      pointScale: 3,
      screenOn: null,
    });

    const oneShotPng = await iosHid.captureScreenshot(udid);
    expect(oneShotPng.byteLength).toBe(largePng.byteLength);
    expect(oneShotPng[oneShotPng.byteLength - 1]).toBe(1);
    expect(screenCaptureServer.receivedMessages[0]?.payload["CoreDevice.actionIdentifier"]).toBe(
      "com.apple.coredevice.action.capturescreenshot",
    );

    screenCaptureServer.windowUpdates.length = 0;
    const captureClient = await iosHid.openScreenCapture(udid);
    try {
      expect(captureClient.isOpen).toBe(true);
      const frameTwo = await captureClient.capture();
      const frameThree = await captureClient.capture();
      expect(frameTwo[frameTwo.byteLength - 1]).toBe(2);
      expect(frameThree[frameThree.byteLength - 1]).toBe(3);
      await waitFor(
        () =>
          screenCaptureServer.windowUpdates
            .filter((update) => update.streamId === 3)
            .reduce((sum, update) => sum + update.increment, 0) >=
          largePng.byteLength * 2,
      );
      const stream0Updates = screenCaptureServer.windowUpdates
        .filter((update) => update.streamId === 0)
        .reduce((sum, update) => sum + update.increment, 0);
      const stream3Updates = screenCaptureServer.windowUpdates
        .filter((update) => update.streamId === 3)
        .reduce((sum, update) => sum + update.increment, 0);
      expect(stream0Updates).toBeGreaterThanOrEqual(largePng.byteLength * 2);
      expect(stream3Updates).toBeGreaterThanOrEqual(largePng.byteLength * 2);
    } finally {
      captureClient.close();
      expect(captureClient.isOpen).toBe(false);
    }

    await iosHid.setPasteboardText(udid, "Café clipboard");
    expect(pasteboardServer.receivedMessages).toHaveLength(1);
    const pasteMessage = pasteboardServer.receivedMessages[0]?.payload;
    expect(pasteMessage?.command).toBe("SET");
    expect(pasteMessage?.pasteboardName).toBe("general");
    const items = pasteMessage?.items as XpcDictionary[];
    expect(items[0]?.types).toEqual(["public.utf8-plain-text", "public.plain-text", "public.text"]);
    const itemData = items[0]?.data as XpcDictionary;
    const utf8Entry = itemData["public.utf8-plain-text"] as XpcDictionary;
    expect(new TextDecoder().decode(utf8Entry.data as Uint8Array)).toBe("Café clipboard");
    expect(rsdHandshakes).toBe(1);

    await writeFile(
      cacheFilePath,
      JSON.stringify({ ...expectedEndpoint, appServicePort: 1 }),
      "utf8",
    );
    await iosHid.launchApp(udid, "com.apple.mobilesafari");
    expect(rsdHandshakes).toBe(2);
    expect(JSON.parse(await readFile(cacheFilePath, "utf8"))).toEqual(expectedEndpoint);
  } finally {
    await rsdServer.stop();
    await indigoServer.stop();
    await appServer.stop();
    await deviceInfoServer.stop();
    await screenCaptureServer.stop();
    await pasteboardServer.stop();
  }
});

test("parseDisplayInfo falls back to top-level backlightState when per-display backlightState is unknown", () => {
  expect(
    iosHid.parseDisplayInfo({
      backlightState: "activeOn",
      displays: [
        {
          external: false,
          primary: true,
          nativeSize: [828, 1792],
          pointScale: 2,
          currentOrientation: "rot0",
          backlightState: "unknown",
        },
      ],
    }),
  ).toEqual({
    nativeWidth: 828,
    nativeHeight: 1792,
    width: 414,
    height: 896,
    pointScale: 2,
    screenOn: true,
  });

  expect(
    iosHid.parseDisplayInfo({
      backlightState: "off",
      displays: [
        {
          external: false,
          primary: true,
          nativeSize: [828, 1792],
          pointScale: 2,
          currentOrientation: "rot0",
          backlightState: "unknown",
        },
      ],
    }).screenOn,
  ).toBe(false);

  expect(
    iosHid.parseDisplayInfo({
      displayInfo: { backlightState: "activeOn" },
      displays: [
        {
          external: false,
          primary: true,
          nativeSize: [828, 1792],
          pointScale: 2,
          currentOrientation: "rot0",
          backlightState: "unknown",
        },
      ],
    }).screenOn,
  ).toBe(true);
});

test("parseLockState handles Apple CoreDevice XPC and devicectl JSON key variants defensively", () => {
  expect(
    iosHid.parseLockState({
      isPasscodeRequired: false,
      hasBeenUnlockedSinceBoot: true,
    }),
  ).toEqual({
    locked: false,
    passcodeRequired: false,
    unlockedSinceBoot: true,
  });

  expect(
    iosHid.parseLockState({
      passcodeRequired: false,
      unlockedSinceBoot: true,
    }),
  ).toEqual({
    locked: false,
    passcodeRequired: false,
    unlockedSinceBoot: true,
  });

  expect(
    iosHid.parseLockState({
      result: {
        passcodeRequired: true,
        unlockedSinceBoot: false,
      },
    }),
  ).toEqual({
    locked: true,
    passcodeRequired: true,
    unlockedSinceBoot: false,
  });

  expect(
    iosHid.parseLockState({
      isPasscodeRequired: true,
      hasBeenUnlockedSinceBoot: true,
    }),
  ).toEqual({
    locked: true,
    passcodeRequired: true,
    unlockedSinceBoot: true,
  });

  expect(
    iosHid.parseLockState({
      passcodeRequired: true,
      hasBeenUnlockedSinceBoot: false,
    }),
  ).toEqual({
    locked: true,
    passcodeRequired: true,
    unlockedSinceBoot: false,
  });

  expect(
    iosHid.parseLockState({
      isLocked: true,
      isPasscodeRequired: false,
    }),
  ).toEqual({
    locked: true,
    passcodeRequired: false,
    unlockedSinceBoot: null,
  });

  expect(
    iosHid.parseLockState({
      locked: false,
      isPasscodeRequired: true,
    }),
  ).toEqual({
    locked: false,
    passcodeRequired: true,
    unlockedSinceBoot: null,
  });

  expect(
    iosHid.parseLockState({
      deviceIsLocked: true,
    }),
  ).toEqual({
    locked: true,
    passcodeRequired: false,
    unlockedSinceBoot: null,
  });

  expect(iosHid.parseLockState({})).toEqual({
    locked: false,
    passcodeRequired: false,
    unlockedSinceBoot: null,
  });
});

test("resolveEndpoint discovers and caches axAuditPort, refreshes on forceRefresh, and supports getLockState and launchApp payloadURL", async () => {
  const udid = "00008110-0011223344556688";
  const indigoServer = await startMockRemoteXpcServer();

  const sendXpcReply = (socket: Socket, messageId: bigint, payload: XpcDictionary) => {
    const wrapper = iosHid.encodeXpcWrapper(payload, { messageId });
    socket.write(buildHttp2Frame(FRAME_DATA, 0, 3, wrapper));
  };

  const appServer = await startMockRemoteXpcServer({
    onMessage: (message, socket) => {
      sendXpcReply(socket, message.messageId, {
        "CoreDevice.output": { processIdentifier: iosHid.int64(9001n) },
      });
    },
  });

  let lockStateOutput: XpcDictionary = {
    isPasscodeRequired: false,
    hasBeenUnlockedSinceBoot: true,
  };
  const deviceInfoServer = await startMockRemoteXpcServer({
    onMessage: (message, socket) => {
      sendXpcReply(socket, message.messageId, {
        "CoreDevice.output": lockStateOutput,
      });
    },
  });

  let advertisedAxAuditPort = 51_234;
  let rsdHandshakes = 0;
  const rsdServer = await startMockRemoteXpcServer({
    sendSettingsOnAccept: true,
    onMessage: (message, socket) => {
      if (message.payload.MessageType !== "Handshake") return;
      rsdHandshakes += 1;
      sendXpcReply(socket, 0n, {
        MessageType: "Handshake",
        Properties: { UniqueDeviceID: udid },
        Services: {
          "com.apple.coredevice.hid.indigo": { Port: String(indigoServer.port) },
          "com.apple.coredevice.appservice": { Port: String(appServer.port) },
          "com.apple.coredevice.deviceinfo": { Port: String(deviceInfoServer.port) },
          "com.apple.accessibility.axAuditDaemon.remoteserver.shim.remote": {
            Port: String(advertisedAxAuditPort),
          },
        },
      });
    },
  });

  tunneldServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return Response.json({
        [udid]: [{ "tunnel-address": "::1", "tunnel-port": rsdServer.port }],
      });
    },
  });
  process.env.AGENT_PHONE_IOS_TUNNELD_URL = tunneldServer.url.href;

  try {
    const first = await iosHid.resolveEndpoint(udid);
    expect(first).toEqual({
      host: "::1",
      rsdPort: rsdServer.port,
      indigoPort: indigoServer.port,
      appServicePort: appServer.port,
      deviceInfoPort: deviceInfoServer.port,
      axAuditPort: 51_234,
    });
    expect(rsdHandshakes).toBe(1);

    const cacheFilePath = join(env.iosCacheRoot(), `hid-${udid}.json`);
    expect(JSON.parse(await readFile(cacheFilePath, "utf8"))).toEqual(first);

    advertisedAxAuditPort = 52_345;
    const cached = await iosHid.resolveEndpoint(udid);
    expect(cached).toEqual(first);
    expect(rsdHandshakes).toBe(1);

    const refreshed = await iosHid.resolveEndpoint(udid, { forceRefresh: true });
    expect(refreshed.axAuditPort).toBe(52_345);
    expect(rsdHandshakes).toBe(2);
    expect(JSON.parse(await readFile(cacheFilePath, "utf8"))).toEqual(refreshed);

    let devicectlCalls = 0;
    expect(
      await iosHid.getLockState(udid, undefined, {
        devicectlRunner: async (targetUdid) => {
          devicectlCalls += 1;
          expect(targetUdid).toBe(udid);
          return {
            result: {
              passcodeRequired: false,
              unlockedSinceBoot: true,
            },
          };
        },
      }),
    ).toEqual({
      locked: false,
      passcodeRequired: false,
      unlockedSinceBoot: true,
    });
    expect(devicectlCalls).toBe(1);
    expect(deviceInfoServer.receivedMessages).toHaveLength(0);

    // When devicectl is unavailable (e.g. Linux), getLockState falls back to RemoteXPC
    const unavailableDevicectl = async () => null;
    expect(
      await iosHid.getLockState(udid, undefined, { devicectlRunner: unavailableDevicectl }),
    ).toEqual({
      locked: false,
      passcodeRequired: false,
      unlockedSinceBoot: true,
    });
    expect(deviceInfoServer.receivedMessages).toHaveLength(1);
    expect(deviceInfoServer.receivedMessages[0]?.payload["CoreDevice.featureIdentifier"]).toBe(
      "com.apple.coredevice.feature.getlockstate",
    );
    expect(deviceInfoServer.receivedMessages[0]?.payload["CoreDevice.actionIdentifier"]).toBe(
      "com.apple.coredevice.action.lockstate",
    );
    expect(deviceInfoServer.receivedMessages[0]?.payload["CoreDevice.input"]).toEqual({});

    lockStateOutput = {
      isPasscodeRequired: true,
      hasBeenUnlockedSinceBoot: false,
    };
    expect(
      await iosHid.getLockState(udid, undefined, { devicectlRunner: unavailableDevicectl }),
    ).toEqual({
      locked: true,
      passcodeRequired: true,
      unlockedSinceBoot: false,
    });
    expect(rsdHandshakes).toBe(2);

    await iosHid.launchApp(udid, "com.apple.mobilesafari", {
      url: "https://example.com/deep?x=1",
    });
    await iosHid.launchApp(udid, "com.apple.Preferences");
    expect(appServer.receivedMessages).toHaveLength(2);

    const withUrlInput = appServer.receivedMessages[0]?.payload[
      "CoreDevice.input"
    ] as XpcDictionary;
    const withUrlOptions = withUrlInput.options as XpcDictionary;
    expect(withUrlOptions.payloadURL).toEqual({ relative: "https://example.com/deep?x=1" });
    expect(withUrlOptions.terminateExisting).toBe(false);

    const withoutUrlInput = appServer.receivedMessages[1]?.payload[
      "CoreDevice.input"
    ] as XpcDictionary;
    const withoutUrlOptions = withoutUrlInput.options as XpcDictionary;
    expect("payloadURL" in withoutUrlOptions).toBe(false);
    expect(withoutUrlOptions.terminateExisting).toBe(false);
  } finally {
    await rsdServer.stop();
    await indigoServer.stop();
    await appServer.stop();
    await deviceInfoServer.stop();
  }
});

test("IndigoHidClient.tap uses 50ms default hold duration and honors explicit holdMs override", async () => {
  const indigoServer = await startMockRemoteXpcServer();

  try {
    const client = await iosHid.connectEndpoint({
      host: "::1",
      rsdPort: 58783,
      indigoPort: indigoServer.port,
    });

    const defaultStart = performance.now();
    await client.tap(0.5, 0.25);
    const defaultElapsed = performance.now() - defaultStart;
    expect(defaultElapsed).toBeGreaterThanOrEqual(40);

    await client.tap(0.2, 0.8, 0);

    await waitFor(() => indigoServer.receivedMessages.length === 4);
    expect(indigoServer.receivedMessages.map((entry) => entry.payload)).toEqual([
      iosHid.buildDigitizerEvent(0.5, 0.25, "start"),
      iosHid.buildDigitizerEvent(0.5, 0.25, "end"),
      iosHid.buildDigitizerEvent(0.2, 0.8, "start"),
      iosHid.buildDigitizerEvent(0.2, 0.8, "end"),
    ]);

    await client.flushAndClose();
    expect(client.isOpen).toBe(false);
  } finally {
    await indigoServer.stop();
  }
});
