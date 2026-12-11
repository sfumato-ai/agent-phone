import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

function boundedInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}: expected integer ${min}..${max}, got ${raw}`);
  }
  return value;
}

export function adbHost(): string {
  return process.env.AGENT_PHONE_ADB_HOST?.trim() || "127.0.0.1";
}

export function adbPort(): number {
  return boundedInt("AGENT_PHONE_ADB_PORT", 5037, 1, 65535);
}

export function scrcpyJar(): string {
  return process.env.AGENT_PHONE_SCRCPY_JAR?.trim() || "";
}

export function mirrorSize(): number {
  return boundedInt("AGENT_PHONE_MIRROR_SIZE", 1080, 240, 2160);
}

export function mirrorFps(): number {
  return boundedInt("AGENT_PHONE_MIRROR_FPS", 60, 1, 60);
}

export function mirrorBitrate(): number {
  return boundedInt("AGENT_PHONE_MIRROR_BITRATE", 4_000_000, 100_000, 20_000_000);
}

export function ownerLabel(): string {
  const label = (process.env.AGENT_PHONE_OWNER ?? "").trim();
  if ([...label].length > 80) throw new Error("invalid_owner");
  for (let i = 0; i < label.length; i++) {
    if (label.charCodeAt(i) <= 0x1f) throw new Error("invalid_owner");
  }
  return label;
}

export function redisUrl(): string {
  return (process.env.AGENT_PHONE_REDIS_URL ?? "redis://127.0.0.1:6379/0").replace(
    /^unix:/,
    "redis+unix:",
  );
}

export function localLeaseDir(): string {
  return process.env.AGENT_PHONE_LOCAL_STATE ?? join(homedir(), ".agent-phone", "local-leases");
}

function loopbackHttpUrl(name: string, fallback: string): string {
  let url: URL;
  try {
    url = new URL(process.env[name]?.trim() || fallback);
  } catch {
    throw new Error(`${name} must be a loopback HTTP address.`);
  }
  if (
    url.protocol !== "http:" ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(`${name} must be a loopback HTTP address.`);
  }
  return url.href.replace(/\/+$/, "");
}

export function appiumUrl(): string {
  return loopbackHttpUrl("AGENT_PHONE_APPIUM_URL", "http://127.0.0.1:4723");
}

export function iosSigningConfig(): {
  xcodeOrgId?: string;
  xcodeSigningId?: string;
  updatedWDABundleId?: string;
} {
  const xcodeOrgId = process.env.AGENT_PHONE_IOS_TEAM_ID?.trim();
  const xcodeSigningId = process.env.AGENT_PHONE_IOS_SIGNING_ID?.trim();
  const updatedWDABundleId = process.env.AGENT_PHONE_IOS_WDA_BUNDLE_ID?.trim();
  return {
    ...(xcodeOrgId ? { xcodeOrgId } : {}),
    ...(xcodeSigningId ? { xcodeSigningId } : {}),
    ...(updatedWDABundleId ? { updatedWDABundleId } : {}),
  };
}

export function developerDir(): string | undefined {
  return process.env.DEVELOPER_DIR;
}

export function usbmuxSocket(): string {
  return (
    process.env.AGENT_PHONE_USBMUX_SOCKET?.trim() ||
    process.env.AGENT_PHONE_WDA_SOCKET?.trim() ||
    "/var/run/usbmuxd"
  );
}

export function iosDirectEnabled(): boolean {
  if (process.env.AGENT_PHONE_IOS_DIRECT === "0") return false;
  if (process.env.AGENT_PHONE_IOS_DIRECT === "1") return true;
  if (process.env.AGENT_PHONE_USBMUX_SOCKET?.trim() || process.env.AGENT_PHONE_WDA_SOCKET?.trim()) {
    return true;
  }
  const rawAppium = process.env.AGENT_PHONE_APPIUM_URL?.trim();
  if (rawAppium) {
    const normalized = rawAppium.replace(/\/+$/, "");
    if (normalized !== "http://127.0.0.1:4723" && normalized !== "http://localhost:4723") {
      return false;
    }
  }
  return true;
}

export function iosMjpegEnabled(): boolean {
  return process.env.AGENT_PHONE_IOS_MJPEG !== "0";
}

export function iosCaptureEnabled(): boolean {
  return process.env.AGENT_PHONE_IOS_CAPTURE !== "0";
}

export function iosAutostartEnabled(): boolean {
  return process.env.AGENT_PHONE_IOS_AUTOSTART !== "0";
}

export function iosHidEnabled(): boolean {
  if (process.env.AGENT_PHONE_IOS_HID === "0") return false;
  return iosDirectEnabled();
}

export function iosTapMs(): number {
  return boundedInt("AGENT_PHONE_IOS_TAP_MS", 80, 10, 1000);
}

export function daemonEnabled(): boolean {
  return process.env.AGENT_PHONE_DAEMON !== "0";
}

export function daemonSocket(): string {
  const custom = process.env.AGENT_PHONE_DAEMON_SOCKET?.trim();
  if (custom) return custom;
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  return join(tmpdir(), `agent-phone-${uid}.sock`);
}

export function daemonIdleMs(): number {
  return boundedInt("AGENT_PHONE_DAEMON_IDLE_MS", 120_000, 1_000, 3_600_000);
}

export function iosTunneldUrl(): string {
  return loopbackHttpUrl("AGENT_PHONE_IOS_TUNNELD_URL", "http://127.0.0.1:49151");
}

export function iosCacheRoot(): string {
  return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "agent-phone", "ios");
}

export function withDeveloperDir(dir?: string): NodeJS.ProcessEnv {
  return dir ? { ...process.env, DEVELOPER_DIR: dir } : process.env;
}
