import type { SpawnOptions } from "node:child_process";

export type Platform = "android" | "ios";

export type DeviceKind = "usb" | "emulator" | "simulator";

export type DeviceTarget =
  | { platform: "ios"; kind: "simulator" | "usb"; udid: string; serial: string }
  | { platform: "android"; serial: string };

export type Device = {
  serial: string;
  state: string;
  model: string;
  platform?: Platform;
  kind?: DeviceKind;
};

export type DeviceInfo = Device & {
  name?: string;
  android?: string;
  osVersion?: string;
  battery?: number | null;
  tempC?: number | null;
  problem?: string | null;
};

export type DeviceFacts = {
  booted: boolean;
  android: string;
  name: string;
  battery: number | null;
  tempC: number | null;
};

export type ShellResult = {
  output: string;
  exit: number;
};

export type AdbStream = {
  read(size?: number): Promise<Buffer>;
  write(bytes: Uint8Array | Buffer): void;
  close(): void;
};

export type Selector = {
  text?: string;
  id?: string;
};

export type ActionFlags = {
  fresh?: boolean;
  meta?: number;
  scan?: boolean;
  url?: string;
  compact?: boolean;
  snapshot?: boolean;
};

export interface Phone {
  drive(
    command: string,
    words: string[],
    selector: Selector | undefined,
    beforeInput: () => Promise<void>,
    flags?: ActionFlags,
  ): Promise<unknown>;
  close(): Promise<void>;
}

export type MirrorInput =
  | {
      kind: "touch";
      action: "down" | "move" | "up" | "cancel";
      x: number;
      y: number;
      width: number;
      height: number;
    }
  | {
      kind: "scroll";
      x: number;
      y: number;
      width: number;
      height: number;
      hScroll: number;
      vScroll: number;
    }
  | {
      kind: "key";
      action: "down" | "up";
      keycode: number;
      meta: number;
      repeat?: number;
    }
  | { kind: "text"; text: string }
  | { kind: "paste"; text: string };

export type MirrorPacket =
  | {
      kind: "meta";
      codec: "h264" | "jpeg";
      width: number;
      height: number;
      deviceWidth: number;
      deviceHeight: number;
    }
  | { kind: "frame"; header: Uint8Array; payload: Uint8Array; config: boolean; keyframe: boolean };

export type MirrorEvent =
  | MirrorPacket
  | { kind: "error"; type: string; message: string }
  | { kind: "closed"; reason: string };

export type WatchOptions = {
  host?: string;
  port?: number;
  initialSerial?: string;
  listDevices?: (probe?: boolean) => Promise<DeviceInfo[]>;
};

export type WatchHandle = {
  url: string;
  port: number;
  owner: string;
  stop: () => void;
};

export type UsbmuxDevice = {
  deviceId: number;
  udid: string;
  connectionType: string;
};

export type WdaResponse<T> = {
  status: number;
  sessionId?: string;
  value: T;
};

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

export type IosKey =
  | { kind: "button"; name: "home" | "volumeUp" | "volumeDown" }
  | { kind: "lock" }
  | { kind: "unlock" };

export type IosPorts = {
  wdaLocalPort: number;
  mjpegServerPort: number;
  derivedDataPath: string;
};

export type IosCaptureHeader = {
  width: number;
  height: number;
};

export type IosCaptureHandle = {
  width: number;
  height: number;
  stop: () => void;
};

export type IosCaptureOptions = {
  udid: string;
  deviceName?: string;
  signal: AbortSignal;
  onHeader: (header: IosCaptureHeader) => void;
  onPacket: (packet: Extract<MirrorPacket, { kind: "frame" }>) => void;
};

export type WdaSpawnedProcess = {
  exitCode?: number | null;
  unref(): void;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
  off?(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  off?(event: "error", listener: (error: Error) => void): unknown;
};

export type WdaSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => WdaSpawnedProcess;

export type WdaStartOptions = {
  timeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
  developerDir?: string;
  xcodebuildBin?: string;
  spawn?: WdaSpawnFn;
  probe?: () => Promise<boolean>;
};

export type XpcTaggedValue =
  | { kind: "int64"; value: bigint }
  | { kind: "uint64"; value: bigint }
  | { kind: "date"; nanoseconds: bigint }
  | { kind: "uuid"; bytes: Uint8Array }
  | { kind: "fd"; value: number }
  | { kind: "shmem"; length: number }
  | { kind: "fileTransfer"; messageId: bigint; value: XpcValue };

export type XpcValue =
  | null
  | boolean
  | number
  | string
  | Uint8Array
  | XpcTaggedValue
  | XpcValue[]
  | XpcDictionary;

export type XpcDictionary = {
  [key: string]: XpcValue;
};

export type XpcWrapperFrame = {
  flags: number;
  messageId: bigint;
  payload: XpcValue | undefined;
};

export type RemotectlDevice = {
  udid: string;
  interfaceName?: string;
  hasIndigoService: boolean;
};

export type RemotectlDumpstate = {
  localHostUuid?: string;
  devices: RemotectlDevice[];
};

export type IosHidEndpoint = {
  host: string;
  rsdPort: number;
  indigoPort: number;
  appServicePort?: number;
  screenCapturePort?: number;
  deviceInfoPort?: number;
  pasteboardPort?: number;
  axAuditPort?: number;
};

export type IosLockState = {
  locked: boolean;
  passcodeRequired: boolean;
  unlockedSinceBoot: boolean | null;
};

export type IosAxElement = ParsedControl & {
  platformElement?: Uint8Array;
  frame?: { x: number; y: number; width: number; height: number };
  traits?: string[];
};

export type IosAxSnapshot = {
  elements: IosAxElement[];
  app: string | null;
};

export type ConnectAxAuditOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  rsdCheckin?: boolean;
};

export type AxSnapshotOptions = {
  maxElements?: number;
  stepTimeoutMs?: number;
  totalTimeoutMs?: number;
  signal?: AbortSignal;
};

export type AxAuditSession = {
  readonly isOpen: boolean;
  snapshot(options?: AxSnapshotOptions): Promise<IosAxSnapshot>;
  close(): void;
};

export type IosDisplayInfo = {
  nativeWidth: number;
  nativeHeight: number;
  width: number;
  height: number;
  pointScale: number;
  screenOn: boolean | null;
};

export type IosScreenCaptureClient = {
  readonly isOpen: boolean;
  capture(signal?: AbortSignal): Promise<Uint8Array>;
  close(): void;
};

export type IosHidDigitizerEventType = "start" | "move" | "end";

export type IosHidButtonState = "down" | "up" | "canceled";

export type IosHidEdge = "none" | "top" | "left" | "bottom" | "right";

export type IosHidDragOptions = {
  steps?: number;
  durationMs?: number;
  edge?: IosHidEdge;
  signal?: AbortSignal;
};

export interface IosHidClient {
  readonly endpoint: IosHidEndpoint;
  readonly isOpen: boolean;
  sendDigitizer(
    normalizedX: number,
    normalizedY: number,
    eventType: IosHidDigitizerEventType,
    edge?: IosHidEdge,
  ): void;
  sendButton(usagePage: number, usageCode: number, state: IosHidButtonState): void;
  tap(
    normalizedX: number,
    normalizedY: number,
    holdMs?: number,
    signal?: AbortSignal,
  ): Promise<void>;
  drag(
    startX: number,
    startY: number,
    endX: number,
    endY: number,
    options?: IosHidDragOptions,
  ): Promise<void>;
  pressButton(
    usagePage: number,
    usageCode: number,
    holdMs?: number,
    signal?: AbortSignal,
  ): Promise<void>;
  pressHome(signal?: AbortSignal): Promise<void>;
  pressAppSwitcher(signal?: AbortSignal): Promise<void>;
  pressVolumeUp(signal?: AbortSignal): Promise<void>;
  pressVolumeDown(signal?: AbortSignal): Promise<void>;
  pressLock(signal?: AbortSignal): Promise<void>;
  flushAndClose(drainMs?: number): Promise<void>;
  close(): void;
}
