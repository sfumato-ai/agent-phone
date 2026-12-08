import { homedir } from "node:os";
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

export function appiumUrl(): string {
  let url: URL;
  try {
    url = new URL(process.env.AGENT_PHONE_APPIUM_URL?.trim() || "http://127.0.0.1:4723");
  } catch {
    throw new Error("AGENT_PHONE_APPIUM_URL must be a loopback HTTP address.");
  }
  if (
    url.protocol !== "http:" ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("AGENT_PHONE_APPIUM_URL must be a loopback HTTP address.");
  }
  return url.href.replace(/\/+$/, "");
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
