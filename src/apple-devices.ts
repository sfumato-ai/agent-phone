import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { DeviceInfo } from "./types";

const exec = promisify(execFile);

export async function appleDeveloperDirectory(): Promise<string | undefined> {
  const selected = process.env.DEVELOPER_DIR;
  if (selected?.endsWith("/CommandLineTools")) return undefined;
  if (selected) {
    const dir = selected.endsWith(".app") ? join(selected, "Contents/Developer") : selected;
    if (!(await Bun.file(join(dir, "usr/bin/xcodebuild")).exists())) {
      throw new Error("Invalid DEVELOPER_DIR: select a full Xcode installation.");
    }
    return dir;
  }
  if (process.platform !== "darwin") return undefined;
  const active = await exec("/usr/bin/xcode-select", ["-p"]).then(
    (r) => r.stdout.trim(),
    () => "",
  );
  for (const dir of [active, "/Applications/Xcode.app/Contents/Developer"]) {
    if (dir && (await Bun.file(join(dir, "usr/bin/simctl")).exists())) return dir;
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

async function simulators(dir: string): Promise<DeviceInfo[]> {
  const { stdout } = await exec("xcrun", ["simctl", "list", "devices", "available", "--json"], {
    env: { ...process.env, DEVELOPER_DIR: dir },
    timeout: 15_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const result: { devices: Record<string, Simulator[]> } = JSON.parse(stdout);
  const phones: DeviceInfo[] = [];
  for (const [runtime, list] of Object.entries(result.devices)) {
    const osVersion = parseSimulatorOsVersion(runtime);
    for (const d of list) {
      if (
        !d.isAvailable ||
        !d.deviceTypeIdentifier?.startsWith("com.apple.CoreSimulator.SimDeviceType.iPhone-")
      ) {
        continue;
      }
      const model = d.deviceTypeIdentifier.split(".").at(-1)?.replaceAll("-", " ") ?? "";
      const state = d.state === "Booted" ? "device" : d.state.toLowerCase();
      phones.push({
        serial: `ios-sim:${d.udid}`,
        name: d.name ?? "",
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

type Connection = {
  pairingState?: string;
  transportType?: string;
  tunnelState?: string;
};

type DeviceProperties = {
  name?: string;
  osVersionNumber?: string;
  developerModeStatus?: string;
};

type Physical = {
  state?: string;
  properties?: {
    hardware?: Hardware;
    connection?: Connection;
    device?: DeviceProperties;
  };
  hardwareProperties?: Hardware;
  connectionProperties?: Connection;
  deviceProperties?: DeviceProperties;
};

async function usbPhones(dir: string): Promise<DeviceInfo[]> {
  const temp = await mkdtemp(join(tmpdir(), "agent-phone-xcode-"));
  const path = join(temp, "devices.json");
  try {
    await exec(
      "xcrun",
      ["devicectl", "list", "devices", "--quiet", "--timeout", "12", "--json-output", path],
      {
        env: { ...process.env, DEVELOPER_DIR: dir },
        timeout: 15_000,
      },
    );
    const report: { result: { devices: Physical[] } } = JSON.parse(await readFile(path, "utf8"));
    const phones: DeviceInfo[] = [];
    for (const device of report.result.devices) {
      const hw = device.properties?.hardware ?? device.hardwareProperties;
      const connection = device.properties?.connection ?? device.connectionProperties;
      const dev = device.properties?.device ?? device.deviceProperties;
      if (
        !hw?.udid ||
        !hw.productType?.startsWith("iPhone") ||
        (hw.reality && hw.reality !== "physical")
      ) {
        continue;
      }
      if (connection?.transportType !== "wired") continue;

      let state: string;
      let problem: string | null;
      if (connection.pairingState !== "paired") {
        state = "unauthorized";
        problem = "unpaired";
      } else if (dev?.developerModeStatus === "disabled") {
        state = "unauthorized";
        problem = "developer_mode_disabled";
      } else {
        const reachable =
          device.state === "available" ||
          device.state === "connected" ||
          connection.tunnelState !== "unavailable" ||
          dev !== undefined;
        state = reachable ? "device" : "offline";
        problem = reachable ? null : "offline";
      }

      phones.push({
        serial: `ios:${hw.udid}`,
        name: dev?.name ?? "",
        model: hw.marketingName ?? hw.productType,
        platform: "ios",
        kind: "usb",
        osVersion: dev?.osVersionNumber ?? "",
        state,
        problem,
      });
    }
    return phones;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function listAppleDevices(kind?: "simulator" | "usb"): Promise<DeviceInfo[]> {
  const dir = await appleDeveloperDirectory();
  if (!dir) return [];
  if (kind === "simulator") return simulators(dir);
  if (kind === "usb") return usbPhones(dir);
  const [sim, usb] = await Promise.all([simulators(dir), usbPhones(dir)]);
  return [...sim, ...usb];
}
