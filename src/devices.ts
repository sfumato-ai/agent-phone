import { AdbError } from "./adb";
import { Android, listDevices as listAndroidDevices } from "./android";
import { appleDeveloperDirectory, listAppleDevices } from "./apple-devices";
import { IPhone } from "./ios";
import type { DeviceInfo, DeviceTarget, Phone } from "./types";
import { listUsbDevices, sameUdid } from "./usbmux";

export function parseDeviceTarget(serial: string): DeviceTarget {
  if (serial.startsWith("ios-sim:")) {
    return {
      platform: "ios",
      kind: "simulator",
      udid: serial.slice("ios-sim:".length),
      serial,
    };
  }
  if (serial.startsWith("ios:")) {
    return {
      platform: "ios",
      kind: "usb",
      udid: serial.slice("ios:".length),
      serial,
    };
  }
  return { platform: "android", serial };
}

function isAdbUnreachable(error: unknown): boolean {
  if (!(error instanceof AdbError)) return false;
  if (error.sent || error.gone) return false;
  return /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOENT|ConnectionRefused|Unable to connect/i.test(
    error.message,
  );
}

export async function listAllDevices(probe = true, targetSerial?: string): Promise<DeviceInfo[]> {
  if (targetSerial) {
    const target = parseDeviceTarget(targetSerial);
    if (target.platform === "ios") {
      if (!probe && target.kind === "usb") {
        const socketPath = process.env.AGENT_PHONE_USBMUX_SOCKET?.trim() || "/var/run/usbmuxd";
        try {
          const usbDevices = await listUsbDevices(socketPath, 1000);
          if (usbDevices.some((device) => sameUdid(device.udid, target.udid))) {
            return [
              {
                serial: target.serial,
                model: "",
                platform: "ios",
                kind: "usb",
                state: "device",
                problem: null,
              },
            ];
          }
        } catch {
          // Fall back to devicectl discovery when usbmuxd is unavailable.
        }
      }
      return listAppleDevices(target.kind);
    }
    return listAndroidDevices(probe);
  }
  const [androidResult, appleResult] = await Promise.all([
    listAndroidDevices(probe).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
    (async () => {
      const dir = await appleDeveloperDirectory();
      if (!dir) return { available: false as const, devices: [] as DeviceInfo[] };
      return { available: true as const, devices: await listAppleDevices() };
    })().then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
  ]);
  if (!appleResult.ok) throw appleResult.error;
  if (!androidResult.ok) {
    if (appleResult.value.available && isAdbUnreachable(androidResult.error)) {
      return appleResult.value.devices;
    }
    throw androidResult.error;
  }
  return [...androidResult.value, ...appleResult.value.devices];
}

export function createPhone(serial: string): Phone {
  const target = parseDeviceTarget(serial);
  if (target.platform === "ios") {
    return new IPhone(target.udid, target.kind === "usb");
  }
  return new Android(target.serial);
}
