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
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { SaxesParser } from "saxes";
import * as appleDevices from "./apple-devices";
import * as env from "./env";
import * as iosAx from "./ios-ax";
import * as iosHid from "./ios-hid";
import type {
  ActionFlags,
  IosHidClient,
  IosKey,
  IosPorts,
  ParsedControl,
  Phone,
  Selector,
  UiControl,
  WdaSourceNode,
} from "./types";
import * as usbmux from "./usbmux";
import { WdaClient, WdaHttpError } from "./usbmux";
import * as wdaRunner from "./wda-runner";

const exec = promisify(execFile);

const elementId = "element-6066-11e4-a52e-4f735466cecf";
const bundleIdPattern = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const editTypes = new Set([
  "XCUIElementTypeTextField",
  "XCUIElementTypeSecureTextField",
  "XCUIElementTypeTextView",
  "XCUIElementTypeSearchField",
]);

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const PNG_IHDR_TYPE = [0x49, 0x48, 0x44, 0x52] as const;
const JPEG_SOI = [0xff, 0xd8] as const;
const JPEG_EOI = [0xff, 0xd9] as const;

function isEditType(type?: string): boolean {
  if (!type) return false;
  return editTypes.has(type) || editTypes.has(`XCUIElementType${type}`);
}

function isTruthy(value: string | boolean | null | undefined): boolean {
  return value === true || value === "1" || value === "true";
}

function hasBytesAt(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  if (bytes.length < offset + expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (bytes[offset + i] !== expected[i]) return false;
  }
  return true;
}

function isJpegSofMarker(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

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

type ParsedSourceResult = {
  controls: ParsedControl[];
  applicationPoints?: { width: number; height: number };
};

function parseWdaSourceTreeDetailed(root: WdaSourceNode): ParsedSourceResult {
  const controls: ParsedControl[] = [];
  let applicationPoints: { width: number; height: number } | undefined;

  const visit = (node: WdaSourceNode) => {
    const rect = node.rect;
    if (
      rect &&
      typeof rect.x === "number" &&
      typeof rect.y === "number" &&
      typeof rect.width === "number" &&
      typeof rect.height === "number"
    ) {
      if (
        !applicationPoints &&
        (node.type === "XCUIElementTypeApplication" || node.type === "Application") &&
        Number.isFinite(rect.width) &&
        Number.isFinite(rect.height) &&
        rect.width > 0 &&
        rect.height > 0
      ) {
        applicationPoints = { width: rect.width, height: rect.height };
      }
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
  return { controls, applicationPoints };
}

export function parseWdaSourceTree(root: WdaSourceNode): ParsedControl[] {
  return parseWdaSourceTreeDetailed(root).controls;
}

function parseWdaSourceXmlDetailed(xml: string): ParsedSourceResult {
  if (!xml.trim()) return { controls: [] };
  const controls: ParsedControl[] = [];
  let applicationPoints: { width: number; height: number } | undefined;
  const parser = new SaxesParser();
  parser.on("opentag", ({ name, attributes }) => {
    const rawX = attributes.x;
    const rawY = attributes.y;
    const rawWidth = attributes.width;
    const rawHeight = attributes.height;
    if (!rawX || !rawY || !rawWidth || !rawHeight) return;
    const width = Number(rawWidth);
    const height = Number(rawHeight);
    const typeName = attributes.type || name;
    if (
      !applicationPoints &&
      (typeName === "XCUIElementTypeApplication" || typeName === "Application") &&
      Number.isFinite(width) &&
      Number.isFinite(height) &&
      width > 0 &&
      height > 0
    ) {
      applicationPoints = { width, height };
    }
    const control = buildParsedControl({
      type: typeName,
      label: attributes.label,
      name: attributes.name,
      rawIdentifier: attributes.rawIdentifier,
      value: attributes.value,
      enabled: attributes.enabled,
      focused: attributes.focused,
      hittable: attributes.hittable,
      x: Number(rawX),
      y: Number(rawY),
      width,
      height,
    });
    if (control) controls.push(control);
  });
  parser.write(xml).close();
  return { controls, applicationPoints };
}

export function parseWdaSourceXml(xml: string): ParsedControl[] {
  return parseWdaSourceXmlDetailed(xml).controls;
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

function matchesSelector(control: ParsedControl, selector?: Selector): boolean {
  if (selector?.id !== undefined && control.id !== selector.id) return false;
  if (
    selector?.text !== undefined &&
    control.text !== selector.text &&
    control.rawLabel !== selector.text &&
    (!control.desc || control.desc !== selector.text)
  ) {
    return false;
  }
  return true;
}

function isValidHttpUrl(value: string): boolean {
  if (!value || value.length > 2048 || /\s/.test(value)) return false;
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

function udidHash(udid: string): string {
  return createHash("sha256").update(udid).digest("hex");
}

async function claimPersistentPortSlot(slotsDirectory: string, hash: string): Promise<number> {
  const baseSlot = Number.parseInt(hash.slice(0, 6), 16);
  for (let attempt = 0; attempt < 8192; attempt++) {
    const slot = (baseSlot + attempt) % 8192;
    const wdaLocalPort = 20000 + slot * 2;
    const markerPath = join(slotsDirectory, String(wdaLocalPort));
    try {
      await symlink(hash, markerPath);
      return wdaLocalPort;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if ((await readlink(markerPath)) === hash) return wdaLocalPort;
    }
  }
  throw new Error("No available iPhone port slot.");
}

export async function allocateIosPorts(udid: string): Promise<IosPorts> {
  const hash = udidHash(udid);
  const root = env.iosCacheRoot();
  const slotsDirectory = join(root, "ports");
  await mkdir(slotsDirectory, { recursive: true });
  const wdaLocalPort = await claimPersistentPortSlot(slotsDirectory, hash);
  return {
    wdaLocalPort,
    mjpegServerPort: wdaLocalPort + 1,
    derivedDataPath: join(root, "build", hash),
  };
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

function row(element: Element, focused?: string): UiControl {
  if (!element[elementId] || !element.rect) {
    throw new Error("Appium did not return native element attributes.");
  }
  const value = element["attribute/value"] ?? "";
  const label = element.label ?? "";
  const text = isEditType(element.type) ? value || label : label || value;
  return {
    text,
    desc: label !== text ? label : "",
    id: element["attribute/name"] ?? "",
    center: [
      Math.floor(element.rect.x + element.rect.width / 2),
      Math.floor(element.rect.y + element.rect.height / 2),
    ],
    clickable: element.enabled === true && element["attribute/hittable"] === true,
    focused: element[elementId] === focused,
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

function readPngDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (
    bytes.length < 24 ||
    !hasBytesAt(bytes, 0, PNG_SIGNATURE) ||
    !hasBytesAt(bytes, 12, PNG_IHDR_TYPE)
  ) {
    return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

function readJpegDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.length < 4 || !hasBytesAt(bytes, 0, JPEG_SOI)) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return undefined;
    const marker = view.getUint8(offset++);
    if (marker === 0xd9 || marker === 0xda) return undefined;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 1 >= bytes.length) return undefined;
    const segmentLength = view.getUint16(offset, false);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) return undefined;
    if (isJpegSofMarker(marker)) {
      if (segmentLength < 7) return undefined;
      const height = view.getUint16(offset + 3, false);
      const width = view.getUint16(offset + 5, false);
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    offset += segmentLength;
  }
  return undefined;
}

export function readImageDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | undefined {
  return readPngDimensions(bytes) ?? readJpegDimensions(bytes);
}

type ScreenCache = {
  sessionId: string;
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
};

function screenCachePath(udid: string): string {
  return join(env.iosCacheRoot(), `screen-${udidHash(udid)}.json`);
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
  } catch {}
  return undefined;
}

async function readCachedScreenPoints(
  udid: string,
): Promise<{ width: number; height: number } | undefined> {
  try {
    const parsed = JSON.parse(
      await readFile(screenCachePath(udid), "utf8"),
    ) as Partial<ScreenCache>;
    if (
      parsed &&
      typeof parsed.width === "number" &&
      typeof parsed.height === "number" &&
      Number.isFinite(parsed.width) &&
      Number.isFinite(parsed.height) &&
      parsed.width > 0 &&
      parsed.height > 0
    ) {
      return { width: parsed.width, height: parsed.height };
    }
  } catch {}
  return undefined;
}

async function cacheLogicalScreenPoints(
  udid: string,
  sessionId: string,
  points: { width: number; height: number },
): Promise<void> {
  try {
    const existing = JSON.parse(
      await readFile(screenCachePath(udid), "utf8"),
    ) as Partial<ScreenCache>;
    if (
      existing &&
      existing.sessionId === sessionId &&
      existing.width === points.width &&
      existing.height === points.height &&
      typeof existing.pixelWidth === "number" &&
      existing.pixelWidth > 0 &&
      typeof existing.pixelHeight === "number" &&
      existing.pixelHeight > 0
    ) {
      return;
    }
  } catch {}
  await writeScreenCache(udid, {
    sessionId,
    width: points.width,
    height: points.height,
    pixelWidth: 0,
    pixelHeight: 0,
  });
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
    await mkdir(env.iosCacheRoot(), { recursive: true });
    await writeAtomic(screenCachePath(udid), Buffer.from(JSON.stringify(entry), "utf8"));
  } catch {}
}

async function convertPngToJpeg(sourcePng: string, targetJpeg: string): Promise<void> {
  if (process.platform === "darwin") {
    const result = Bun.spawn(
      [
        "/usr/bin/sips",
        "-s",
        "format",
        "jpeg",
        "-s",
        "formatOptions",
        "90",
        sourcePng,
        "--out",
        targetJpeg,
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    if ((await result.exited) !== 0) {
      throw new Error("macOS could not convert the screenshot to JPEG.");
    }
    return;
  }

  const commands: readonly (readonly string[])[] = [
    ["ffmpeg", "-y", "-i", sourcePng, "-q:v", "3", targetJpeg],
    ["magick", sourcePng, "-quality", "90", targetJpeg],
    ["convert", sourcePng, "-quality", "90", targetJpeg],
  ];
  for (const command of commands) {
    try {
      const result = Bun.spawn([...command], { stdout: "ignore", stderr: "ignore" });
      if ((await result.exited) === 0 && (await Bun.file(targetJpeg).exists())) {
        return;
      }
    } catch {}
  }
  throw new Error("Could not convert PNG screenshot to JPEG (install ffmpeg or ImageMagick).");
}

async function saveJpeg(file: string, input: string | Uint8Array) {
  let bytes: Uint8Array = typeof input === "string" ? Buffer.from(input, "base64") : input;
  const path = resolve(file);
  const folder = await mkdtemp(join(dirname(path), ".agent-phone-shot-"));
  try {
    const image = join(folder, "shot.jpg");
    if (hasBytesAt(bytes, 0, PNG_SIGNATURE)) {
      // [NOTE] CoreDevice ScreenCaptureService returns PNG and CoreSimulator can also fall back to PNG.
      const png = join(folder, "source.png");
      await writeFile(png, bytes);
      await convertPngToJpeg(png, image);
      bytes = await readFile(image);
    } else {
      await writeFile(image, bytes);
    }
    if (
      bytes.length < 4 ||
      !hasBytesAt(bytes, 0, JPEG_SOI) ||
      !hasBytesAt(bytes, bytes.length - 2, JPEG_EOI)
    ) {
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

function disconnectDirectTransport(client: WdaClient): void {
  client.close();
}

async function deleteAppiumSession(endpoint: string): Promise<void> {
  await request(endpoint, "DELETE");
}

export async function openMjpegSocket(
  udid: string,
  physical: boolean,
  mjpegServerPort: number,
  timeoutMs = 800,
): Promise<Socket> {
  const ports = mjpegServerPort === 9100 ? [9100] : [mjpegServerPort, 9100];
  const socketPath = physical ? env.usbmuxSocket() : "";
  let lastError: unknown;
  for (const port of ports) {
    try {
      return physical
        ? await usbmux.connectPort(udid, port, socketPath, timeoutMs)
        : await usbmux.connectTcp("127.0.0.1", port, timeoutMs);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("mjpeg_connect_failed");
}

export class IPhone implements Phone {
  private session?: Promise<IosSession>;
  private appiumSession?: Promise<AppiumSession>;
  private hidClient?: Promise<IosHidClient>;
  private screenPoints?: { width: number; height: number };

  constructor(
    private readonly udid: string,
    private readonly physical: boolean,
  ) {}

  private hidEnabled(): boolean {
    return this.physical && env.iosHidEnabled();
  }

  private async ensureHidClient(): Promise<IosHidClient> {
    if (this.hidClient) {
      try {
        const existing = await this.hidClient;
        if (existing.isOpen) return existing;
      } catch {}
      this.hidClient = undefined;
    }
    const pending = iosHid.connect(this.udid);
    this.hidClient = pending;
    try {
      return await pending;
    } catch (error) {
      if (this.hidClient === pending) {
        this.hidClient = undefined;
      }
      throw error;
    }
  }

  private dropHidClient(client: IosHidClient): void {
    client.close();
    this.hidClient = undefined;
  }

  private async checkDeviceLocked(): Promise<void> {
    if (!this.hidEnabled()) return;
    const lock = await iosHid.getLockState(this.udid).catch(() => undefined);
    if (lock?.locked || lock?.passcodeRequired) {
      throw new Error("device_locked: Unlock the iPhone before sending input.");
    }
  }

  private async tryDirectSession(): Promise<DirectSession | undefined> {
    if (this.session) {
      try {
        const existing = await this.session;
        return existing.kind === "direct" ? existing : undefined;
      } catch {
        return undefined;
      }
    }
    if (!env.iosDirectEnabled()) return undefined;
    try {
      const direct = await this.startDirect();
      this.session = Promise.resolve(direct);
      return direct;
    } catch {
      return undefined;
    }
  }

  private async resolveAxEndpoint(
    forceRefresh = false,
  ): Promise<{ host: string; port: number } | undefined> {
    if (!this.hidEnabled()) return undefined;
    try {
      let endpoint = await iosHid.resolveEndpoint(this.udid, { forceRefresh });
      if (!endpoint.axAuditPort && !forceRefresh) {
        endpoint = await iosHid.resolveEndpoint(this.udid, { forceRefresh: true });
      }
      if (!endpoint.axAuditPort) return undefined;
      return { host: endpoint.host, port: endpoint.axAuditPort };
    } catch {
      return undefined;
    }
  }

  private async coreDeviceAxControls(
    selector?: Selector,
    knownEndpoint?: { host: string; port: number },
  ): Promise<ParsedControl[] | undefined> {
    if (!this.hidEnabled()) return undefined;
    const readOnce = async (host: string, port: number): Promise<ParsedControl[]> => {
      const ax = await iosAx.connectAxAudit(host, port);
      try {
        const snap = await ax.snapshot();
        return snap.elements.filter((control) => matchesSelector(control, selector));
      } finally {
        ax.close();
      }
    };

    if (knownEndpoint) {
      try {
        return await readOnce(knownEndpoint.host, knownEndpoint.port);
      } catch {
        return undefined;
      }
    }

    let endpoint: { host: string; axAuditPort?: number } | undefined;
    let refreshed = false;
    try {
      endpoint = await iosHid.resolveEndpoint(this.udid);
      if (!endpoint.axAuditPort) {
        refreshed = true;
        endpoint = await iosHid.resolveEndpoint(this.udid, { forceRefresh: true });
      }
    } catch {
      return undefined;
    }
    if (!endpoint.axAuditPort) return undefined;

    try {
      return await readOnce(endpoint.host, endpoint.axAuditPort);
    } catch {
      if (refreshed) return undefined;
      try {
        const fresh = await iosHid.resolveEndpoint(this.udid, { forceRefresh: true });
        if (!fresh.axAuditPort) return undefined;
        return await readOnce(fresh.host, fresh.axAuditPort);
      } catch {
        return undefined;
      }
    }
  }

  private async resolveHidScreenPoints(): Promise<{ width: number; height: number } | undefined> {
    if (this.screenPoints) return this.screenPoints;
    const cached = await readCachedScreenPoints(this.udid);
    if (cached) {
      this.screenPoints = cached;
      return cached;
    }
    try {
      const display = await iosHid.getDisplayInfo(this.udid);
      const points = { width: display.width, height: display.height };
      this.screenPoints = points;
      await writeScreenCache(this.udid, {
        sessionId: "coredevice",
        width: points.width,
        height: points.height,
        pixelWidth: display.nativeWidth,
        pixelHeight: display.nativeHeight,
      });
      return points;
    } catch {
      return undefined;
    }
  }

  private async startDirect(): Promise<DirectSession> {
    let socket: Socket;
    if (this.physical) {
      socket = await usbmux.connectPort(this.udid, 8100, env.usbmuxSocket(), 1000);
    } else {
      const { wdaLocalPort } = await allocateIosPorts(this.udid);
      socket = await usbmux.connectTcp("127.0.0.1", wdaLocalPort, 500);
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
    if (env.iosDirectEnabled()) {
      try {
        return await this.startDirect();
      } catch {}
      if (env.iosAutostartEnabled()) {
        try {
          const ports = await allocateIosPorts(this.udid);
          const started = await wdaRunner.ensureRunning(this.udid, this.physical, ports);
          if (started) {
            return await this.startDirect();
          }
        } catch {}
      }
    }
    await this.checkDeviceLocked();
    return this.startAppium();
  }

  async close(): Promise<void> {
    const hid = this.hidClient ? await this.hidClient.catch(() => undefined) : undefined;
    const primary = this.session ? await this.session.catch(() => undefined) : undefined;
    const fallback = this.appiumSession
      ? await this.appiumSession.catch(() => undefined)
      : undefined;
    this.hidClient = undefined;
    this.session = undefined;
    this.appiumSession = undefined;
    if (hid) {
      await hid.flushAndClose(60).catch(() => {
        hid.close();
      });
    }
    if (primary?.kind === "direct") {
      disconnectDirectTransport(primary.client);
    } else if (primary?.kind === "appium") {
      await deleteAppiumSession(primary.endpoint);
    }
    if (fallback && (primary?.kind !== "appium" || primary.endpoint !== fallback.endpoint)) {
      await deleteAppiumSession(fallback.endpoint);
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
    selector?: Selector,
  ): Promise<ParsedControl[] | undefined> {
    if (session.sourceUnsupported) return undefined;
    try {
      // [NOTE] iOS 18 WDA stalls on per-element visibility hit-testing unless excluded_attributes=visible is set.
      const reply = await session.client.request<unknown>(
        "GET",
        "/source?format=xml&excluded_attributes=visible",
      );
      const raw = reply.value;
      let parsed: ParsedSourceResult;
      if (typeof raw === "string") {
        if (!raw.trim()) {
          session.sourceUnsupported = true;
          return undefined;
        }
        parsed = parseWdaSourceXmlDetailed(raw);
      } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        parsed = parseWdaSourceTreeDetailed(raw as WdaSourceNode);
      } else {
        session.sourceUnsupported = true;
        return undefined;
      }
      if (parsed.applicationPoints) {
        this.screenPoints = parsed.applicationPoints;
        await cacheLogicalScreenPoints(this.udid, session.sessionId, parsed.applicationPoints);
      }
      return parsed.controls.filter((control) => matchesSelector(control, selector));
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

  private async elementControls(session: IosSession, selector?: Selector): Promise<Element[]> {
    const quoted = (value: string) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
    const terms: string[] = [];
    const includeVisible =
      session.kind !== "direct" || (selector?.id === undefined && selector?.text === undefined);
    if (includeVisible) terms.push("visible == 1");
    if (selector?.id !== undefined) terms.push(`name == ${quoted(selector.id)}`);
    if (selector?.text !== undefined) {
      const value = quoted(selector.text);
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
    return found.filter((element) => {
      const control = row(element);
      return (
        element.rect.width > 0 &&
        element.rect.height > 0 &&
        (selector?.id === undefined || control.id === selector.id) &&
        (selector?.text === undefined ||
          control.text === selector.text ||
          element.label === selector.text)
      );
    });
  }

  private async grabDirectScreenshotMjpeg(): Promise<Uint8Array | undefined> {
    if (!env.iosMjpegEnabled()) return undefined;
    try {
      const { mjpegServerPort } = await allocateIosPorts(this.udid);
      const socket = await openMjpegSocket(this.udid, this.physical, mjpegServerPort, 400);
      const bytes = await usbmux.grabMjpegFrame(socket, 800);
      if (
        bytes.length >= 4 &&
        hasBytesAt(bytes, 0, JPEG_SOI) &&
        hasBytesAt(bytes, bytes.length - 2, JPEG_EOI)
      ) {
        return bytes;
      }
    } catch {}
    return undefined;
  }

  private async sendWdaKey(session: IosSession, resolved: IosKey): Promise<void> {
    if (session.kind === "direct") {
      if (resolved.kind === "button" && resolved.name === "home") {
        // [NOTE] Face ID iPhones on iOS 18 reject /wda/pressButton { name: "home" }; /wda/homescreen works on all models.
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
      return;
    }
    if (resolved.kind === "button") {
      await this.mobileOn(session, "pressButton", { name: resolved.name });
    } else if (resolved.kind === "lock") {
      await this.mobileOn(session, "lock");
    } else {
      await this.mobileOn(session, "unlock");
    }
  }

  private async launchWdaApp(
    session: IosSession,
    bundleId: string,
    fresh: boolean,
    url?: string,
  ): Promise<void> {
    if (session.kind === "direct") {
      if (fresh) {
        await session.client
          .request("POST", `${session.prefix}/wda/apps/terminate`, { bundleId })
          .catch(() => {});
      }
      if (url) {
        await session.client.request("POST", `${session.prefix}/url`, { url });
        return;
      }
      await session.client.request("POST", `${session.prefix}/wda/apps/launch`, { bundleId });
      return;
    }
    if (fresh) {
      await this.mobileOn(session, "terminateApp", { bundleId }).catch(() => {});
    }
    if (url) {
      await this.mobileOn(session, "deepLink", { url, bundleId });
      return;
    }
    await this.mobileOn(session, "launchApp", { bundleId });
  }

  private async sendPointerActions(
    startX: number,
    startY: number,
    endX?: number,
    endY?: number,
  ): Promise<void> {
    const actions = [
      { type: "pointerMove", duration: 0, x: startX, y: startY },
      { type: "pointerDown", button: 0 },
      ...(endX !== undefined && endY !== undefined
        ? [{ type: "pointerMove", duration: 300, x: endX, y: endY }]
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
      let session: IosSession | undefined;
      if (this.hidEnabled()) {
        session = await this.tryDirectSession();
        if (!session) {
          const [lockResult, displayResult] = await Promise.allSettled([
            iosHid.getLockState(this.udid),
            iosHid.getDisplayInfo(this.udid),
          ]);
          const lock = lockResult.status === "fulfilled" ? lockResult.value : undefined;
          const display = displayResult.status === "fulfilled" ? displayResult.value : undefined;
          if (lock || display) {
            return {
              screenOn: display?.screenOn ?? null,
              locked: lock?.locked ?? false,
              app: null,
              keyboard: false,
            };
          }
        }
      }
      session ??= await this.ensureSession();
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
      if (this.hidEnabled()) {
        try {
          const [pngBytes, cachedPoints] = await Promise.all([
            iosHid.captureScreenshot(this.udid),
            this.screenPoints
              ? Promise.resolve(this.screenPoints)
              : readCachedScreenPoints(this.udid),
          ]);
          const dimensions = readImageDimensions(pngBytes);
          let points = cachedPoints;
          if (
            !points ||
            (dimensions && dimensions.width > dimensions.height !== points.width > points.height)
          ) {
            const display = await iosHid.getDisplayInfo(this.udid);
            points = { width: display.width, height: display.height };
          }
          const image = await saveJpeg(file, pngBytes);
          this.screenPoints = points;
          if (dimensions) {
            await writeScreenCache(this.udid, {
              sessionId: "coredevice",
              width: points.width,
              height: points.height,
              pixelWidth: dimensions.width,
              pixelHeight: dimensions.height,
            });
          }
          return { ...image, points };
        } catch {}
      }
      const session = await this.ensureSession();
      if (session.kind === "direct") {
        let rawBytes: Uint8Array | undefined = await this.grabDirectScreenshotMjpeg();
        if (!rawBytes) {
          const encoded = (await session.client.request<string>("GET", "/screenshot")).value;
          rawBytes = Buffer.from(encoded, "base64");
        }
        const dimensions = readImageDimensions(rawBytes);
        const cached = dimensions
          ? await readScreenCache(this.udid, session.sessionId, dimensions.width, dimensions.height)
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
        this.screenPoints = { width: points.width, height: points.height };
        if (!cached && dimensions) {
          await writeScreenCache(this.udid, {
            sessionId: session.sessionId,
            width: points.width,
            height: points.height,
            pixelWidth: dimensions.width,
            pixelHeight: dimensions.height,
          });
        }
        return { ...image, points: { width: points.width, height: points.height } };
      }
      const { width, height } = await request<{ width: number; height: number }>(
        `${session.endpoint}/window/rect`,
        "GET",
      );
      this.screenPoints = { width, height };
      const encoded = await request<string>(`${session.endpoint}/screenshot`, "GET");
      const image = await saveJpeg(file, encoded);
      return { ...image, points: { width, height } };
    }
    if (command === "wait") {
      let session: IosSession | undefined;
      if (this.hidEnabled()) {
        session = await this.tryDirectSession();
        if (!session) {
          await this.checkDeviceLocked();
          const axEndpoint = await this.resolveAxEndpoint();
          if (axEndpoint) {
            const start = performance.now();
            let activeEndpoint = axEndpoint;
            while (true) {
              let parsed = await this.coreDeviceAxControls(selector, activeEndpoint);
              if (parsed === undefined) {
                const refreshed = await this.resolveAxEndpoint(true);
                if (refreshed) {
                  activeEndpoint = refreshed;
                  parsed = await this.coreDeviceAxControls(selector, activeEndpoint);
                }
              }
              if (parsed === undefined) break;
              if (parsed.length > 0) {
                return { ms: Math.round(performance.now() - start) };
              }
              const left = 10_000 - (performance.now() - start);
              if (left <= 0) throw new Error("not_reached");
              await Bun.sleep(Math.min(200, left));
            }
          }
        }
      }
      session ??= await this.ensureSession();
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
      let session: IosSession | undefined;
      if (this.hidEnabled()) {
        session = await this.tryDirectSession();
        if (!session) {
          await this.checkDeviceLocked();
          const axControls = await this.coreDeviceAxControls(selector);
          if (axControls !== undefined) {
            if (command === "find") return toUiControl(one(axControls));
            return {
              elements: axControls
                .filter(
                  (control) => control.text || control.desc || control.id || control.clickable,
                )
                .map(toUiControl),
            };
          }
        }
      }
      session ??= await this.ensureSession();
      if (session.kind === "direct") {
        const parsed = await this.sourceControls(session, selector);
        if (parsed !== undefined) {
          if (command === "find") return toUiControl(one(parsed));
          return {
            elements: parsed
              .filter((control) => control.text || control.desc || control.id || control.clickable)
              .map(toUiControl),
          };
        }
      }
      const found = await this.elementControls(session, selector);
      const focused = (await this.active())?.[elementId];
      if (command === "find") return row(one(found), focused);
      return {
        elements: found
          .map((element) => row(element, focused))
          .filter((control) => control.text || control.desc || control.id || control.clickable),
      };
    }
    if (command === "open") {
      const target = words[0] ?? "";
      let bundleId: string;
      let url: string | undefined;
      if (/^https?:\/\//i.test(target)) {
        if (flags.url !== undefined || !isValidHttpUrl(target)) throw new Error("invalid_url");
        bundleId = "com.apple.mobilesafari";
        url = target;
      } else {
        if (!bundleIdPattern.test(target)) throw new Error("invalid_bundle_id");
        if (flags.url !== undefined && !isValidHttpUrl(flags.url)) throw new Error("invalid_url");
        bundleId = target;
        url = flags.url;
      }
      if (this.hidEnabled()) {
        await beforeInput();
        try {
          await iosHid.launchApp(this.udid, bundleId, { fresh: flags.fresh, url });
          return null;
        } catch {}
        const session = await this.ensureSession();
        await this.launchWdaApp(session, bundleId, Boolean(flags.fresh), url);
        return null;
      }
      const session = await this.ensureSession();
      await beforeInput();
      await this.launchWdaApp(session, bundleId, Boolean(flags.fresh), url);
      return null;
    }
    if (command === "paste") {
      if (!this.hidEnabled()) throw new Error("paste_requires_coredevice");
      const text = words[0] ?? "";
      await beforeInput();
      await iosHid.setPasteboardText(this.udid, text);
      return { bytes: Buffer.byteLength(text, "utf8") };
    }
    if (command === "key") {
      const resolved = resolveIosKey(words[0] ?? "");
      if (flags.meta !== undefined) throw new Error("unsupported_ios_key_meta");
      if (this.hidEnabled() && resolved.kind !== "unlock") {
        const client = await this.ensureHidClient().catch(() => undefined);
        if (client) {
          await beforeInput();
          try {
            if (resolved.kind === "lock") {
              await client.pressLock();
            } else if (resolved.name === "home") {
              await client.pressHome();
            } else if (resolved.name === "volumeUp") {
              await client.pressVolumeUp();
            } else {
              await client.pressVolumeDown();
            }
            return null;
          } catch {
            this.dropHidClient(client);
          }
          const fallbackSession = await this.ensureSession();
          await this.sendWdaKey(fallbackSession, resolved);
          return null;
        }
      }
      const session = await this.ensureSession();
      await beforeInput();
      await this.sendWdaKey(session, resolved);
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
        const developerDirectory = await appleDevices.developerDirectory();
        await beforeInput();
        await exec("xcrun", ["simctl", "addmedia", this.udid, localPath], {
          env: env.withDeveloperDir(developerDirectory),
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
      if (
        words.length !== (command === "swipe" ? 4 : 2) ||
        words.some((word) => !/^\d+$/.test(word))
      ) {
        throw new Error("invalid_coordinates");
      }
      const [startX, startY, endX, endY] = words.map(Number) as [number, number, number?, number?];
      if (this.hidEnabled()) {
        const points = await this.resolveHidScreenPoints();
        if (points) {
          const client = await this.ensureHidClient().catch(() => undefined);
          if (client) {
            await beforeInput();
            try {
              if (endX !== undefined && endY !== undefined) {
                await client.drag(
                  startX / points.width,
                  startY / points.height,
                  endX / points.width,
                  endY / points.height,
                  { steps: 12, durationMs: 250 },
                );
              } else {
                await client.tap(startX / points.width, startY / points.height, 50);
              }
              return null;
            } catch {
              this.dropHidClient(client);
            }
            await this.ensureSession();
            await this.sendPointerActions(startX, startY, endX, endY);
            return null;
          }
        }
      }
      await this.ensureSession();
      await beforeInput();
      await this.sendPointerActions(startX, startY, endX, endY);
      return null;
    }
    if (command === "tap") {
      let session: IosSession | undefined;
      if (this.hidEnabled()) {
        session = await this.tryDirectSession();
        if (!session) {
          await this.checkDeviceLocked();
          const axControls = await this.coreDeviceAxControls(selector);
          if (axControls !== undefined) {
            const target = one(axControls);
            const points = await this.resolveHidScreenPoints();
            if (points) {
              const client = await this.ensureHidClient().catch(() => undefined);
              if (client) {
                await beforeInput();
                try {
                  await client.tap(
                    target.center[0] / points.width,
                    target.center[1] / points.height,
                    50,
                  );
                  return toUiControl(target);
                } catch {
                  this.dropHidClient(client);
                }
                await this.ensureSession();
                await this.sendPointerActions(target.center[0], target.center[1]);
                return toUiControl(target);
              }
            }
          }
        }
      }
      session ??= await this.ensureSession();
      if (session.kind === "direct") {
        const parsed = await this.sourceControls(session, selector);
        if (parsed !== undefined) {
          const target = one(parsed);
          await beforeInput();
          if (this.hidEnabled()) {
            const points = await this.resolveHidScreenPoints();
            if (points) {
              const client = await this.ensureHidClient().catch(() => undefined);
              if (client) {
                try {
                  await client.tap(
                    target.center[0] / points.width,
                    target.center[1] / points.height,
                    50,
                  );
                  return toUiControl(target);
                } catch {
                  this.dropHidClient(client);
                }
              }
            }
          }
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
