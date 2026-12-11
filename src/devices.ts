import { AdbError } from "./adb";
import { Android, listDevices as listAndroidDevices } from "./android";
import * as appleDevices from "./apple-devices";
import * as env from "./env";
import { IPhone, type IPhoneOptions } from "./ios";
import type { DeviceInfo, DeviceTarget, Phone } from "./types";
import * as usbmux from "./usbmux";

export function isValidHttpUrl(value: string): boolean {
  if (!value || value.length > 2048 || /[\s"'`\\]/.test(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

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
        const socketPath = env.usbmuxSocket();
        try {
          const usbDevices = await usbmux.listDevices(socketPath, 1000);
          if (usbDevices.some((device) => usbmux.sameUdid(device.udid, target.udid))) {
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
        } catch {}
      }
      return appleDevices.list(target.kind);
    }
    return listAndroidDevices(probe);
  }
  const [androidResult, appleResult] = await Promise.all([
    listAndroidDevices(probe).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
    (async () => {
      const directory = await appleDevices.developerDirectory();
      if (directory) {
        return { available: true as const, devices: await appleDevices.list() };
      }
      const usbDevices = await appleDevices.list("usb");
      return { available: usbDevices.length > 0, devices: usbDevices };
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

export function createPhone(serial: string, iosOptions?: IPhoneOptions): Phone {
  const target = parseDeviceTarget(serial);
  if (target.platform === "ios") {
    return new IPhone(target.udid, target.kind === "usb", iosOptions);
  }
  return new Android(target.serial);
}
