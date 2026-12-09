import { afterEach, expect, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import {
  archiveKeyedObject,
  connectAxAudit,
  DTX_FRAGMENT_HEADER_SIZE,
  DTX_MAGIC,
  DTX_MSG_DATA,
  DTX_MSG_DISPATCH,
  DTX_MSG_ERROR,
  DTX_MSG_OBJECT,
  DTX_MSG_OK,
  DTX_PRIM_INT64_ALT,
  DTX_PRIMITIVE_DICT_MAGIC,
  type DtxDecodedMessage,
  DtxFrameReader,
  type DtxPrimitivePair,
  decodeBplist,
  decodeDtxMessage,
  decodePrimitiveDictionary,
  deserializeAxObject,
  encodeBplist,
  encodeDtxDispatch,
  encodeDtxFragments,
  encodeDtxMessage,
  encodePrimitiveDictionary,
  type PlistValue,
  parseAxFocusToElement,
  parseAxRect,
  plistUid,
  unarchiveKeyedObject,
} from "../src/ios-ax";

const serversToCleanup = new Set<{ server: Server; sockets: Set<Socket> }>();

afterEach(async () => {
  for (const entry of serversToCleanup) {
    for (const sock of entry.sockets) sock.destroy();
    await new Promise<void>((resolve) => entry.server.close(() => resolve()));
  }
  serversToCleanup.clear();
});

async function startTcpServer(
  onConnection: (socket: Socket) => void,
): Promise<{ server: Server; port: number }> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    onConnection(socket);
  });
  serversToCleanup.add({ server, sockets });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected TCP server address.");
  }
  return { server, port: addr.port };
}

test("bplist00 round-trips all primitive, container, UTF-16BE, UID, and large-ref types", () => {
  const longAscii = "abcdefghijklmnopqrstuvwxyz0123456789";
  const unicodeStr = "Héllo 世界 🚀✨ — AXAudit";
  const longBytes = new Uint8Array(24);
  for (let i = 0; i < longBytes.length; i++) longBytes[i] = i * 7;

  const sample: PlistValue = {
    nothing: null,
    yes: true,
    no: false,
    u8: 200,
    u16: 40_000,
    u32: 0xdeadbeef,
    negInt: -42_000_000_000,
    maxI64: 9_223_372_036_854_775_807n,
    minI64: -9_223_372_036_854_775_808n,
    pi: Math.PI,
    appleEpoch: new Date("2001-01-01T00:00:00.000Z"),
    modernDate: new Date("2026-06-15T12:34:56.500Z"),
    shortData: new Uint8Array([1, 2, 3]),
    longData: longBytes,
    shortAscii: "hello",
    longAscii,
    unicodeStr,
    uidSmall: plistUid(5),
    uidMedium: plistUid(300),
    uidLarge: plistUid(70_000),
    nested: [1, "two", { deep: [true, false, null, unicodeStr] }],
    manyItems: Array.from({ length: 20 }, (_, i) => `item-${i}`),
  };

  const encoded = encodeBplist(sample);
  expect(new TextDecoder().decode(encoded.subarray(0, 8))).toBe("bplist00");
  const decoded = decodeBplist(encoded) as Record<string, PlistValue>;

  expect(decoded.nothing).toBeNull();
  expect(decoded.yes).toBe(true);
  expect(decoded.no).toBe(false);
  expect(decoded.u8).toBe(200);
  expect(decoded.u16).toBe(40_000);
  expect(decoded.u32).toBe(0xdeadbeef);
  expect(decoded.negInt).toBe(-42_000_000_000);
  expect(decoded.maxI64).toBe(9_223_372_036_854_775_807n);
  expect(decoded.minI64).toBe(-9_223_372_036_854_775_808n);
  expect(decoded.pi).toBeCloseTo(Math.PI, 12);
  expect((decoded.appleEpoch as Date).toISOString()).toBe("2001-01-01T00:00:00.000Z");
  expect((decoded.modernDate as Date).getTime()).toBe(
    new Date("2026-06-15T12:34:56.500Z").getTime(),
  );
  expect(decoded.shortData).toEqual(new Uint8Array([1, 2, 3]));
  expect(decoded.longData).toEqual(longBytes);
  expect(decoded.shortAscii).toBe("hello");
  expect(decoded.longAscii).toBe(longAscii);
  expect(decoded.unicodeStr).toBe(unicodeStr);
  expect(decoded.uidSmall).toEqual({ $uid: 5 });
  expect(decoded.uidMedium).toEqual({ $uid: 300 });
  expect(decoded.uidLarge).toEqual({ $uid: 70_000 });
  expect(decoded.nested).toEqual([1, "two", { deep: [true, false, null, unicodeStr] }]);
  expect(decoded.manyItems).toEqual(Array.from({ length: 20 }, (_, i) => `item-${i}`));
});

test("bplist00 handles 2-byte objectRefSize (>256 objects) and float32 (0x22) decoding", () => {
  const manyStrings = Array.from({ length: 300 }, (_, i) => `unique-entry-${i}`);
  const encoded = encodeBplist(manyStrings);
  const trailerOffset = encoded.byteLength - 32;
  expect(encoded[trailerOffset + 7]).toBe(2);
  expect(decodeBplist(encoded)).toEqual(manyStrings);

  // Hand-built minimal bplist00 with single 0x22 float32 object (value 1.5)
  const float32Plist = new Uint8Array(8 + 5 + 1 + 32);
  float32Plist.set(new TextEncoder().encode("bplist00"), 0);
  float32Plist[8] = 0x22;
  const view = new DataView(float32Plist.buffer);
  view.setFloat32(9, 1.5, false);
  float32Plist[13] = 8; // offset table: object 0 at offset 8
  float32Plist[14 + 6] = 1; // offsetIntSize
  float32Plist[14 + 7] = 1; // objectRefSize
  view.setBigUint64(14 + 8, 1n, false); // numObjects
  view.setBigUint64(14 + 16, 0n, false); // topObject
  view.setBigUint64(14 + 24, 13n, false); // offsetTableOffset

  expect(decodeBplist(float32Plist)).toBe(1.5);
});

test("bplist00 rejects corrupt header, truncated buffer, and cyclic references", () => {
  expect(() => decodeBplist(new Uint8Array(10))).toThrow();
  expect(() => decodeBplist(new TextEncoder().encode("notplist".padEnd(64, "x")))).toThrow();

  // Cyclic bplist00 where object 0 (array) references object 0
  const cyclic = new Uint8Array(8 + 2 + 1 + 32);
  cyclic.set(new TextEncoder().encode("bplist00"), 0);
  cyclic[8] = 0xa1; // array length 1
  cyclic[9] = 0x00; // ref -> 0
  cyclic[10] = 8; // offset 0 -> 8
  const view = new DataView(cyclic.buffer);
  cyclic[11 + 6] = 1;
  cyclic[11 + 7] = 1;
  view.setBigUint64(11 + 8, 1n, false);
  view.setBigUint64(11 + 16, 0n, false);
  view.setBigUint64(11 + 24, 10n, false);

  expect(() => decodeBplist(cyclic)).toThrow(/cyclic/i);
});

test("NSKeyedArchiver round-trips standard types and unarchives custom ObjC classes + cycles", () => {
  const payload = {
    title: "Accessibility Inspector",
    count: 42,
    active: true,
    empty: null,
    token: new Uint8Array([0xca, 0xfe, 0xba, 0xbe]),
    when: new Date("2025-11-01T08:00:00.000Z"),
    items: ["one", 2, false, { nestedKey: "nestedVal" }],
  };

  const archived = archiveKeyedObject(payload);
  const unarchived = unarchiveKeyedObject(archived) as Record<string, unknown>;
  expect(unarchived.title).toBe("Accessibility Inspector");
  expect(unarchived.count).toBe(42);
  expect(unarchived.active).toBe(true);
  expect(unarchived.empty).toBeNull();
  expect(unarchived.token).toEqual(new Uint8Array([0xca, 0xfe, 0xba, 0xbe]));
  expect((unarchived.when as Date).toISOString()).toBe("2025-11-01T08:00:00.000Z");
  expect(unarchived.items).toEqual(["one", 2, false, { nestedKey: "nestedVal" }]);

  // Hand-built NSKeyedArchiver with NSMutableData, NSMutableString, custom class, and cycle
  const customBplist = encodeBplist({
    $version: 100_000,
    $archiver: "NSKeyedArchiver",
    $top: { root: plistUid(1) },
    $objects: [
      "$null",
      {
        $class: plistUid(2),
        name: plistUid(3),
        rawBytes: plistUid(4),
        selfRef: plistUid(1),
        nothing: plistUid(0),
      },
      { $classname: "AXCustomAuditObject", $classes: ["AXCustomAuditObject", "NSObject"] },
      { $class: plistUid(5), "NS.string": "Mutable Label" },
      { $class: plistUid(6), "NS.data": new Uint8Array([9, 8, 7]) },
      { $classname: "NSMutableString", $classes: ["NSMutableString", "NSString", "NSObject"] },
      { $classname: "NSMutableData", $classes: ["NSMutableData", "NSData", "NSObject"] },
    ],
  });

  const decodedCustom = unarchiveKeyedObject(customBplist) as Record<string, unknown>;
  expect(decodedCustom.$class).toBe("AXCustomAuditObject");
  expect(decodedCustom.name).toBe("Mutable Label");
  expect(decodedCustom.rawBytes).toEqual(new Uint8Array([9, 8, 7]));
  expect(decodedCustom.nothing).toBeNull();
  expect(decodedCustom.selfRef).toBe(decodedCustom);
});

test("PrimitiveDictionary encodes and decodes all type codes including alt i64", () => {
  const archivedDict = archiveKeyedObject({ hello: "world", n: 7 });
  const entries: DtxPrimitivePair[] = [
    { key: null, value: { type: "string", value: "utf8-🚀" } },
    { key: "archived", value: { type: "buffer", value: archivedDict } },
    { key: "raw", value: { type: "buffer", value: new Uint8Array([1, 2, 3, 4]) } },
    { key: "neg32", value: { type: "i32", value: -123_456 } },
    { key: "big64", value: { type: "i64", value: 0x0102_0304_0506_0708n } },
    { key: "ratio", value: { type: "f64", value: -98.75 } },
    { key: null, value: { type: "null" } },
  ];

  const wire = encodePrimitiveDictionary(entries);
  const view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
  expect(view.getUint32(0, true)).toBe(DTX_PRIMITIVE_DICT_MAGIC);
  expect(view.getUint32(4, true)).toBe(0);
  expect(Number(view.getBigUint64(8, true))).toBe(wire.byteLength - 16);

  const decoded = decodePrimitiveDictionary(wire);
  expect(decoded).toHaveLength(7);
  expect(decoded[0]).toEqual({ key: null, value: { type: "string", value: "utf8-🚀" } });
  expect(decoded[1]?.key).toBe("archived");
  expect(decoded[1]?.value.type).toBe("buffer");
  if (decoded[1]?.value.type === "buffer") {
    expect(decoded[1].value.decoded).toEqual({ hello: "world", n: 7 });
  }
  expect(decoded[2]).toEqual({
    key: "raw",
    value: { type: "buffer", value: new Uint8Array([1, 2, 3, 4]) },
  });
  expect(decoded[3]).toEqual({ key: "neg32", value: { type: "i32", value: -123_456 } });
  expect(decoded[4]).toEqual({
    key: "big64",
    value: { type: "i64", value: 0x0102_0304_0506_0708n },
  });
  expect(decoded[5]).toEqual({ key: "ratio", value: { type: "f64", value: -98.75 } });
  expect(decoded[6]).toEqual({ key: null, value: { type: "null" } });

  // Verify decoding alt int64 code (4) as well
  const altBuf = new Uint8Array(16 + 4 + 12);
  const altView = new DataView(altBuf.buffer);
  altView.setUint32(0, DTX_PRIMITIVE_DICT_MAGIC, true);
  altView.setBigUint64(8, 16n, true);
  altView.setUint32(16, 10, true); // PNULL key
  altView.setUint32(20, DTX_PRIM_INT64_ALT, true);
  altView.setBigInt64(24, -999_999_999_999n, true);
  expect(decodePrimitiveDictionary(altBuf)).toEqual([
    { key: null, value: { type: "i64", value: -999_999_999_999n } },
  ]);

  // Verify real iOS 18.7 PrimitiveDictionary magic 0x3f0 (same low byte 0xf0)
  const ios18Buf = encodePrimitiveDictionary([{ key: "k", value: { type: "i32", value: 157 } }]);
  new DataView(ios18Buf.buffer, ios18Buf.byteOffset, ios18Buf.byteLength).setUint32(0, 0x3f0, true);
  expect(decodePrimitiveDictionary(ios18Buf)).toEqual([
    { key: "k", value: { type: "i32", value: 157 } },
  ]);

  const badMagicBuf = ios18Buf.slice();
  new DataView(badMagicBuf.buffer).setUint32(0, 0x3f1, true);
  expect(() => decodePrimitiveDictionary(badMagicBuf)).toThrow(/magic/i);
});

test("DTX framing round-trips single-fragment, Apple header-only multi-fragment, and data-bearing multi-fragment", () => {
  const dispatchWire = encodeDtxDispatch(
    7,
    0,
    "deviceInspectorMoveWithOptions:",
    [{ ObjectType: "passthrough", Value: { direction: 5, includeContainers: 1 } }],
    true,
  );
  const headerView = new DataView(
    dispatchWire.buffer,
    dispatchWire.byteOffset,
    dispatchWire.byteLength,
  );
  expect(headerView.getUint32(0, true)).toBe(DTX_MAGIC);
  expect(headerView.getUint32(4, true)).toBe(DTX_FRAGMENT_HEADER_SIZE);

  const decodedDispatch = decodeDtxMessage(dispatchWire);
  expect(decodedDispatch.identifier).toBe(7);
  expect(decodedDispatch.channelCode).toBe(0);
  expect(decodedDispatch.expectsReply).toBe(true);
  expect(decodedDispatch.msgType).toBe(DTX_MSG_DISPATCH);
  expect(decodedDispatch.selector).toBe("deviceInspectorMoveWithOptions:");
  expect(decodedDispatch.auxValues).toEqual([
    { ObjectType: "passthrough", Value: { direction: 5, includeContainers: 1 } },
  ]);

  // Multi-fragment (Apple header-only fragment 0) fed 1 byte at a time
  const largePayload = "X".repeat(300);
  const fragments = encodeDtxFragments(
    {
      identifier: 11,
      conversationIndex: 1,
      channelCode: 0,
      msgType: DTX_MSG_OBJECT,
      object: { big: largePayload, count: 3 },
    },
    64,
  );
  expect(fragments.length).toBeGreaterThan(3);

  const reader = new DtxFrameReader();
  const collected: DtxDecodedMessage[] = [];
  for (const frag of fragments) {
    for (let i = 0; i < frag.byteLength; i++) {
      collected.push(...reader.push(frag.subarray(i, i + 1)));
    }
  }
  expect(collected).toHaveLength(1);
  expect(collected[0]?.identifier).toBe(11);
  expect(collected[0]?.conversationIndex).toBe(1);
  expect(collected[0]?.object).toEqual({ big: largePayload, count: 3 });

  // Multi-fragment with data-bearing fragment 0 (payload split across fragment 0 and fragment 1)
  const fullSingle = encodeDtxMessage({
    identifier: 22,
    conversationIndex: 0,
    channelCode: 0,
    msgType: DTX_MSG_DATA,
    object: new Uint8Array(100).fill(0xab),
  });
  const rawPayload = fullSingle.subarray(DTX_FRAGMENT_HEADER_SIZE);
  const splitAt = 40;
  const part0 = rawPayload.subarray(0, splitAt);
  const part1 = rawPayload.subarray(splitAt);

  const buildFrag = (index: number, count: number, body: Uint8Array) => {
    const out = new Uint8Array(DTX_FRAGMENT_HEADER_SIZE + body.byteLength);
    const v = new DataView(out.buffer);
    v.setUint32(0, DTX_MAGIC, true);
    v.setUint32(4, DTX_FRAGMENT_HEADER_SIZE, true);
    v.setUint16(8, index, true);
    v.setUint16(10, count, true);
    v.setUint32(12, body.byteLength, true);
    v.setUint32(16, 22, true);
    v.setUint32(20, 0, true);
    v.setInt32(24, 0, true);
    v.setUint32(28, 0, true);
    out.set(body, DTX_FRAGMENT_HEADER_SIZE);
    return out;
  };

  const reassembled = decodeDtxMessage(
    new Uint8Array([...buildFrag(0, 2, part0), ...buildFrag(1, 2, part1)]),
  );
  expect(reassembled.identifier).toBe(22);
  expect(reassembled.msgType).toBe(DTX_MSG_DATA);
  expect(reassembled.object).toEqual(new Uint8Array(100).fill(0xab));
});

test("parseAxRect parses Apple rect strings, objects, and rejects malformed inputs", () => {
  expect(parseAxRect("{{12, 34}, {100, 44}}")).toEqual({ x: 12, y: 34, width: 100, height: 44 });
  expect(parseAxRect("{{-10.5, 20.25}, {1.5e2, 44.5}}")).toEqual({
    x: -10.5,
    y: 20.25,
    width: 150,
    height: 44.5,
  });
  expect(parseAxRect("NSRect: {{0, 5}, {390, 844}}")).toEqual({
    x: 0,
    y: 5,
    width: 390,
    height: 844,
  });
  expect(parseAxRect({ x: 1, y: 2, width: 30, height: 40 })).toEqual({
    x: 1,
    y: 2,
    width: 30,
    height: 40,
  });
  expect(parseAxRect({ origin: { x: 5, y: 10 }, size: { width: 80, height: 20 } })).toEqual({
    x: 5,
    y: 10,
    width: 80,
    height: 20,
  });
  expect(parseAxRect({ ObjectType: "passthrough", Value: "{{3, 4}, {50, 60}}" })).toEqual({
    x: 3,
    y: 4,
    width: 50,
    height: 60,
  });
  expect(parseAxRect({ $class: "NSValue", "NS.rectval": "{{7, 8}, {9, 10}}" })).toEqual({
    x: 7,
    y: 8,
    width: 9,
    height: 10,
  });

  expect(parseAxRect("{{1, 2}, {-10, 20}}")).toBeUndefined();
  expect(parseAxRect("not-a-rect")).toBeUndefined();
  expect(parseAxRect(null)).toBeUndefined();
});

test("deserializeAxObject and parseAxFocusToElement map buttons, text fields, labels, and bitmask traits", () => {
  const buttonFocus = {
    ObjectType: "AXAuditInspectorFocus_v1",
    Value: {
      CaptionTextValue_v1: "Continue",
      SpokenDescriptionValue_v1: "Continue, Button",
      ElementValue_v1: {
        ObjectType: "AXAuditElement_v1",
        Value: {
          PlatformElementValue_v1: new Uint8Array([0x01, 0x02, 0x03, 0x04]),
        },
      },
      InspectorSectionsValue_v1: [
        {
          ObjectType: "AXAuditInspectorSection_v1",
          Value: {
            IdentifierValue_v1: "Basic",
            TitleValue_v1: "Basic",
            ElementAttributesValue_v1: [
              {
                ObjectType: "AXAuditElementAttribute_v1",
                Value: {
                  AttributeNameValue_v1: "Frame",
                  Value_v1: "{{12, 34}, {100, 44}}",
                },
              },
              {
                ObjectType: "AXAuditElementAttribute_v1",
                Value: {
                  AttributeNameValue_v1: "Identifier",
                  Value_v1: "continue_btn",
                },
              },
              {
                ObjectType: "AXAuditElementAttribute_v1",
                Value: {
                  AttributeNameValue_v1: "Traits",
                  Value_v1: ["Button"],
                },
              },
              {
                ObjectType: "AXAuditElementAttribute_v1",
                Value: {
                  AttributeNameValue_v1: "Enabled",
                  Value_v1: 1,
                },
              },
            ],
          },
        },
      ],
    },
  };

  const unwrapped = deserializeAxObject(buttonFocus) as { objectType: string; captionText: string };
  expect(unwrapped.objectType).toBe("AXAuditInspectorFocus_v1");
  expect(unwrapped.captionText).toBe("Continue");

  const buttonEl = parseAxFocusToElement(buttonFocus);
  expect(buttonEl).toEqual({
    text: "Continue",
    desc: "Continue, Button",
    id: "continue_btn",
    center: [62, 56],
    clickable: true,
    focused: false,
    rawLabel: "Continue",
    editable: false,
    platformElement: new Uint8Array([0x01, 0x02, 0x03, 0x04]),
    frame: { x: 12, y: 34, width: 100, height: 44 },
    traits: ["Button"],
  });

  // Editable text field with SettableValue_v1 and Focused=1
  const textFieldFocus = {
    ObjectType: "AXAuditInspectorFocus_v1",
    Value: {
      CaptionTextValue_v1: "Search",
      SpokenDescriptionValue_v1: "Search field",
      ElementValue_v1: {
        ObjectType: "AXAuditElement_v1",
        Value: {
          PlatformElementValue_v1: new Uint8Array([0x05, 0x06]),
        },
      },
      InspectorSectionsValue_v1: [
        {
          ObjectType: "AXAuditInspectorSection_v1",
          Value: {
            IdentifierValue_v1: "Basic",
            TitleValue_v1: "Basic",
            ElementAttributesValue_v1: [
              {
                ObjectType: "AXAuditElementAttribute_v1",
                Value: { AttributeNameValue_v1: "Frame", Value_v1: "{{20, 80}, {350, 40}}" },
              },
              {
                ObjectType: "AXAuditElementAttribute_v1",
                Value: {
                  AttributeNameValue_v1: "Value",
                  Value_v1: "hello world",
                  SettableValue_v1: 1,
                },
              },
              {
                ObjectType: "AXAuditElementAttribute_v1",
                Value: { AttributeNameValue_v1: "Traits", Value_v1: 0x0400 }, // SearchField bit
              },
              {
                ObjectType: "AXAuditElementAttribute_v1",
                Value: { AttributeNameValue_v1: "Focused", Value_v1: true },
              },
            ],
          },
        },
      ],
    },
  };

  const textFieldEl = parseAxFocusToElement(textFieldFocus);
  expect(textFieldEl?.editable).toBe(true);
  expect(textFieldEl?.clickable).toBe(true);
  expect(textFieldEl?.focused).toBe(true);
  expect(textFieldEl?.text).toBe("hello world");
  expect(textFieldEl?.rawLabel).toBe("Search");
  expect(textFieldEl?.center).toEqual([195, 100]);
  expect(textFieldEl?.traits).toEqual(["SearchField"]);

  // Disabled element is not clickable; static text with no id/actions is not clickable
  const disabledFocus = {
    ObjectType: "AXAuditInspectorFocus_v1",
    Value: {
      CaptionTextValue_v1: "Submit",
      Frame: "{{0, 0}, {100, 40}}",
      Traits: ["Button", "NotEnabled"],
    },
  };
  expect(parseAxFocusToElement(disabledFocus)?.clickable).toBe(false);

  const staticLabelFocus = {
    ObjectType: "AXAuditInspectorFocus_v1",
    Value: {
      CaptionTextValue_v1: "Welcome",
      Frame: "{{10, 10}, {200, 30}}",
      Traits: ["StaticText"],
    },
  };
  expect(parseAxFocusToElement(staticLabelFocus)?.clickable).toBe(false);
  expect(parseAxFocusToElement(staticLabelFocus)?.editable).toBe(false);

  // Real iOS 18.7 shape: AccessibilityIdentifier_v1 + captionText role suffixes + AXAction-2010
  const multiPartButton = parseAxFocusToElement({
    ObjectType: "AXAuditInspectorFocus_v1",
    Value: {
      CaptionTextValue_v1: "Wi-Fi, Not Connected, Button",
      ElementValue_v1: {
        ObjectType: "AXAuditElement_v1",
        Value: {
          PlatformElementValue_v1: new Uint8Array([0xaa, 0xbb]),
          AccessibilityIdentifier_v1: "wifi_row",
        },
      },
      InspectorSectionsValue_v1: [],
    },
  });
  expect(multiPartButton).toEqual({
    text: "Wi-Fi, Not Connected",
    desc: "Wi-Fi, Not Connected, Button",
    id: "wifi_row",
    center: [0, 0],
    clickable: true,
    focused: false,
    rawLabel: "Wi-Fi, Not Connected, Button",
    editable: false,
    platformElement: new Uint8Array([0xaa, 0xbb]),
  });

  const headingEl = parseAxFocusToElement({
    ObjectType: "AXAuditInspectorFocus_v1",
    Value: {
      CaptionTextValue_v1: "Settings, Heading",
      ElementValue_v1: {
        ObjectType: "AXAuditElement_v1",
        Value: {
          AccessibilityIdentifier_v1: "settings_heading",
        },
      },
    },
  });
  expect(headingEl?.text).toBe("Settings");
  expect(headingEl?.rawLabel).toBe("Settings, Heading");
  expect(headingEl?.id).toBe("settings_heading");
  expect(headingEl?.clickable).toBe(false);
  expect(headingEl?.editable).toBe(false);

  const switchEl = parseAxFocusToElement({
    ObjectType: "AXAuditInspectorFocus_v1",
    Value: { CaptionTextValue_v1: "Airplane Mode, Off, Switch button" },
  });
  expect(switchEl?.text).toBe("Airplane Mode, Off");
  expect(switchEl?.rawLabel).toBe("Airplane Mode, Off, Switch button");
  expect(switchEl?.clickable).toBe(true);
  expect(switchEl?.editable).toBe(false);

  const backButtonEl = parseAxFocusToElement({
    ObjectType: "AXAuditInspectorFocus_v1",
    Value: { CaptionTextValue_v1: "Settings, Back button" },
  });
  expect(backButtonEl?.text).toBe("Settings");
  expect(backButtonEl?.clickable).toBe(true);
  expect(backButtonEl?.editable).toBe(false);

  const searchFieldEl = parseAxFocusToElement({
    ObjectType: "AXAuditInspectorFocus_v1",
    Value: { CaptionTextValue_v1: "Search Reddit, Search field" },
  });
  expect(searchFieldEl?.text).toBe("Search Reddit");
  expect(searchFieldEl?.rawLabel).toBe("Search Reddit, Search field");
  expect(searchFieldEl?.clickable).toBe(true);
  expect(searchFieldEl?.editable).toBe(true);

  const secureFieldEl = parseAxFocusToElement({
    ObjectType: "AXAuditInspectorFocus_v1",
    Value: { CaptionTextValue_v1: "Password, Secure text field" },
  });
  expect(secureFieldEl?.text).toBe("Password");
  expect(secureFieldEl?.clickable).toBe(true);
  expect(secureFieldEl?.editable).toBe(true);

  const actionOnlyEl = parseAxFocusToElement({
    ObjectType: "AXAuditInspectorFocus_v1",
    Value: {
      CaptionTextValue_v1: "Reddit Post Title",
      InspectorSectionsValue_v1: [
        {
          ObjectType: "AXAuditInspectorSection_v1",
          Value: {
            IdentifierValue_v1: "Actions",
            TitleValue_v1: "Actions",
            ElementAttributesValue_v1: [
              {
                ObjectType: "AXAuditElementAttribute_v1",
                Value: {
                  AttributeNameValue_v1: "AXAction-2010",
                  PerformsActionValue_v1: 1,
                },
              },
            ],
          },
        },
      ],
    },
  });
  expect(actionOnlyEl?.text).toBe("Reddit Post Title");
  expect(actionOnlyEl?.clickable).toBe(true);
  expect(actionOnlyEl?.editable).toBe(false);
});

function frameXmlPlist(xml: string): Uint8Array {
  const body = new TextEncoder().encode(xml);
  const out = new Uint8Array(4 + body.byteLength);
  new DataView(out.buffer).setUint32(0, body.byteLength, false);
  out.set(body, 4);
  return out;
}

async function waitFor(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await Bun.sleep(5);
  }
  throw new Error("Timed out waiting for condition.");
}

test("connectAxAudit performs RSDCheckin, replies 157 to hostApiVersion, walks with direction 4, skips per-element RPCs by default, supports fetchMissingAttributes, and sends devicePerformFinalCleanup", async () => {
  const pe0 = new Uint8Array([0x10, 0x00, 0x00, 0x01]);
  const pe1 = new Uint8Array([0x10, 0x00, 0x00, 0x02]);
  const pe2 = new Uint8Array([0x10, 0x00, 0x00, 0x03]);

  const receivedRsdXmls: string[] = [];
  const receivedSelectors: string[] = [];
  const receivedAcks: DtxDecodedMessage[] = [];
  const receivedReplies: DtxDecodedMessage[] = [];
  const moveDirections: number[] = [];
  const valueForAttributeCalls: string[] = [];
  const setValueCalls: Array<{ pe: Uint8Array; value: unknown; attr: unknown }> = [];
  const activateCalls: Array<{ pe: Uint8Array; action: unknown }> = [];
  let focusIndex = -1;
  let serverMessageId = 100;
  let hostApiVersionId = 0;

  const focuses = [
    // Element 0: real iOS 18.7 shape with AccessibilityIdentifier_v1 and captionText role suffix
    {
      ObjectType: "AXAuditInspectorFocus_v1",
      Value: {
        CaptionTextValue_v1: "Sign In, Button",
        SpokenDescriptionValue_v1: "Sign In, Button",
        ElementValue_v1: {
          ObjectType: "AXAuditElement_v1",
          Value: {
            PlatformElementValue_v1: pe0,
            AccessibilityIdentifier_v1: "sign_in_btn",
          },
        },
        InspectorSectionsValue_v1: [
          {
            ObjectType: "AXAuditInspectorSection_v1",
            Value: {
              IdentifierValue_v1: "Basic",
              TitleValue_v1: "Basic",
              ElementAttributesValue_v1: [
                {
                  ObjectType: "AXAuditElementAttribute_v1",
                  Value: { AttributeNameValue_v1: "Frame", Value_v1: "{{20, 100}, {200, 50}}" },
                },
                {
                  ObjectType: "AXAuditElementAttribute_v1",
                  Value: { AttributeNameValue_v1: "Traits", Value_v1: ["Button"] },
                },
              ],
            },
          },
        ],
      },
    },
    // Element 1: missing Frame, Identifier, Traits -> only fetched when fetchMissingAttributes is true
    {
      ObjectType: "AXAuditInspectorFocus_v1",
      Value: {
        CaptionTextValue_v1: "Email, Text field",
        SpokenDescriptionValue_v1: "Email address",
        ElementValue_v1: {
          ObjectType: "AXAuditElement_v1",
          Value: { PlatformElementValue_v1: pe1 },
        },
        InspectorSectionsValue_v1: [
          {
            ObjectType: "AXAuditInspectorSection_v1",
            Value: {
              IdentifierValue_v1: "Basic",
              TitleValue_v1: "Basic",
              ElementAttributesValue_v1: [
                {
                  ObjectType: "AXAuditElementAttribute_v1",
                  Value: { AttributeNameValue_v1: "Value", SettableValue_v1: 1 },
                },
              ],
            },
          },
        ],
      },
    },
    // Element 2: delivered via multi-fragment DTX dispatch
    {
      ObjectType: "AXAuditInspectorFocus_v1",
      Value: {
        CaptionTextValue_v1: "Header Title, Heading",
        SpokenDescriptionValue_v1: "Header Title, Heading",
        ElementValue_v1: {
          ObjectType: "AXAuditElement_v1",
          Value: { PlatformElementValue_v1: pe2 },
        },
        Frame: "{{0, 44}, {390, 40}}",
        Traits: ["Header"],
      },
    },
  ];

  const { port } = await startTcpServer((socket) => {
    const reader = new DtxFrameReader();
    let rsdDone = false;
    let rsdBuf: Uint8Array = new Uint8Array(0);

    const handleDtxChunk = (bytes: Uint8Array) => {
      const messages = reader.push(bytes);
      for (const msg of messages) {
        if (msg.msgType === DTX_MSG_OK) {
          receivedAcks.push(msg);
          continue;
        }
        if (msg.conversationIndex >= 1) {
          receivedReplies.push(msg);
          continue;
        }
        if (msg.msgType !== DTX_MSG_DISPATCH || !msg.selector) continue;
        receivedSelectors.push(msg.selector);

        if (msg.selector === "deviceSetAppMonitoringEnabled:") {
          socket.write(
            encodeDtxDispatch(
              serverMessageId++,
              0,
              "deviceFrontmostAppPidDidUpdate:frontmostAppPid:",
              [{ ObjectType: "passthrough", Value: "com.example.DemoApp" }, 4242],
              false,
            ),
          );
          continue;
        }

        if (msg.selector === "deviceInspectorMoveWithOptions:") {
          const opts = deserializeAxObject(msg.auxValues[0]) as { direction?: number };
          const dir = opts?.direction ?? -1;
          moveDirections.push(dir);
          focusIndex = (focusIndex + 1) % focuses.length;
          const focusPayload = focuses[focusIndex];
          if (focusIndex === 2) {
            const frags = encodeDtxFragments(
              {
                identifier: serverMessageId++,
                channelCode: 0,
                msgType: DTX_MSG_DISPATCH,
                aux: [
                  {
                    key: null,
                    value: { type: "buffer", value: archiveKeyedObject(focusPayload) },
                  },
                ],
                object: "hostInspectorCurrentElementChanged:",
              },
              80,
            );
            for (const frag of frags) socket.write(frag);
          } else {
            socket.write(
              encodeDtxDispatch(
                serverMessageId++,
                0,
                "hostInspectorCurrentElementChanged:",
                [focusPayload],
                false,
              ),
            );
          }
          continue;
        }

        if (msg.selector === "deviceElement:valueForAttribute:") {
          const el = deserializeAxObject(msg.auxValues[0]) as { platformElement?: Uint8Array };
          const attr = deserializeAxObject(msg.auxValues[1]) as { attributeName?: string };
          if (attr.attributeName) valueForAttributeCalls.push(attr.attributeName);
          const isPe1 =
            el.platformElement !== undefined &&
            el.platformElement.byteLength === pe1.byteLength &&
            el.platformElement.every((b, idx) => b === pe1[idx]);
          let replyVal: unknown = null;
          if (isPe1) {
            if (attr.attributeName === "Frame") replyVal = "{{20, 180}, {300, 44}}";
            if (attr.attributeName === "Identifier") replyVal = "email_input";
            if (attr.attributeName === "Traits") replyVal = ["TextField"];
          }
          socket.write(
            encodeDtxMessage({
              identifier: msg.identifier,
              conversationIndex: 1,
              channelCode: msg.channelCode,
              msgType: DTX_MSG_OBJECT,
              object: { ObjectType: "passthrough", Value: replyVal },
            }),
          );
          continue;
        }

        if (msg.selector === "deviceElement:setValue:attribute:") {
          const el = deserializeAxObject(msg.auxValues[0]) as { platformElement?: Uint8Array };
          const val = deserializeAxObject(msg.auxValues[1]);
          const attr = deserializeAxObject(msg.auxValues[2]);
          if (el.platformElement) {
            setValueCalls.push({ pe: el.platformElement, value: val, attr });
          }
          if (val === "__fail__") {
            socket.write(
              encodeDtxMessage({
                identifier: msg.identifier,
                conversationIndex: 1,
                channelCode: msg.channelCode,
                msgType: DTX_MSG_ERROR,
                object: {
                  NSDomain: "AXAuditErrorDomain",
                  NSCode: 42,
                  NSUserInfo: { NSLocalizedDescription: "Attribute not settable" },
                },
              }),
            );
          } else {
            socket.write(
              encodeDtxMessage({
                identifier: msg.identifier,
                conversationIndex: 1,
                channelCode: msg.channelCode,
                msgType: DTX_MSG_OK,
              }),
            );
          }
          continue;
        }

        if (msg.selector === "deviceElement:performAction:withValue:") {
          const el = deserializeAxObject(msg.auxValues[0]) as { platformElement?: Uint8Array };
          const action = deserializeAxObject(msg.auxValues[1]);
          if (el.platformElement) {
            activateCalls.push({ pe: el.platformElement, action });
          }
          socket.write(
            encodeDtxMessage({
              identifier: msg.identifier,
              conversationIndex: 1,
              channelCode: msg.channelCode,
              msgType: DTX_MSG_OK,
            }),
          );
        }
      }
    };

    socket.on("data", (chunk: Buffer) => {
      const incoming = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (!rsdDone) {
        const merged = new Uint8Array(rsdBuf.byteLength + incoming.byteLength);
        merged.set(rsdBuf, 0);
        merged.set(incoming, rsdBuf.byteLength);
        rsdBuf = merged;
        if (rsdBuf.byteLength < 4) return;
        const len = new DataView(rsdBuf.buffer, rsdBuf.byteOffset, rsdBuf.byteLength).getUint32(
          0,
          false,
        );
        if (rsdBuf.byteLength < 4 + len) return;
        receivedRsdXmls.push(new TextDecoder().decode(rsdBuf.subarray(4, 4 + len)));
        const trailing = rsdBuf.subarray(4 + len);
        rsdDone = true;

        // Send RSDCheckin ack + StartService ack + trailing DTX capabilities & hostApiVersion in one write
        const rsdAck = frameXmlPlist(
          '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>MessageType</key><string>RSDCheckin</string></dict></plist>',
        );
        const startAck = frameXmlPlist(
          '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>MessageType</key><string>StartService</string></dict></plist>',
        );
        const caps = encodeDtxDispatch(
          serverMessageId++,
          0,
          "_notifyOfPublishedCapabilities:",
          [{ "com.apple.private.DTXConnection": 1 }],
          true,
        );
        hostApiVersionId = serverMessageId++;
        const apiVersionReq = encodeDtxDispatch(hostApiVersionId, 0, "hostApiVersion", [], true);
        const combined = new Uint8Array(
          rsdAck.byteLength + startAck.byteLength + caps.byteLength + apiVersionReq.byteLength,
        );
        let offset = 0;
        for (const part of [rsdAck, startAck, caps, apiVersionReq]) {
          combined.set(part, offset);
          offset += part.byteLength;
        }
        socket.write(combined);

        if (trailing.byteLength > 0) handleDtxChunk(trailing);
        return;
      }
      handleDtxChunk(incoming);
    });
  });

  const session = await connectAxAudit("127.0.0.1", port, { timeoutMs: 2_000 });
  expect(session.isOpen).toBe(true);

  expect(receivedRsdXmls).toHaveLength(1);
  expect(receivedRsdXmls[0]).toContain("<key>Request</key><string>RSDCheckin</string>");
  expect(receivedRsdXmls[0]).toContain("<key>Label</key><string>agent-phone</string>");

  // Default fast snapshot: skips per-element valueForAttribute RPCs, walks with direction 4, cleans up
  const fastSnap = await session.snapshot({
    maxElements: 10,
    stepTimeoutMs: 1_000,
    totalTimeoutMs: 5_000,
  });
  expect(fastSnap.app).toBe("com.example.DemoApp");
  expect(fastSnap.elements).toHaveLength(3);

  // Client must NEVER initiate _notifyOfPublishedCapabilities: on real iOS 18.7 axAuditDaemon
  expect(receivedSelectors).not.toContain("_notifyOfPublishedCapabilities:");
  // Move sequence: always direction 4 (Next) from step 0 until looping back to pe0
  expect(moveDirections).toEqual([4, 4, 4, 4]);
  expect(valueForAttributeCalls).toHaveLength(0);
  expect(receivedSelectors).toContain("deviceInspectorShowVisuals:");
  expect(receivedSelectors).toContain("deviceSetAppMonitoringEnabled:");
  expect(receivedSelectors).toContain("deviceInspectorSetMonitoredEventType:");
  await waitFor(() => receivedSelectors.includes("devicePerformFinalCleanup"));
  expect(receivedSelectors).toContain("devicePerformFinalCleanup");
  expect(receivedAcks.length).toBeGreaterThanOrEqual(1);

  const apiVersionReply = receivedReplies.find((r) => r.identifier === hostApiVersionId);
  expect(apiVersionReply?.msgType).toBe(DTX_MSG_OBJECT);
  expect(apiVersionReply?.conversationIndex).toBe(1);
  expect(apiVersionReply?.object).toBe(157);

  expect(fastSnap.elements[0]).toEqual({
    text: "Sign In",
    desc: "Sign In, Button",
    id: "sign_in_btn",
    center: [120, 125],
    clickable: true,
    focused: false,
    rawLabel: "Sign In, Button",
    editable: false,
    platformElement: pe0,
    frame: { x: 20, y: 100, width: 200, height: 50 },
    traits: ["Button"],
  });

  expect(fastSnap.elements[1]).toEqual({
    text: "Email",
    desc: "Email address",
    id: "",
    center: [0, 0],
    clickable: true,
    focused: false,
    rawLabel: "Email, Text field",
    editable: true,
    platformElement: pe1,
  });

  expect(fastSnap.elements[2]).toEqual({
    text: "Header Title",
    desc: "Header Title, Heading",
    id: "",
    center: [195, 64],
    clickable: false,
    focused: false,
    rawLabel: "Header Title, Heading",
    editable: false,
    platformElement: pe2,
    frame: { x: 0, y: 44, width: 390, height: 40 },
    traits: ["Header"],
  });

  // Opt-in fetchMissingAttributes queries Frame, Identifier, and Traits for Element 1
  focusIndex = -1;
  const fullSnap = await session.snapshot({
    maxElements: 10,
    stepTimeoutMs: 1_000,
    totalTimeoutMs: 5_000,
    fetchMissingAttributes: true,
  });
  expect(valueForAttributeCalls).toContain("Frame");
  expect(valueForAttributeCalls).toContain("Identifier");
  expect(valueForAttributeCalls).toContain("Traits");
  expect(fullSnap.elements[1]).toEqual({
    text: "Email",
    desc: "Email address",
    id: "email_input",
    center: [170, 202],
    clickable: true,
    focused: false,
    rawLabel: "Email, Text field",
    editable: true,
    platformElement: pe1,
    frame: { x: 20, y: 180, width: 300, height: 44 },
    traits: ["TextField"],
  });

  expect(await session.frontmostApp()).toBe("com.example.DemoApp");

  await session.setElementValue(pe1, "user@example.com");
  expect(setValueCalls).toHaveLength(1);
  expect(setValueCalls[0]?.pe).toEqual(pe1);
  expect(setValueCalls[0]?.value).toBe("user@example.com");
  expect((setValueCalls[0]?.attr as { attributeName?: string } | undefined)?.attributeName).toBe(
    "Value",
  );

  await expect(session.setElementValue(pe1, "__fail__")).rejects.toThrow(/AXAuditErrorDomain/);

  await session.performActivate(pe0);
  expect(activateCalls).toHaveLength(1);
  expect(activateCalls[0]?.pe).toEqual(pe0);
  expect((activateCalls[0]?.action as { attributeName?: string } | undefined)?.attributeName).toBe(
    "AXAction-2010",
  );

  session.close();
  expect(session.isOpen).toBe(false);
  await expect(session.performActivate(pe0)).rejects.toThrow(/closed/i);
});

test("frontmostApp falls back to deviceRunningApplications, RSDCheckin errors reject cleanly, and handshake times out on silent peer", async () => {
  const { port: appsPort } = await startTcpServer((socket) => {
    const reader = new DtxFrameReader();
    // With rsdCheckin: false, server immediately sends capabilities on TCP accept
    socket.write(encodeDtxDispatch(50, 0, "_notifyOfPublishedCapabilities:", [{}], false));
    socket.on("data", (chunk: Buffer) => {
      for (const msg of reader.push(
        new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
      )) {
        if (msg.selector === "deviceRunningApplications") {
          socket.write(
            encodeDtxMessage({
              identifier: msg.identifier,
              conversationIndex: 1,
              channelCode: 0,
              msgType: DTX_MSG_OBJECT,
              object: {
                ObjectType: "passthrough",
                Value: [
                  { bundleIdentifier: "com.apple.springboard", pid: 100, frontmost: false },
                  { bundleIdentifier: "com.apple.Preferences", pid: 200, frontmost: true },
                ],
              },
            }),
          );
        }
      }
    });
  });

  const session = await connectAxAudit("127.0.0.1", appsPort, {
    timeoutMs: 1_500,
    rsdCheckin: false,
  });
  expect(await session.frontmostApp(1_000)).toBe("com.apple.Preferences");
  session.close();

  // Server returns RSDCheckin error plist -> connectAxAudit rejects with error detail
  const { port: errorPort } = await startTcpServer((socket) => {
    socket.once("data", () => {
      socket.write(
        frameXmlPlist(
          '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Error</key><string>InvalidService</string></dict></plist>',
        ),
      );
    });
  });
  await expect(connectAxAudit("127.0.0.1", errorPort, { timeoutMs: 1_000 })).rejects.toThrow(
    /RSDCheckin failed: InvalidService/,
  );

  // Silent server -> connectAxAudit rejects on timeout
  const { port: silentPort } = await startTcpServer((_socket) => {});
  await expect(connectAxAudit("127.0.0.1", silentPort, { timeoutMs: 120 })).rejects.toThrow(
    /timed out/i,
  );

  // Pre-aborted AbortSignal rejects immediately
  const abortController = new AbortController();
  abortController.abort(new Error("user cancelled"));
  await expect(
    connectAxAudit("127.0.0.1", silentPort, { timeoutMs: 1_000, signal: abortController.signal }),
  ).rejects.toThrow(/user cancelled/);
});

test("DtxFrameReader reassembles interleaved multi-fragment messages by identifier and conversationIndex", () => {
  const fragsA = encodeDtxFragments(
    {
      identifier: 10,
      conversationIndex: 0,
      channelCode: 0,
      msgType: DTX_MSG_OBJECT,
      object: { stream: "A", body: "a".repeat(180) },
    },
    64,
  );
  const fragsB = encodeDtxFragments(
    {
      identifier: 10,
      conversationIndex: 1,
      channelCode: 0,
      msgType: DTX_MSG_OBJECT,
      object: { stream: "B", body: "b".repeat(180) },
    },
    64,
  );

  const reader = new DtxFrameReader();
  const out: DtxDecodedMessage[] = [];
  const maxLen = Math.max(fragsA.length, fragsB.length);
  for (let i = 0; i < maxLen; i++) {
    const a = fragsA[i];
    if (a) out.push(...reader.push(a));
    const b = fragsB[i];
    if (b) out.push(...reader.push(b));
  }

  expect(out).toHaveLength(2);
  expect(out.find((m) => m.conversationIndex === 0)?.object).toEqual({
    stream: "A",
    body: "a".repeat(180),
  });
  expect(out.find((m) => m.conversationIndex === 1)?.object).toEqual({
    stream: "B",
    body: "b".repeat(180),
  });
});
