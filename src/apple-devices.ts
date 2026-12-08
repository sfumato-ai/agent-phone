import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import * as env from "./env";
import type { DeviceInfo } from "./types";
import * as usbmux from "./usbmux";

const exec = promisify(execFile);

export async function developerDirectory(): Promise<string | undefined> {
  const selected = env.developerDir();
  if (selected?.endsWith("/CommandLineTools")) return undefined;
  if (selected) {
    const directory = selected.endsWith(".app") ? join(selected, "Contents/Developer") : selected;
    if (!(await Bun.file(join(directory, "usr/bin/xcodebuild")).exists())) {
      throw new Error("Invalid DEVELOPER_DIR: select a full Xcode installation.");
    }
    return directory;
  }
  if (process.platform !== "darwin") return undefined;
  const active = await exec("/usr/bin/xcode-select", ["-p"]).then(
    (reply) => reply.stdout.trim(),
    () => "",
  );
  for (const directory of [active, "/Applications/Xcode.app/Contents/Developer"]) {
    if (directory && (await Bun.file(join(directory, "usr/bin/simctl")).exists())) return directory;
  }
  return undefined;
}

type Simulator = {
  deviceTypeIdentifier?: string;
  udid: string;
  name?: string;
  state: string;
  isAvailable: boolean;
};

function parseSimulatorOsVersion(runtime: string): string {
  const match = /iOS[\s-](\d+(?:[.-]\d+)*)$/i.exec(runtime.trim());
  return match?.[1]?.replaceAll("-", ".") ?? "";
}

async function simulators(directory: string): Promise<DeviceInfo[]> {
  const { stdout } = await exec("xcrun", ["simctl", "list", "devices", "available", "--json"], {
    env: env.withDeveloperDir(directory),
    timeout: 15_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const result: { devices: Record<string, Simulator[]> } = JSON.parse(stdout);
  const phones: DeviceInfo[] = [];
  for (const [runtime, entries] of Object.entries(result.devices)) {
    const osVersion = parseSimulatorOsVersion(runtime);
    for (const simulator of entries) {
      if (
        !simulator.isAvailable ||
        !simulator.deviceTypeIdentifier?.startsWith("com.apple.CoreSimulator.SimDeviceType.iPhone-")
      ) {
        continue;
      }
      const model = simulator.deviceTypeIdentifier.split(".").at(-1)?.replaceAll("-", " ") ?? "";
      const state = simulator.state === "Booted" ? "device" : simulator.state.toLowerCase();
      phones.push({
        serial: `ios-sim:${simulator.udid}`,
        name: simulator.name ?? "",
        model,
        platform: "ios",
        kind: "simulator",
        osVersion,
        state,
        problem: state === "device" ? null : state,
      });
    }
  }
  return phones;
}

type Hardware = {
  udid?: string;
  productType?: string;
  marketingName?: string;
  reality?: string;
};

type DeveloperModeStatus = string | { disabled?: object; enabled?: object };

type OsVersionNumber = string | { stringValue?: string };

type Connection = {
  pairingState?: string;
  transportType?: string;
  state?: string;
  tunnelState?: string;
};

type DeviceState = {
  name?: string;
  bootState?: string;
  developerModeStatus?: DeveloperModeStatus;
};

type Software = {
  osVersionNumber?: OsVersionNumber;
};

type DeviceProperties = {
  name?: string;
  osVersionNumber?: OsVersionNumber;
  developerModeStatus?: DeveloperModeStatus;
};

type Physical = {
  state?: string;
  properties?: {
    hardware?: Hardware;
    connection?: Connection;
    state?: DeviceState;
    software?: Software;
    device?: DeviceProperties;
  };
  hardwareProperties?: Hardware;
  connectionProperties?: Connection;
  deviceProperties?: DeviceProperties;
};

function isDeveloperModeDisabled(status?: DeveloperModeStatus): boolean {
  return (
    status === "disabled" || (typeof status === "object" && status !== null && "disabled" in status)
  );
}

function parseOsVersionNumber(version?: OsVersionNumber): string {
  if (typeof version === "string") return version;
  return version?.stringValue ?? "";
}

async function usbPhones(directory: string): Promise<DeviceInfo[]> {
  const temp = await mkdtemp(join(tmpdir(), "agent-phone-xcode-"));
  const path = join(temp, "devices.json");
  try {
    await exec(
      "xcrun",
      ["devicectl", "list", "devices", "--quiet", "--timeout", "12", "--json-output", path],
      {
        env: env.withDeveloperDir(directory),
        timeout: 15_000,
      },
    );
    const report: { result: { devices: Physical[] } } = JSON.parse(await readFile(path, "utf8"));
    const phones: DeviceInfo[] = [];
    for (const device of report.result.devices) {
      const hardware = device.properties?.hardware ?? device.hardwareProperties;
      const connection = device.properties?.connection ?? device.connectionProperties;
      const deviceState = device.properties?.state;
      const software = device.properties?.software;
      const deviceProperties = device.properties?.device ?? device.deviceProperties;
      if (
        !hardware?.udid ||
        !hardware.productType?.startsWith("iPhone") ||
        (hardware.reality && hardware.reality !== "physical")
      ) {
        continue;
      }
      if (connection?.transportType !== "wired") continue;

      const developerModeStatus =
        deviceState?.developerModeStatus ?? deviceProperties?.developerModeStatus;
      let state: string;
      let problem: string | null;
      if (connection.pairingState !== "paired") {
        state = "unauthorized";
        problem = "unpaired";
      } else if (isDeveloperModeDisabled(developerModeStatus)) {
        state = "unauthorized";
        problem = "developer_mode_disabled";
      } else {
        const reachable =
          device.state === "available" ||
          device.state === "connected" ||
          connection.state === "available" ||
          connection.state === "connected" ||
          connection.tunnelState !== "unavailable" ||
          deviceState !== undefined ||
          deviceProperties !== undefined;
        state = reachable ? "device" : "offline";
        problem = reachable ? null : "offline";
      }

      phones.push({
        serial: `ios:${hardware.udid}`,
        name: deviceState?.name ?? deviceProperties?.name ?? "",
        model: hardware.marketingName ?? hardware.productType,
        platform: "ios",
        kind: "usb",
        osVersion:
          parseOsVersionNumber(software?.osVersionNumber) ||
          parseOsVersionNumber(deviceProperties?.osVersionNumber),
        state,
        problem,
      });
    }
    return phones;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function listUsbmuxPhones(): Promise<DeviceInfo[]> {
  try {
    const entries = await usbmux.listDevices(env.usbmuxSocket(), 500);
    return entries.map((entry) => ({
      serial: `ios:${entry.udid}`,
      name: "",
      model: "iPhone",
      platform: "ios",
      kind: "usb",
      osVersion: "",
      state: "device",
    }));
  } catch {
    return [];
  }
}

export async function list(kind?: "simulator" | "usb"): Promise<DeviceInfo[]> {
  const directory = await developerDirectory();
  if (!directory) {
    if (kind === "simulator") return [];
    return listUsbmuxPhones();
  }
  if (kind === "simulator") return simulators(directory);
  if (kind === "usb") return usbPhones(directory);
  const [simulatorDevices, usbDevices] = await Promise.all([
    simulators(directory),
    usbPhones(directory),
  ]);
  return [...simulatorDevices, ...usbDevices];
}
