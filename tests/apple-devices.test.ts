import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as usbmux from "../src/usbmux";

let folder: string;

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "agent-phone-xcode-test-"));
  await mkdir(join(folder, "usr/bin"), { recursive: true });
  await Bun.write(join(folder, "usr/bin/xcodebuild"), "");
  const fake = join(folder, "xcrun");
  await Bun.write(
    fake,
    `#!/usr/bin/env bun
const [tool, ...args] = process.argv.slice(2);
if (tool === process.env.FAIL_TOOL) throw Error(tool + " failed during discovery");
if (tool === "simctl") console.log(process.env.SIMULATORS);
else if (tool === "devicectl") {
  await Bun.write(args[args.indexOf("--json-output") + 1], process.env.PHONES);
} else throw Error("Unexpected tool");
`,
  );
  await chmod(fake, 0o755);
});

afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
});

function fixtureSimulator(
  udid: string,
  model: string,
  state: string,
  available = true,
  name = "Custom name",
) {
  return {
    udid,
    name,
    state,
    isAvailable: available,
    deviceTypeIdentifier: `com.apple.CoreSimulator.SimDeviceType.${model}`,
  };
}

function buildFixtures() {
  const hardware = {
    udid: "00008101-000123450000021E",
    productType: "iPhone15,3",
    marketingName: "iPhone 14 Pro Max",
    reality: "physical",
  };
  const connection = { pairingState: "paired", transportType: "wired", tunnelState: "connected" };
  const deviceProps = {
    name: "Lab iPhone",
    osVersionNumber: "18.3.1",
    developerModeStatus: "enabled",
  };
  const devices = [
    { identifier: "coredevice-id", properties: { hardware, connection, device: deviceProps } },
    {
      identifier: "older-schema",
      hardwareProperties: { ...hardware, udid: "legacy-udid" },
      connectionProperties: { pairingState: "paired", transportType: "wired" },
      deviceProperties: { name: "Legacy Phone", osVersionNumber: "17.6" },
    },
    {
      identifier: "dev-mode-off",
      hardwareProperties: { ...hardware, udid: "devmode-udid" },
      connectionProperties: connection,
      deviceProperties: {
        name: "No Dev Mode",
        osVersionNumber: "18.2",
        developerModeStatus: "disabled",
      },
    },
    {
      identifier: "unpaired-usb",
      properties: {
        hardware: { ...hardware, udid: "unpaired-udid" },
        connection: { pairingState: "unpaired", transportType: "wired" },
        device: { name: "Fresh iPhone", osVersionNumber: "18.0" },
      },
    },
    {
      hardwareProperties: { ...hardware, udid: undefined },
      connectionProperties: connection,
      identifier: "unusable",
    },
    { properties: { hardware, connection: { ...connection, transportType: "localNetwork" } } },
    { properties: { hardware: { ...hardware, productType: "iPad16,4" }, connection } },
    { properties: { hardware: { ...hardware, reality: "virtual" }, connection } },
  ];
  const simDevices = {
    "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [
      fixtureSimulator("booted-id", "iPhone-16", "Booted", true, "iPhone 16 Sim"),
      fixtureSimulator("off-id", "iPhone-15", "Shutdown", true, "iPhone 15 Sim"),
      fixtureSimulator("tablet-id", "iPad-Pro", "Booted", true, "iPad Pro"),
      fixtureSimulator("gone-id", "iPhone-15", "Shutdown", false, "Unavailable"),
    ],
  };
  return { devices, simDevices };
}

async function runScript(script: string, extraEnv: Record<string, string> = {}) {
  const { devices, simDevices } = buildFixtures();
  const proc = Bun.spawn([process.execPath, "-e", script], {
    cwd: join(import.meta.dir, ".."),
    env: {
      ...process.env,
      PATH: `${folder}:${process.env.PATH}`,
      DEVELOPER_DIR: folder,
      FAIL_TOOL: "",
      SIMULATORS: JSON.stringify({ devices: simDevices }),
      PHONES: JSON.stringify({ result: { devices } }),
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, out, error] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (status !== 0) throw new Error(error);
  return JSON.parse(out);
}

function discover(kind?: "usb" | "simulator", failTool?: string) {
  return runScript(
    `import * as appleDevices from "./src/apple-devices"; console.log(JSON.stringify(await appleDevices.list(${JSON.stringify(kind)})))`,
    failTool ? { FAIL_TOOL: failTool } : {},
  );
}

test("Xcode discovery returns simulators with osVersion and wired USB iPhones including unpaired and disabled developer mode", async () => {
  expect(await discover()).toEqual([
    {
      serial: "ios-sim:booted-id",
      name: "iPhone 16 Sim",
      model: "iPhone 16",
      platform: "ios",
      kind: "simulator",
      osVersion: "18.2",
      state: "device",
      problem: null,
    },
    {
      serial: "ios-sim:off-id",
      name: "iPhone 15 Sim",
      model: "iPhone 15",
      platform: "ios",
      kind: "simulator",
      osVersion: "18.2",
      state: "shutdown",
      problem: "shutdown",
    },
    {
      serial: "ios:00008101-000123450000021E",
      name: "Lab iPhone",
      model: "iPhone 14 Pro Max",
      platform: "ios",
      kind: "usb",
      osVersion: "18.3.1",
      state: "device",
      problem: null,
    },
    {
      serial: "ios:legacy-udid",
      name: "Legacy Phone",
      model: "iPhone 14 Pro Max",
      platform: "ios",
      kind: "usb",
      osVersion: "17.6",
      state: "device",
      problem: null,
    },
    {
      serial: "ios:devmode-udid",
      name: "No Dev Mode",
      model: "iPhone 14 Pro Max",
      platform: "ios",
      kind: "usb",
      osVersion: "18.2",
      state: "unauthorized",
      problem: "developer_mode_disabled",
    },
    {
      serial: "ios:unpaired-udid",
      name: "Fresh iPhone",
      model: "iPhone 14 Pro Max",
      platform: "ios",
      kind: "usb",
      osVersion: "18.0",
      state: "unauthorized",
      problem: "unpaired",
    },
  ]);
});

test("parses Xcode 27.1 devicectl properties.state and properties.software without deprecated deviceProperties", async () => {
  const xcode27Devices = [
    {
      identifier: "xcode27-devmode-off",
      properties: {
        hardware: {
          udid: "00008020-0011223344556677",
          productType: "iPhone11,8",
          marketingName: "iPhone XR",
          reality: "physical",
        },
        connection: {
          pairingState: "paired",
          transportType: "wired",
          state: "connected",
          tunnelState: "unavailable",
        },
        state: {
          name: "iPhone",
          bootState: "booted",
          developerModeStatus: { disabled: {} },
        },
        software: {
          osVersionNumber: { stringValue: "18.7.12" },
        },
      },
    },
    {
      identifier: "xcode27-devmode-on",
      properties: {
        hardware: {
          udid: "00008020-0099887766554433",
          productType: "iPhone11,8",
          marketingName: "iPhone XR",
          reality: "physical",
        },
        connection: {
          pairingState: "paired",
          transportType: "wired",
          state: "connected",
          tunnelState: "connected",
        },
        state: {
          name: "iPhone Ready",
          bootState: "booted",
          developerModeStatus: { enabled: {} },
        },
        software: {
          osVersionNumber: { stringValue: "18.7.12" },
        },
      },
    },
  ];
  const found = await runScript(
    'import * as appleDevices from "./src/apple-devices"; console.log(JSON.stringify(await appleDevices.list("usb")))',
    { PHONES: JSON.stringify({ result: { devices: xcode27Devices } }) },
  );
  expect(found).toEqual([
    {
      serial: "ios:00008020-0011223344556677",
      name: "iPhone",
      model: "iPhone XR",
      platform: "ios",
      kind: "usb",
      osVersion: "18.7.12",
      state: "unauthorized",
      problem: "developer_mode_disabled",
    },
    {
      serial: "ios:00008020-0099887766554433",
      name: "iPhone Ready",
      model: "iPhone XR",
      platform: "ios",
      kind: "usb",
      osVersion: "18.7.12",
      state: "device",
      problem: null,
    },
  ]);
});

test("direct discovery skips the unused Xcode tool", async () => {
  expect(await discover("simulator", "devicectl")).toHaveLength(2);
  expect(await discover("usb", "simctl")).toHaveLength(4);
});

test("a failing Xcode discovery does not report an empty device list", async () => {
  await expect(discover("usb", "devicectl")).rejects.toThrow("devicectl failed during discovery");
});

test("listAllDevices falls back to Apple devices when ADB is unreachable and isolates targets", async () => {
  const all = await runScript(
    'import { listAllDevices } from "./src/devices"; console.log(JSON.stringify(await listAllDevices(false)))',
    { AGENT_PHONE_ADB_HOST: "127.0.0.1", AGENT_PHONE_ADB_PORT: "1" },
  );
  expect(all).toHaveLength(6);

  const simOnly = await runScript(
    'import { listAllDevices } from "./src/devices"; console.log(JSON.stringify(await listAllDevices(false, "ios-sim:booted-id")))',
    { AGENT_PHONE_ADB_HOST: "127.0.0.1", AGENT_PHONE_ADB_PORT: "1", FAIL_TOOL: "devicectl" },
  );
  expect(simOnly).toHaveLength(2);

  await expect(
    runScript(
      'import { listAllDevices } from "./src/devices"; console.log(JSON.stringify(await listAllDevices(false)))',
      {
        AGENT_PHONE_ADB_HOST: "127.0.0.1",
        AGENT_PHONE_ADB_PORT: "1",
        DEVELOPER_DIR: "/Library/Developer/CommandLineTools",
        AGENT_PHONE_USBMUX_SOCKET: join(folder, "missing-usbmuxd"),
      },
    ),
  ).rejects.toThrow();
});

test("listAllDevices uses usbmuxd fast path for non-probe USB iOS checks and falls back cleanly", async () => {
  const sockPath = join(folder, "usbmuxd-fast");
  const muxServer = await new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
    const srv = createServer((client) => {
      let buf: Buffer = Buffer.alloc(0);
      client.on("data", (chunk: Buffer) => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        if (buf.length < 16) return;
        const total = buf.readUInt32LE(0);
        if (buf.length < total) return;
        const tag = buf.readUInt32LE(12);
        const req = usbmux.parseXmlPlist(buf.subarray(16, total).toString("utf8")) as Record<
          string,
          unknown
        >;
        buf = Buffer.alloc(0);
        if (req.MessageType === "ListDevices") {
          const xml = [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
            '<plist version="1.0"><dict><key>DeviceList</key><array><dict><key>DeviceID</key><integer>9</integer><key>Properties</key><dict><key>ConnectionType</key><string>USB</string><key>DeviceID</key><integer>9</integer><key>SerialNumber</key><string>00008101000123450000021e</string></dict></dict></array></dict></plist>',
          ].join("\n");
          const body = Buffer.from(xml, "utf8");
          const header = Buffer.alloc(16);
          header.writeUInt32LE(16 + body.length, 0);
          header.writeUInt32LE(1, 4);
          header.writeUInt32LE(8, 8);
          header.writeUInt32LE(tag, 12);
          client.write(Buffer.concat([header, body]));
        }
      });
    });
    srv.on("error", reject);
    srv.listen(sockPath, () => resolve(srv));
  });

  try {
    // Fast path: probe=false matches hyphen-insensitively via usbmuxd without invoking devicectl.
    const fast = await runScript(
      'import { listAllDevices } from "./src/devices"; console.log(JSON.stringify(await listAllDevices(false, "ios:00008101-000123450000021E")))',
      { AGENT_PHONE_USBMUX_SOCKET: sockPath, FAIL_TOOL: "devicectl" },
    );
    expect(fast).toEqual([
      {
        serial: "ios:00008101-000123450000021E",
        model: "",
        platform: "ios",
        kind: "usb",
        state: "device",
        problem: null,
      },
    ]);

    // probe=true always runs full devicectl discovery.
    await expect(
      runScript(
        'import { listAllDevices } from "./src/devices"; console.log(JSON.stringify(await listAllDevices(true, "ios:00008101-000123450000021E")))',
        { AGENT_PHONE_USBMUX_SOCKET: sockPath, FAIL_TOOL: "devicectl" },
      ),
    ).rejects.toThrow("devicectl failed during discovery");

    const probed = await runScript(
      'import { listAllDevices } from "./src/devices"; console.log(JSON.stringify(await listAllDevices(true, "ios:00008101-000123450000021E")))',
      { AGENT_PHONE_USBMUX_SOCKET: sockPath },
    );
    expect(probed).toHaveLength(4);
    expect(probed[0]).toMatchObject({
      serial: "ios:00008101-000123450000021E",
      name: "Lab iPhone",
      model: "iPhone 14 Pro Max",
      osVersion: "18.3.1",
    });

    // Missing UDID in usbmuxd falls back to devicectl.
    const missingFallback = await runScript(
      'import { listAllDevices } from "./src/devices"; console.log(JSON.stringify(await listAllDevices(false, "ios:legacy-udid")))',
      { AGENT_PHONE_USBMUX_SOCKET: sockPath },
    );
    expect(missingFallback).toHaveLength(4);
    await expect(
      runScript(
        'import { listAllDevices } from "./src/devices"; console.log(JSON.stringify(await listAllDevices(false, "ios:legacy-udid")))',
        { AGENT_PHONE_USBMUX_SOCKET: sockPath, FAIL_TOOL: "devicectl" },
      ),
    ).rejects.toThrow("devicectl failed during discovery");

    // Unavailable usbmuxd socket falls back cleanly to devicectl.
    const noSocketFallback = await runScript(
      'import { listAllDevices } from "./src/devices"; console.log(JSON.stringify(await listAllDevices(false, "ios:00008101-000123450000021E")))',
      { AGENT_PHONE_USBMUX_SOCKET: join(folder, "missing-usbmuxd") },
    );
    expect(noSocketFallback).toHaveLength(4);
  } finally {
    await new Promise<void>((resolve) => muxServer.close(() => resolve()));
  }
});

test("non-Xcode hosts discover attached USB iPhones via usbmuxd and return [] when socket is absent", async () => {
  const sockPath = join(folder, "usbmuxd-non-xcode");
  const muxServer = await new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
    const server = createServer((client) => {
      let buffer: Buffer = Buffer.alloc(0);
      client.on("data", (chunk: Buffer) => {
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
        if (buffer.length < 16) return;
        const total = buffer.readUInt32LE(0);
        if (buffer.length < total) return;
        const tag = buffer.readUInt32LE(12);
        const request = usbmux.parseXmlPlist(buffer.subarray(16, total).toString("utf8")) as Record<
          string,
          unknown
        >;
        buffer = Buffer.alloc(0);
        if (request.MessageType === "ListDevices") {
          const xml = [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
            '<plist version="1.0"><dict><key>DeviceList</key><array><dict><key>DeviceID</key><integer>3</integer><key>Properties</key><dict><key>ConnectionType</key><string>USB</string><key>DeviceID</key><integer>3</integer><key>SerialNumber</key><string>00008020-00063DD81AB9002E</string></dict></dict></array></dict></plist>',
          ].join("\n");
          const body = Buffer.from(xml, "utf8");
          const header = Buffer.alloc(16);
          header.writeUInt32LE(16 + body.length, 0);
          header.writeUInt32LE(1, 4);
          header.writeUInt32LE(8, 8);
          header.writeUInt32LE(tag, 12);
          client.write(Buffer.concat([header, body]));
        }
      });
    });
    server.on("error", reject);
    server.listen(sockPath, () => resolve(server));
  });

  const nonXcodeEnv = {
    DEVELOPER_DIR: "/Library/Developer/CommandLineTools",
    AGENT_PHONE_USBMUX_SOCKET: sockPath,
    AGENT_PHONE_ADB_HOST: "127.0.0.1",
    AGENT_PHONE_ADB_PORT: "1",
  };
  const expectedDevice = [
    {
      serial: "ios:00008020-00063DD81AB9002E",
      name: "",
      model: "iPhone",
      platform: "ios",
      kind: "usb",
      osVersion: "",
      state: "device",
    },
  ];

  try {
    expect(
      await runScript(
        'import * as appleDevices from "./src/apple-devices"; console.log(JSON.stringify(await appleDevices.list()))',
        nonXcodeEnv,
      ),
    ).toEqual(expectedDevice);

    expect(
      await runScript(
        'import * as appleDevices from "./src/apple-devices"; console.log(JSON.stringify(await appleDevices.list("usb")))',
        nonXcodeEnv,
      ),
    ).toEqual(expectedDevice);

    expect(
      await runScript(
        'import * as appleDevices from "./src/apple-devices"; console.log(JSON.stringify(await appleDevices.list("simulator")))',
        nonXcodeEnv,
      ),
    ).toEqual([]);

    expect(
      await runScript(
        'import { listAllDevices } from "./src/devices"; console.log(JSON.stringify(await listAllDevices(false)))',
        nonXcodeEnv,
      ),
    ).toEqual(expectedDevice);

    expect(
      await runScript(
        'import * as appleDevices from "./src/apple-devices"; console.log(JSON.stringify(await appleDevices.list()))',
        {
          ...nonXcodeEnv,
          AGENT_PHONE_USBMUX_SOCKET: join(folder, "missing-usbmuxd"),
        },
      ),
    ).toEqual([]);
  } finally {
    await new Promise<void>((resolve) => muxServer.close(() => resolve()));
  }
});
