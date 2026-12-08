import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import type { Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { SaxesParser } from "saxes";
import { appleDeveloperDirectory } from "./apple-devices";
import * as env from "./env";
import type { ActionFlags, Phone, Selector } from "./types";
import {
  connectTcp,
  connectUsbPort,
  grabMjpegFrame,
  usbmuxSocketPath,
  WdaClient,
  WdaHttpError,
} from "./usbmux";
import { ensureWdaRunning } from "./wda-runner";

const exec = promisify(execFile);

const elementId = "element-6066-11e4-a52e-4f735466cecf";
const bundleIdPattern = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const editTypes = new Set([
  "XCUIElementTypeTextField",
  "XCUIElementTypeSecureTextField",
  "XCUIElementTypeTextView",
  "XCUIElementTypeSearchField",
]);

function isEditType(type?: string): boolean {
  if (!type) return false;
  return editTypes.has(type) || editTypes.has(`XCUIElementType${type}`);
}

function isTruthy(value: string | boolean | null | undefined): boolean {
  return value === true || value === "1" || value === "true";
}

export type WdaSourceNode = {
  type?: string;
  label?: string | null;
  name?: string | null;
  rawIdentifier?: string | null;
  value?: string | number | boolean | null;
  isEnabled?: string | boolean;
  isFocused?: string | boolean;
  isHittable?: string | boolean;
  rect?: { x: number; y: number; width: number; height: number };
  children?: WdaSourceNode[];
};

export type UiControl = {
  text: string;
  desc: string;
  id: string;
  center: [number, number];
  clickable: boolean;
  focused: boolean;
};

export type ParsedControl = UiControl & {
  rawLabel: string;
  editable: boolean;
};

type RawControlFields = {
  type?: string;
  label?: string | null;
  name?: string | null;
  rawIdentifier?: string | null;
  value?: string | number | boolean | null;
  enabled?: string | boolean;
  focused?: string | boolean;
  hittable?: string | boolean;
  x: number;
  y: number;
  width: number;
  height: number;
};

function buildParsedControl(input: RawControlFields): ParsedControl | undefined {
  if (
    !Number.isFinite(input.x) ||
    !Number.isFinite(input.y) ||
    !Number.isFinite(input.width) ||
    !Number.isFinite(input.height) ||
    input.width <= 0 ||
    input.height <= 0 ||
    input.x + input.width <= 0 ||
    input.y + input.height <= 0
  ) {
    return undefined;
  }
  const label = input.label != null ? String(input.label) : "";
  const rawValue = input.value !== null && input.value !== undefined ? String(input.value) : "";
  const editable = isEditType(input.type);
  const text = editable ? rawValue || label : label || rawValue;
  const desc = label !== text ? label : "";
  const id = input.name || input.rawIdentifier || "";
  const clickable = isTruthy(input.enabled) && (input.hittable == null || isTruthy(input.hittable));
  return {
    text,
    desc,
    id,
    center: [Math.floor(input.x + input.width / 2), Math.floor(input.y + input.height / 2)],
    clickable,
    focused: isTruthy(input.focused),
    rawLabel: label,
    editable,
  };
}

export function parseWdaSourceTree(root: WdaSourceNode): ParsedControl[] {
  const controls: ParsedControl[] = [];

  const visit = (node: WdaSourceNode) => {
    const rect = node.rect;
    if (
      rect &&
      typeof rect.x === "number" &&
      typeof rect.y === "number" &&
      typeof rect.width === "number" &&
      typeof rect.height === "number"
    ) {
      const control = buildParsedControl({
        type: node.type,
        label: node.label,
        name: node.name,
        rawIdentifier: node.rawIdentifier,
        value: node.value,
        enabled: node.isEnabled,
        focused: node.isFocused,
        hittable: node.isHittable,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      });
      if (control) controls.push(control);
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        if (child && typeof child === "object") visit(child);
      }
    }
  };

  visit(root);
  return controls;
}

export function parseWdaSourceXml(xml: string): ParsedControl[] {
  if (!xml.trim()) return [];
  const controls: ParsedControl[] = [];
  const parser = new SaxesParser();
  parser.on("opentag", ({ name, attributes }) => {
    const rawX = attributes.x;
    const rawY = attributes.y;
    const rawW = attributes.width;
    const rawH = attributes.height;
    if (!rawX || !rawY || !rawW || !rawH) return;
    const control = buildParsedControl({
      type: attributes.type || name,
      label: attributes.label,
      name: attributes.name,
      rawIdentifier: attributes.rawIdentifier,
      value: attributes.value,
      enabled: attributes.enabled,
      focused: attributes.focused,
      hittable: attributes.hittable,
      x: Number(rawX),
      y: Number(rawY),
      width: Number(rawW),
      height: Number(rawH),
    });
    if (control) controls.push(control);
  });
  parser.write(xml).close();
  return controls;
}

function toUiControl(control: ParsedControl): UiControl {
  return {
    text: control.text,
    desc: control.desc,
    id: control.id,
    center: control.center,
    clickable: control.clickable,
    focused: control.focused,
  };
}

function matchesSelector(control: ParsedControl, on?: Selector): boolean {
  if (on?.id !== undefined && control.id !== on.id) return false;
  if (on?.text !== undefined && control.text !== on.text && control.rawLabel !== on.text) {
    return false;
  }
  return true;
}

type Element = {
  [elementId]: string;
  type: string;
  label?: string;
  "attribute/name"?: string;
  "attribute/value"?: string;
  "attribute/hittable"?: boolean;
  enabled: boolean;
  rect: { x: number; y: number; width: number; height: number };
};

export type IosKey =
  | { kind: "button"; name: "home" | "volumeUp" | "volumeDown" }
  | { kind: "lock" }
  | { kind: "unlock" };

export function resolveIosKey(key: string): IosKey {
  const raw = key.trim().toUpperCase();
  const normalized = raw.startsWith("KEYCODE_") ? raw.slice("KEYCODE_".length) : raw;
  switch (normalized) {
    case "HOME":
      return { kind: "button", name: "home" };
    case "VOLUME_UP":
      return { kind: "button", name: "volumeUp" };
    case "VOLUME_DOWN":
      return { kind: "button", name: "volumeDown" };
    case "SLEEP":
    case "LOCK":
      return { kind: "lock" };
    case "WAKEUP":
    case "WAKE":
    case "UNLOCK":
      return { kind: "unlock" };
    default:
      throw new Error(`unsupported_ios_key: ${key}`);
  }
}

export function validateIosRemotePath(path: string): void {
  if (!path || path.length > 1024) {
    throw new Error("invalid_remote_path");
  }
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) throw new Error("invalid_remote_path");
  }
  let inner: string;
  if (path.startsWith("/")) {
    inner = path;
  } else if (path.startsWith("@")) {
    const colon = path.indexOf(":");
    if (colon <= 1) throw new Error("invalid_remote_path");
    const bundleId = path.slice(1, colon);
    inner = path.slice(colon + 1);
    if (!bundleIdPattern.test(bundleId) || !inner) {
      throw new Error("invalid_remote_path");
    }
  } else {
    throw new Error("invalid_remote_path");
  }
  if (inner.split(/[\\/]/).includes("..")) {
    throw new Error("invalid_remote_path");
  }
}

function iosCacheRoot(): string {
  return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "agent-phone", "ios");
}

function udidHash(udid: string): string {
  return createHash("sha256").update(udid).digest("hex");
}

export async function allocateIosPorts(udid: string): Promise<{
  wdaLocalPort: number;
  mjpegServerPort: number;
  derivedDataPath: string;
}> {
  // WDA can outlive the client. Keep its port stable and atomically claim collisions across iPhones.
  const hash = udidHash(udid);
  const root = iosCacheRoot();
  const slots = join(root, "ports");
  await mkdir(slots, { recursive: true });
  for (let attempts = 0; attempts < 8192; attempts++) {
    const slot = (Number.parseInt(hash.slice(0, 6), 16) + attempts) % 8192;
    const wdaLocalPort = 20000 + slot * 2;
    const marker = join(slots, String(wdaLocalPort));
    try {
      await symlink(hash, marker);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if ((await readlink(marker)) !== hash) continue;
    }
    return {
      wdaLocalPort,
      mjpegServerPort: wdaLocalPort + 1,
      derivedDataPath: join(root, "build", hash),
    };
  }
  throw new Error("No available iPhone port slot.");
}

export async function buildIosCapabilities(udid: string, physical: boolean) {
  const { wdaLocalPort, mjpegServerPort, derivedDataPath } = await allocateIosPorts(udid);
  const signing = physical ? env.iosSigningConfig() : {};
  return {
    platformName: "iOS",
    "appium:automationName": "XCUITest",
    "appium:udid": udid,
    "appium:wdaLocalPort": wdaLocalPort,
    "appium:mjpegServerPort": mjpegServerPort,
    ...(physical && { "appium:wdaRemotePort": 8100 }),
    ...(signing.xcodeOrgId && {
      "appium:xcodeOrgId": signing.xcodeOrgId,
      "appium:allowProvisioningUpdates": true,
    }),
    ...(signing.xcodeSigningId && { "appium:xcodeSigningId": signing.xcodeSigningId }),
    ...(signing.updatedWDABundleId && { "appium:updatedWDABundleId": signing.updatedWDABundleId }),
    "appium:derivedDataPath": derivedDataPath,
    "appium:noReset": true,
    "appium:autoLaunch": false,
    "appium:shouldTerminateApp": false,
    "appium:screenshotQuality": 1,
    "appium:settings[shouldUseCompactResponses]": false,
    "appium:settings[elementResponseAttributes]":
      "type,rect,enabled,label,attribute/name,attribute/value,attribute/hittable",
    "appium:settings[waitForIdleTimeout]": 0,
    "appium:settings[animationCoolOffTimeout]": 0,
    "appium:settings[snapshotMaxDepth]": 50,
  };
}

class AppiumError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(
  url: string,
  method: string,
  body?: unknown,
  timeout = 60_000,
): Promise<T> {
  const response = await fetch(url, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
    redirect: "error",
    keepalive: false,
    signal: AbortSignal.timeout(timeout),
  }).catch(() => {
    throw new Error(
      "No response from local Appium. Check the server and device before repeating an input.",
    );
  });
  const reply = (await response.json()) as { value: T };
  if (!response.ok) {
    const failure = reply.value as { error?: string; message?: string } | null;
    throw new AppiumError(
      failure?.error || "appium_error",
      failure?.message?.split("\n")[0] || `Appium HTTP ${response.status}`,
    );
  }
  return reply.value;
}

function row(e: Element, focused?: string): UiControl {
  if (!e[elementId] || !e.rect) {
    throw new Error("Appium did not return native element attributes.");
  }
  const value = e["attribute/value"] ?? "";
  const label = e.label ?? "";
  const text = isEditType(e.type) ? value || label : label || value;
  return {
    text,
    desc: label !== text ? label : "",
    id: e["attribute/name"] ?? "",
    center: [Math.floor(e.rect.x + e.rect.width / 2), Math.floor(e.rect.y + e.rect.height / 2)],
    clickable: e.enabled === true && e["attribute/hittable"] === true,
    focused: e[elementId] === focused,
  };
}

function one<T>(found: T[]): T {
  const first = found[0];
  if (found.length !== 1 || !first) {
    throw Object.assign(new Error(found.length ? "ambiguous" : "not_found"), {
      matches: found.length,
    });
  }
  return first;
}

export function readImageDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | undefined {
  // PNG: 8-byte signature + 4-byte length + "IHDR" + 4-byte width + 4-byte height
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a &&
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    return width > 0 && height > 0 ? { width, height } : undefined;
  }

  // JPEG: SOI (FF D8) followed by marker segments until SOFn (FF C0..CF except C4/C8/CC)
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let i = 2;
    while (i + 1 < bytes.length) {
      if (bytes[i] !== 0xff) return undefined;
      while (i < bytes.length && bytes[i] === 0xff) i++;
      if (i >= bytes.length) return undefined;
      const marker = view.getUint8(i++);
      if (marker === 0xd9 || marker === 0xda) return undefined;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (i + 1 >= bytes.length) return undefined;
      const len = view.getUint16(i, false);
      if (len < 2 || i + len > bytes.length) return undefined;
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        if (len < 7) return undefined;
        const height = view.getUint16(i + 3, false);
        const width = view.getUint16(i + 5, false);
        return width > 0 && height > 0 ? { width, height } : undefined;
      }
      i += len;
    }
  }

  return undefined;
}

type ScreenCache = {
  sessionId: string;
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
};

function screenCachePath(udid: string): string {
  return join(iosCacheRoot(), `screen-${udidHash(udid)}.json`);
}

async function readScreenCache(
  udid: string,
  sessionId: string,
  pixelWidth: number,
  pixelHeight: number,
): Promise<{ width: number; height: number } | undefined> {
  try {
    const parsed = JSON.parse(
      await readFile(screenCachePath(udid), "utf8"),
    ) as Partial<ScreenCache>;
    if (
      parsed &&
      parsed.sessionId === sessionId &&
      parsed.pixelWidth === pixelWidth &&
      parsed.pixelHeight === pixelHeight &&
      typeof parsed.width === "number" &&
      typeof parsed.height === "number" &&
      Number.isFinite(parsed.width) &&
      Number.isFinite(parsed.height) &&
      parsed.width > 0 &&
      parsed.height > 0
    ) {
      return { width: parsed.width, height: parsed.height };
    }
  } catch {
    // Missing or unreadable cache falls back to /window/size.
  }
  return undefined;
}

async function writeScreenCache(udid: string, entry: ScreenCache): Promise<void> {
  if (
    !Number.isFinite(entry.width) ||
    !Number.isFinite(entry.height) ||
    entry.width <= 0 ||
    entry.height <= 0
  ) {
    return;
  }
  try {
    await mkdir(iosCacheRoot(), { recursive: true });
    await writeAtomic(screenCachePath(udid), Buffer.from(JSON.stringify(entry), "utf8"));
  } catch {
    // Cache persistence is best-effort.
  }
}

async function saveJpeg(file: string, input: string | Uint8Array) {
  let bytes: Uint8Array = typeof input === "string" ? Buffer.from(input, "base64") : input;
  const path = resolve(file);
  const folder = await mkdtemp(join(dirname(path), ".agent-phone-shot-"));
  try {
    const image = join(folder, "shot.jpg");
    if (Buffer.from(bytes.subarray(0, 8)).toString("hex") === "89504e470d0a1a0a") {
      // CoreSimulator can fall back to PNG even with WDA screenshotQuality set to JPEG.
      const png = join(folder, "source.png");
      await writeFile(png, bytes);
      const result = Bun.spawn(
        ["/usr/bin/sips", "-s", "format", "jpeg", "-s", "formatOptions", "90", png, "--out", image],
        { stdout: "ignore", stderr: "ignore" },
      );
      if ((await result.exited) !== 0) {
        throw new Error("macOS could not convert the screenshot to JPEG.");
      }
      bytes = await readFile(image);
    } else {
      await writeFile(image, bytes);
    }
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) {
      throw new Error("iPhone returned an invalid screenshot.");
    }
    await rename(image, path);
    return { path, bytes: bytes.length };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function writeAtomic(file: string, bytes: Uint8Array): Promise<string> {
  const path = resolve(file);
  const folder = await mkdtemp(join(dirname(path), ".agent-phone-pull-"));
  try {
    const staged = join(folder, "payload");
    await writeFile(staged, bytes);
    await rename(staged, path);
    return path;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

const WDA_SETTINGS = {
  screenshotQuality: 1,
  shouldUseCompactResponses: false,
  elementResponseAttributes:
    "type,rect,enabled,label,attribute/name,attribute/value,attribute/hittable",
  waitForIdleTimeout: 0,
  animationCoolOffTimeout: 0,
  snapshotMaxDepth: 50,
};

type DirectSession = {
  kind: "direct";
  client: WdaClient;
  sessionId: string;
  prefix: string;
  settingsApplied: boolean;
  sourceUnsupported?: boolean;
};

type AppiumSession = {
  kind: "appium";
  endpoint: string;
};

type IosSession = DirectSession | AppiumSession;

export { usbmuxSocketPath };

export function shouldTryDirectWda(): boolean {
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

export async function openMjpegSocket(
  udid: string,
  physical: boolean,
  mjpegServerPort: number,
  timeoutMs = 800,
): Promise<Socket> {
  const ports = mjpegServerPort === 9100 ? [9100] : [mjpegServerPort, 9100];
  const socketPath = physical ? usbmuxSocketPath() : "";
  let lastError: unknown;
  for (const port of ports) {
    try {
      return physical
        ? await connectUsbPort(udid, port, socketPath, timeoutMs)
        : await connectTcp("127.0.0.1", port, timeoutMs);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("mjpeg_connect_failed");
}

export class IPhone implements Phone {
  private session?: Promise<IosSession>;
  private appiumSession?: Promise<AppiumSession>;

  constructor(
    private readonly udid: string,
    private readonly physical: boolean,
  ) {}

  private async startDirect(): Promise<DirectSession> {
    let socket: Socket;
    if (this.physical) {
      socket = await connectUsbPort(this.udid, 8100, usbmuxSocketPath(), 1000);
    } else {
      const { wdaLocalPort } = await allocateIosPorts(this.udid);
      socket = await connectTcp("127.0.0.1", wdaLocalPort, 500);
    }
    const client = new WdaClient(socket);
    try {
      const status = await client.request<Record<string, unknown>>(
        "GET",
        "/status",
        undefined,
        1500,
      );
      let sessionId =
        status.sessionId ||
        (typeof status.value?.sessionId === "string" && status.value.sessionId
          ? status.value.sessionId
          : undefined);
      let settingsApplied = false;
      if (!sessionId) {
        const created = await client.request<{ sessionId?: string }>(
          "POST",
          "/session",
          { capabilities: { alwaysMatch: {} } },
          15_000,
        );
        sessionId = created.sessionId || created.value?.sessionId;
        if (!sessionId) throw new Error("WDA returned no session ID.");
        await client.request(
          "POST",
          `/session/${encodeURIComponent(sessionId)}/appium/settings`,
          { settings: WDA_SETTINGS },
          5_000,
        );
        settingsApplied = true;
      }
      return {
        kind: "direct",
        client,
        sessionId,
        prefix: `/session/${encodeURIComponent(sessionId)}`,
        settingsApplied,
      };
    } catch (error) {
      client.close();
      throw error;
    }
  }

  private async startAppium(): Promise<AppiumSession> {
    const base = env.appiumUrl();
    const alwaysMatch = await buildIosCapabilities(this.udid, this.physical);
    const session = await request<{ sessionId: string }>(
      `${base}/session`,
      "POST",
      { capabilities: { alwaysMatch } },
      300_000,
    );
    if (!session?.sessionId) throw new Error("Appium returned no session ID.");
    return {
      kind: "appium",
      endpoint: `${base}/session/${encodeURIComponent(session.sessionId)}`,
    };
  }

  private async start(): Promise<IosSession> {
    if (shouldTryDirectWda()) {
      try {
        return await this.startDirect();
      } catch {
        // Direct WDA is not running yet; try auto-booting from a cached .xctestrun.
      }
      if (process.env.AGENT_PHONE_IOS_AUTOSTART !== "0") {
        try {
          const ports = await allocateIosPorts(this.udid);
          const started = await ensureWdaRunning(this.udid, this.physical, ports);
          if (started) {
            return await this.startDirect();
          }
        } catch {
          // Fall back transparently to Appium when direct WDA auto-start is unavailable.
        }
      }
    }
    return this.startAppium();
  }

  async close(): Promise<void> {
    const primary = this.session ? await this.session.catch(() => undefined) : undefined;
    const fallback = this.appiumSession
      ? await this.appiumSession.catch(() => undefined)
      : undefined;
    this.session = undefined;
    this.appiumSession = undefined;
    if (primary?.kind === "direct") {
      // Leave the WDA session warm on-device for the next CLI call.
      primary.client.close();
    } else if (primary?.kind === "appium") {
      await request(primary.endpoint, "DELETE");
    }
    if (fallback && (primary?.kind !== "appium" || primary.endpoint !== fallback.endpoint)) {
      await request(fallback.endpoint, "DELETE");
    }
  }

  private ensureSession(): Promise<IosSession> {
    if (!this.session) this.session = this.start();
    return this.session;
  }

  private async ensureAppiumSession(): Promise<AppiumSession> {
    if (this.session) {
      const existing = await this.session;
      if (existing.kind === "appium") return existing;
    }
    if (!this.appiumSession) this.appiumSession = this.startAppium();
    return this.appiumSession;
  }

  private async call<T>(path: string, body?: unknown): Promise<T> {
    const session = await this.ensureSession();
    if (session.kind === "direct") {
      const reply = await session.client.request<T>(
        body === undefined ? "GET" : "POST",
        `${session.prefix}${path}`,
        body,
      );
      return reply.value;
    }
    return request<T>(`${session.endpoint}${path}`, body === undefined ? "GET" : "POST", body);
  }

  private mobileOn<T>(session: AppiumSession, name: string, args?: object): Promise<T> {
    return request<T>(`${session.endpoint}/execute/sync`, "POST", {
      script: `mobile: ${name}`,
      args: args ? [args] : [],
    });
  }

  private async active(): Promise<Element | undefined> {
    try {
      return await this.call<Element>("/element/active");
    } catch (error) {
      if (
        (error instanceof AppiumError || error instanceof WdaHttpError) &&
        error.code === "no such element"
      ) {
        return undefined;
      }
      throw error;
    }
  }

  private async sourceControls(
    session: DirectSession,
    on?: Selector,
  ): Promise<ParsedControl[] | undefined> {
    if (session.sourceUnsupported) return undefined;
    try {
      const reply = await session.client.request<unknown>(
        "GET",
        "/source?format=xml&excluded_attributes=visible",
      );
      const raw = reply.value;
      let parsed: ParsedControl[];
      if (typeof raw === "string") {
        if (!raw.trim()) {
          session.sourceUnsupported = true;
          return undefined;
        }
        parsed = parseWdaSourceXml(raw);
      } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        parsed = parseWdaSourceTree(raw as WdaSourceNode);
      } else {
        session.sourceUnsupported = true;
        return undefined;
      }
      return parsed.filter((control) => matchesSelector(control, on));
    } catch (error) {
      if (
        error instanceof WdaHttpError &&
        (error.status === 404 ||
          error.status === 405 ||
          error.status === 501 ||
          error.code === "unknown command" ||
          error.code === "unsupported operation")
      ) {
        session.sourceUnsupported = true;
        return undefined;
      }
      throw error;
    }
  }

  private async elementControls(session: IosSession, on?: Selector): Promise<Element[]> {
    const quoted = (value: string) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
    const terms: string[] = [];
    const includeVisible =
      session.kind !== "direct" || (on?.id === undefined && on?.text === undefined);
    if (includeVisible) terms.push("visible == 1");
    if (on?.id !== undefined) terms.push(`name == ${quoted(on.id)}`);
    if (on?.text !== undefined) {
      const value = quoted(on.text);
      terms.push(`(label == ${value} OR value == ${value})`);
    }
    const predicate = terms.join(" AND ");
    let found: Element[];
    if (session.kind === "direct") {
      const query = { using: "predicate string", value: predicate };
      found = (await session.client.request<Element[]>("POST", `${session.prefix}/elements`, query))
        .value;
      if (found.length > 0 && !found[0]?.rect && !session.settingsApplied) {
        await session.client.request(
          "POST",
          `${session.prefix}/appium/settings`,
          { settings: WDA_SETTINGS },
          5_000,
        );
        session.settingsApplied = true;
        found = (
          await session.client.request<Element[]>("POST", `${session.prefix}/elements`, query)
        ).value;
      }
    } else {
      found = await request<Element[]>(`${session.endpoint}/elements`, "POST", {
        using: "-ios predicate string",
        value: predicate,
      });
    }
    return found.filter((e) => {
      const control = row(e);
      return (
        e.rect.width > 0 &&
        e.rect.height > 0 &&
        (on?.id === undefined || control.id === on.id) &&
        (on?.text === undefined || control.text === on.text || e.label === on.text)
      );
    });
  }

  private async grabDirectScreenshotMjpeg(): Promise<Uint8Array | undefined> {
    if (process.env.AGENT_PHONE_IOS_MJPEG === "0") return undefined;
    try {
      const { mjpegServerPort } = await allocateIosPorts(this.udid);
      const socket = await openMjpegSocket(this.udid, this.physical, mjpegServerPort, 400);
      const bytes = await grabMjpegFrame(socket, 800);
      if (
        bytes.length >= 4 &&
        bytes[0] === 0xff &&
        bytes[1] === 0xd8 &&
        bytes.at(-2) === 0xff &&
        bytes.at(-1) === 0xd9
      ) {
        return bytes;
      }
    } catch {
      // Fall back transparently to WDA GET /screenshot.
    }
    return undefined;
  }

  private async sendPointerActions(x: number, y: number, x2?: number, y2?: number): Promise<void> {
    const actions = [
      { type: "pointerMove", duration: 0, x, y },
      { type: "pointerDown", button: 0 },
      ...(x2 !== undefined && y2 !== undefined
        ? [{ type: "pointerMove", duration: 300, x: x2, y: y2 }]
        : []),
      { type: "pointerUp", button: 0 },
    ];
    await this.call("/actions", {
      actions: [{ type: "pointer", id: "finger", parameters: { pointerType: "touch" }, actions }],
    });
  }

  async drive(
    command: string,
    words: string[],
    selector: Selector | undefined,
    beforeInput: () => Promise<void>,
    flags: ActionFlags = {},
  ): Promise<unknown> {
    if (command === "state") {
      const session = await this.ensureSession();
      if (session.kind === "direct") {
        const info = (
          await session.client.request<{ bundleId: string }>("GET", "/wda/activeAppInfo")
        ).value;
        const locked = Boolean((await session.client.request<boolean>("GET", "/wda/locked")).value);
        const keyboards = (
          await session.client.request<unknown[]>("POST", `${session.prefix}/elements`, {
            using: "class name",
            value: "XCUIElementTypeKeyboard",
          })
        ).value;
        return {
          screenOn: null,
          locked,
          app: info.bundleId,
          keyboard: Array.isArray(keyboards) && keyboards.length > 0,
        };
      }
      const info = await this.mobileOn<{ bundleId: string }>(session, "activeAppInfo");
      const keyboard = await this.mobileOn<boolean>(session, "isKeyboardShown");
      const locked = await this.mobileOn<boolean>(session, "isLocked");
      return { screenOn: null, locked, app: info.bundleId, keyboard };
    }
    if (command === "screenshot") {
      const file = words[0];
      if (!file) throw new Error("invalid_remote_path");
      const session = await this.ensureSession();
      if (session.kind === "direct") {
        let rawBytes: Uint8Array | undefined = await this.grabDirectScreenshotMjpeg();
        if (!rawBytes) {
          const encoded = (await session.client.request<string>("GET", "/screenshot")).value;
          rawBytes = Buffer.from(encoded, "base64");
        }
        const dims = readImageDimensions(rawBytes);
        const cached = dims
          ? await readScreenCache(this.udid, session.sessionId, dims.width, dims.height)
          : undefined;
        const points =
          cached ??
          (
            await session.client.request<{ width: number; height: number }>(
              "GET",
              `${session.prefix}/window/size`,
            )
          ).value;
        const image = await saveJpeg(file, rawBytes);
        if (!cached && dims) {
          await writeScreenCache(this.udid, {
            sessionId: session.sessionId,
            width: points.width,
            height: points.height,
            pixelWidth: dims.width,
            pixelHeight: dims.height,
          });
        }
        return { ...image, points: { width: points.width, height: points.height } };
      }
      const { width, height } = await request<{ width: number; height: number }>(
        `${session.endpoint}/window/rect`,
        "GET",
      );
      const encoded = await request<string>(`${session.endpoint}/screenshot`, "GET");
      const image = await saveJpeg(file, encoded);
      return { ...image, points: { width, height } };
    }
    if (command === "wait") {
      const session = await this.ensureSession();
      const start = performance.now();
      const hasMatch = async (): Promise<boolean> => {
        if (session.kind === "direct") {
          const parsed = await this.sourceControls(session, selector);
          if (parsed !== undefined) return parsed.length > 0;
        }
        return (await this.elementControls(session, selector)).length > 0;
      };
      while (!(await hasMatch())) {
        const left = 10_000 - (performance.now() - start);
        if (left <= 0) throw new Error("not_reached");
        await Bun.sleep(Math.min(200, left));
      }
      return { ms: Math.round(performance.now() - start) };
    }
    if (command === "ui" || command === "find") {
      const session = await this.ensureSession();
      if (session.kind === "direct") {
        const parsed = await this.sourceControls(session, selector);
        if (parsed !== undefined) {
          if (command === "find") return toUiControl(one(parsed));
          return {
            elements: parsed
              .filter((e) => e.text || e.desc || e.id || e.clickable)
              .map(toUiControl),
          };
        }
      }
      const found = await this.elementControls(session, selector);
      const focused = (await this.active())?.[elementId];
      if (command === "find") return row(one(found), focused);
      return {
        elements: found
          .map((e) => row(e, focused))
          .filter((e) => e.text || e.desc || e.id || e.clickable),
      };
    }
    if (command === "open") {
      const bundleId = words[0] ?? "";
      if (!bundleIdPattern.test(bundleId)) throw new Error("invalid_bundle_id");
      const session = await this.ensureSession();
      await beforeInput();
      if (session.kind === "direct") {
        if (flags.fresh) {
          await session.client
            .request("POST", `${session.prefix}/wda/apps/terminate`, { bundleId })
            .catch(() => {});
        }
        await session.client.request("POST", `${session.prefix}/wda/apps/launch`, { bundleId });
        return null;
      }
      if (flags.fresh) {
        await this.mobileOn(session, "terminateApp", { bundleId }).catch(() => {});
      }
      await this.mobileOn(session, "launchApp", { bundleId });
      return null;
    }
    if (command === "key") {
      const resolved = resolveIosKey(words[0] ?? "");
      if (flags.meta !== undefined) throw new Error("unsupported_ios_key_meta");
      const session = await this.ensureSession();
      await beforeInput();
      if (session.kind === "direct") {
        if (resolved.kind === "button" && resolved.name === "home") {
          await session.client.request("POST", "/wda/homescreen", {});
        } else if (resolved.kind === "button") {
          await session.client.request("POST", `${session.prefix}/wda/pressButton`, {
            name: resolved.name,
          });
        } else if (resolved.kind === "lock") {
          await session.client.request("POST", `${session.prefix}/wda/lock`, {});
        } else {
          await session.client.request("POST", `${session.prefix}/wda/unlock`, {});
        }
        return null;
      }
      if (resolved.kind === "button") {
        await this.mobileOn(session, "pressButton", { name: resolved.name });
      } else if (resolved.kind === "lock") {
        await this.mobileOn(session, "lock");
      } else {
        await this.mobileOn(session, "unlock");
      }
      return null;
    }
    if (command === "push") {
      const localPath = resolve(words[0] ?? "");
      const remotePath = words[1] ?? "";
      validateIosRemotePath(remotePath);
      const file = Bun.file(localPath);
      if (!(await file.exists())) throw new Error("local_file_not_found");
      const data = await file.bytes();
      if (flags.scan && !this.physical) {
        const devDir = await appleDeveloperDirectory();
        await beforeInput();
        await exec("xcrun", ["simctl", "addmedia", this.udid, localPath], {
          env: devDir ? { ...process.env, DEVELOPER_DIR: devDir } : process.env,
          timeout: 60_000,
        });
      } else {
        const appium = await this.ensureAppiumSession();
        await beforeInput();
        await this.mobileOn(appium, "pushFile", {
          remotePath,
          payload: Buffer.from(data).toString("base64"),
        });
      }
      return {
        path: localPath,
        remote: remotePath,
        bytes: data.length,
        scanned: Boolean(flags.scan),
      };
    }
    if (command === "pull") {
      const remotePath = words[0] ?? "";
      const localPath = resolve(words[1] ?? "");
      validateIosRemotePath(remotePath);
      const appium = await this.ensureAppiumSession();
      await beforeInput();
      const encoded = await this.mobileOn<string>(appium, "pullFile", { remotePath });
      const data = Buffer.from(encoded, "base64");
      const path = await writeAtomic(localPath, data);
      return { remote: remotePath, path, bytes: data.length };
    }
    if (command === "swipe" || (command === "tap" && !selector)) {
      if (words.length !== (command === "swipe" ? 4 : 2) || words.some((w) => !/^\d+$/.test(w))) {
        throw new Error("invalid_coordinates");
      }
      const [x, y, x2, y2] = words.map(Number) as [number, number, number?, number?];
      await this.ensureSession();
      await beforeInput();
      await this.sendPointerActions(x, y, x2, y2);
      return null;
    }
    if (command === "tap") {
      const session = await this.ensureSession();
      if (session.kind === "direct") {
        const parsed = await this.sourceControls(session, selector);
        if (parsed !== undefined) {
          const target = one(parsed);
          await beforeInput();
          await this.sendPointerActions(target.center[0], target.center[1]);
          return toUiControl(target);
        }
      }
      const target = one(await this.elementControls(session, selector));
      const focused = (await this.active())?.[elementId];
      await beforeInput();
      await this.call(`/element/${encodeURIComponent(target[elementId])}/click`, {});
      return row(target, focused);
    }
    if (command === "set-text") {
      const session = await this.ensureSession();
      const active = await this.active();
      const field = selector
        ? one(await this.elementControls(session, selector))
        : one(active ? [active] : []);
      if (!isEditType(field.type)) throw new Error("not_editable");
      const id = field[elementId];
      const path = `/element/${encodeURIComponent(id)}`;
      if (active?.[elementId] !== id) {
        await beforeInput();
        await this.call(`${path}/click`, {});
      }
      for (const action of words[0] ? ["clear", "value"] : ["clear"]) {
        if ((await this.active())?.[elementId] !== id) throw new Error("target_moved");
        await beforeInput();
        await this.call(`${path}/${action}`, action === "clear" ? {} : { text: words[0] });
      }
      return null;
    }
    throw new Error("unknown command");
  }
}
