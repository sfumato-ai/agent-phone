import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import * as env from "./env";
import type { IosCaptureHeader, IosCaptureOptions, MirrorPacket } from "./types";

const exec = promisify(execFile);

const H264_CODEC_ID = 0x68323634;
const PACKET_FLAG_CONFIG = 1n << 63n;
const PACKET_FLAG_KEY_FRAME = 1n << 62n;
const MAX_PACKET_BYTES = 16 * 1024 * 1024;
const FIRST_FRAME_TIMEOUT_MS = 7_500;
const COMPILE_TIMEOUT_MS = 60_000;
const KILL_GRACE_MS = 500;
const EMPTY_BYTES = new Uint8Array(0);

const SWIFTC_FRAMEWORKS = [
  "-framework",
  "CoreMediaIO",
  "-framework",
  "AVFoundation",
  "-framework",
  "CoreMedia",
  "-framework",
  "CoreVideo",
  "-framework",
  "VideoToolbox",
  "-framework",
  "Foundation",
] as const;

// [NOTE] CoreMediaIO exposes wired iPhones only after enabling screen capture devices and pumping
// RunLoop.main (dispatchMain() starves the CoreMediaIO DAL mach ports and delivers zero frames).
const IOS_CAPTURE_SWIFT = `import AVFoundation
import CoreMedia
import CoreMediaIO
import CoreVideo
import Foundation
import VideoToolbox

let h264CodecId: UInt32 = 0x68323634
let packetFlagConfig: UInt64 = 1 << 63
let packetFlagKeyframe: UInt64 = 1 << 62
let packetPtsMask: UInt64 = (1 << 62) - 1
let annexBStartCode: [UInt8] = [0x00, 0x00, 0x00, 0x01]

func appendUInt32BE(_ value: UInt32, to bytes: inout [UInt8]) {
  var bigEndian = value.bigEndian
  withUnsafeBytes(of: &bigEndian) { bytes.append(contentsOf: $0) }
}

func appendUInt64BE(_ value: UInt64, to bytes: inout [UInt8]) {
  var bigEndian = value.bigEndian
  withUnsafeBytes(of: &bigEndian) { bytes.append(contentsOf: $0) }
}

func writeStderr(_ message: String) {
  let bytes = Array("\\(message)\\n".utf8)
  bytes.withUnsafeBytes { raw in
    guard let base = raw.baseAddress else { return }
    _ = Darwin.write(STDERR_FILENO, base, raw.count)
  }
}

func writeStdoutAll(_ bytes: [UInt8]) -> Bool {
  return bytes.withUnsafeBytes { raw in
    guard let base = raw.baseAddress else { return true }
    var written = 0
    while written < raw.count {
      let count = Darwin.write(STDOUT_FILENO, base.advanced(by: written), raw.count - written)
      if count > 0 {
        written += count
      } else if count == -1 && errno == EINTR {
        continue
      } else {
        return false
      }
    }
    return true
  }
}

func enableScreenCaptureDevices() {
  var property = CMIOObjectPropertyAddress(
    mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowScreenCaptureDevices),
    mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
    mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain)
  )
  var allow: UInt32 = 1
  _ = CMIOObjectSetPropertyData(
    CMIOObjectID(kCMIOObjectSystemObject),
    &property,
    0,
    nil,
    UInt32(MemoryLayout<UInt32>.size),
    &allow
  )
}

func normalizeUdid(_ value: String) -> String {
  return value.replacingOccurrences(of: "-", with: "").lowercased()
}

func discoverIosDevices() -> [AVCaptureDevice] {
  return AVCaptureDevice.DiscoverySession(
    deviceTypes: [.external],
    mediaType: .muxed,
    position: .unspecified
  ).devices.filter { $0.modelID == "iOS Device" }
}

func matchDevice(
  from devices: [AVCaptureDevice],
  udid: String,
  deviceName: String,
  allowSingleFallback: Bool
) -> AVCaptureDevice? {
  let targetUdid = normalizeUdid(udid)
  if !targetUdid.isEmpty,
     let exact = devices.first(where: { normalizeUdid($0.uniqueID) == targetUdid }) {
    return exact
  }
  if !deviceName.isEmpty {
    let named = devices.filter { $0.localizedName == deviceName }
    if named.count == 1 {
      return named[0]
    }
  }
  if allowSingleFallback && devices.count == 1 {
    return devices[0]
  }
  return nil
}

func findTargetDevice(udid: String, deviceName: String) -> AVCaptureDevice? {
  enableScreenCaptureDevices()
  var latestDevices: [AVCaptureDevice] = []
  for _ in 0..<12 {
    latestDevices = discoverIosDevices()
    if let matched = matchDevice(
      from: latestDevices,
      udid: udid,
      deviceName: deviceName,
      allowSingleFallback: deviceName.isEmpty
    ) {
      return matched
    }
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.1))
  }
  latestDevices = discoverIosDevices()
  if let matched = matchDevice(
    from: latestDevices,
    udid: udid,
    deviceName: deviceName,
    allowSingleFallback: true
  ) {
    return matched
  }
  let summary = latestDevices.map { "\\($0.localizedName) (\\($0.uniqueID))" }.joined(separator: ", ")
  writeStderr("No matching iOS capture device for udid=\\(udid) name=\\(deviceName) found=[\\(summary)]")
  return nil
}

final class CaptureController: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
  private let bitrate: Int32
  private let session = AVCaptureSession()
  private let captureQueue = DispatchQueue(label: "agent-phone.ios-capture.frames")
  private let signalQueue = DispatchQueue(label: "agent-phone.ios-capture.signals")
  private let writeLock = NSLock()
  private var signalSources: [DispatchSourceSignal] = []
  private var compressionSession: VTCompressionSession?
  private var encodedWidth: Int32 = 0
  private var encodedHeight: Int32 = 0
  private var firstPtsSeconds: Double?
  private var wroteCodecHeader = false
  private var lastConfigBytes: [UInt8] = []
  private var forceNextKeyframe = true
  private var started = false
  private var stopped = false

  init(bitrate: Int32) {
    self.bitrate = bitrate
    super.init()
  }

  func installSignalHandlers() {
    for sig in [SIGINT, SIGTERM] {
      let source = DispatchSource.makeSignalSource(signal: sig, queue: signalQueue)
      source.setEventHandler { [weak self] in
        self?.stopAndExit(0)
      }
      source.resume()
      signalSources.append(source)
    }
  }

  func start(device: AVCaptureDevice) -> Bool {
    guard let input = try? AVCaptureDeviceInput(device: device) else {
      writeStderr("Failed to create AVCaptureDeviceInput for \\(device.localizedName)")
      return false
    }
    guard session.canAddInput(input) else {
      writeStderr("Cannot add AVCaptureDeviceInput to capture session")
      return false
    }
    session.addInput(input)

    let output = AVCaptureVideoDataOutput()
    output.videoSettings = [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    ]
    output.alwaysDiscardsLateVideoFrames = true
    output.setSampleBufferDelegate(self, queue: captureQueue)

    guard session.canAddOutput(output) else {
      writeStderr("Cannot add AVCaptureVideoDataOutput to capture session")
      return false
    }
    session.addOutput(output)
    session.startRunning()
    writeLock.lock()
    started = true
    writeLock.unlock()
    return true
  }

  func stopAndExit(_ code: Int32) {
    writeLock.lock()
    if stopped {
      writeLock.unlock()
      return
    }
    stopped = true
    let wasStarted = started
    writeLock.unlock()

    if !wasStarted {
      _exit(code)
    }
    session.stopRunning()
    captureQueue.sync {
      self.invalidateCompressionSession()
    }
    exit(code)
  }

  private func invalidateCompressionSession() {
    guard let current = compressionSession else { return }
    VTCompressionSessionCompleteFrames(current, untilPresentationTimeStamp: .invalid)
    VTCompressionSessionInvalidate(current)
    compressionSession = nil
    encodedWidth = 0
    encodedHeight = 0
  }

  private func ensureCompressionSession(width: Int32, height: Int32) -> VTCompressionSession? {
    if let current = compressionSession, encodedWidth == width, encodedHeight == height {
      return current
    }
    invalidateCompressionSession()

    var created: VTCompressionSession?
    let status = VTCompressionSessionCreate(
      allocator: kCFAllocatorDefault,
      width: width,
      height: height,
      codecType: kCMVideoCodecType_H264,
      encoderSpecification: nil,
      imageBufferAttributes: nil,
      compressedDataAllocator: nil,
      outputCallback: nil,
      refcon: nil,
      compressionSessionOut: &created
    )
    guard status == noErr, let encoder = created else {
      writeStderr("VTCompressionSessionCreate failed with status \\(status)")
      return nil
    }

    VTSessionSetProperty(encoder, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
    VTSessionSetProperty(encoder, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
    VTSessionSetProperty(encoder, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_High_AutoLevel)
    VTSessionSetProperty(encoder, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: bitrate))
    VTSessionSetProperty(encoder, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: 60))
    VTSessionSetProperty(encoder, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: 30))
    VTSessionSetProperty(encoder, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: NSNumber(value: 1.0))
    VTCompressionSessionPrepareToEncodeFrames(encoder)

    compressionSession = encoder
    encodedWidth = width
    encodedHeight = height
    forceNextKeyframe = true
    return encoder
  }

  func captureOutput(
    _ output: AVCaptureOutput,
    didOutput sampleBuffer: CMSampleBuffer,
    from connection: AVCaptureConnection
  ) {
    guard let imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    let width = Int32(CVPixelBufferGetWidth(imageBuffer))
    let height = Int32(CVPixelBufferGetHeight(imageBuffer))
    guard width > 0, height > 0 else { return }

    guard let encoder = ensureCompressionSession(width: width, height: height) else { return }

    let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
    let duration = CMSampleBufferGetDuration(sampleBuffer)
    var frameProperties: CFDictionary?
    if forceNextKeyframe {
      frameProperties = [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary
      forceNextKeyframe = false
    }

    _ = VTCompressionSessionEncodeFrame(
      encoder,
      imageBuffer: imageBuffer,
      presentationTimeStamp: pts,
      duration: duration,
      frameProperties: frameProperties,
      infoFlagsOut: nil
    ) { [weak self] status, _, encodedBuffer in
      guard status == noErr, let encodedBuffer = encodedBuffer else { return }
      self?.handleEncodedSample(encodedBuffer)
    }
  }

  private func extractConfigBytes(
    from formatDescription: CMFormatDescription
  ) -> (config: [UInt8], nalHeaderLength: Int)? {
    var nalHeaderLength: Int32 = 4
    var parameterSetCount = 0
    let countStatus = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
      formatDescription,
      parameterSetIndex: 0,
      parameterSetPointerOut: nil,
      parameterSetSizeOut: nil,
      parameterSetCountOut: &parameterSetCount,
      nalUnitHeaderLengthOut: &nalHeaderLength
    )
    guard countStatus == noErr, parameterSetCount > 0 else { return nil }

    var config: [UInt8] = []
    for index in 0..<parameterSetCount {
      var pointer: UnsafePointer<UInt8>?
      var size = 0
      let itemStatus = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
        formatDescription,
        parameterSetIndex: index,
        parameterSetPointerOut: &pointer,
        parameterSetSizeOut: &size,
        parameterSetCountOut: nil,
        nalUnitHeaderLengthOut: nil
      )
      guard itemStatus == noErr, let bytes = pointer, size > 0 else { continue }
      config.append(contentsOf: annexBStartCode)
      config.append(contentsOf: UnsafeBufferPointer(start: bytes, count: size))
    }
    return (config, max(1, Int(nalHeaderLength)))
  }

  private func convertAvccToAnnexB(
    blockBuffer: CMBlockBuffer,
    nalHeaderLength: Int
  ) -> [UInt8]? {
    let totalLength = CMBlockBufferGetDataLength(blockBuffer)
    guard totalLength > 0 else { return nil }

    var lengthAtOffset = 0
    var pointer: UnsafeMutablePointer<Int8>?
    let status = CMBlockBufferGetDataPointer(
      blockBuffer,
      atOffset: 0,
      lengthAtOffsetOut: &lengthAtOffset,
      totalLengthOut: nil,
      dataPointerOut: &pointer
    )

    if status == kCMBlockBufferNoErr, let rawPointer = pointer, lengthAtOffset == totalLength {
      let sourceBytes = UnsafeRawPointer(rawPointer).assumingMemoryBound(to: UInt8.self)
      return convertPointerToAnnexB(
        sourceBytes,
        totalLength: totalLength,
        nalHeaderLength: nalHeaderLength
      )
    }

    var copied = [UInt8](repeating: 0, count: totalLength)
    let copyStatus = CMBlockBufferCopyDataBytes(
      blockBuffer,
      atOffset: 0,
      dataLength: totalLength,
      destination: &copied
    )
    guard copyStatus == kCMBlockBufferNoErr else { return nil }
    return copied.withUnsafeBufferPointer { buffer in
      guard let base = buffer.baseAddress else { return nil }
      return convertPointerToAnnexB(
        base,
        totalLength: totalLength,
        nalHeaderLength: nalHeaderLength
      )
    }
  }

  private func convertPointerToAnnexB(
    _ sourceBytes: UnsafePointer<UInt8>,
    totalLength: Int,
    nalHeaderLength: Int
  ) -> [UInt8]? {
    var output: [UInt8] = []
    output.reserveCapacity(totalLength + 32)
    var offset = 0
    while offset + nalHeaderLength <= totalLength {
      var nalLength = 0
      for byteIndex in 0..<nalHeaderLength {
        nalLength = (nalLength << 8) | Int(sourceBytes[offset + byteIndex])
      }
      offset += nalHeaderLength
      guard nalLength > 0, offset + nalLength <= totalLength else { break }
      output.append(contentsOf: annexBStartCode)
      output.append(contentsOf: UnsafeBufferPointer(start: sourceBytes.advanced(by: offset), count: nalLength))
      offset += nalLength
    }
    return output.isEmpty ? nil : output
  }

  private func handleEncodedSample(_ sampleBuffer: CMSampleBuffer) {
    guard let formatDescription = CMSampleBufferGetFormatDescription(sampleBuffer),
          let dataBuffer = CMSampleBufferGetDataBuffer(sampleBuffer),
          let extracted = extractConfigBytes(from: formatDescription),
          let frameBytes = convertAvccToAnnexB(
            blockBuffer: dataBuffer,
            nalHeaderLength: extracted.nalHeaderLength
          ) else {
      return
    }

    var isKeyframe = true
    if let attachments = CMSampleBufferGetSampleAttachmentsArray(
      sampleBuffer,
      createIfNecessary: false
    ) as? [[CFString: Any]],
       let first = attachments.first,
       let notSync = first[kCMSampleAttachmentKey_NotSync] as? Bool {
      isKeyframe = !notSync
    }

    let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
    let ptsSeconds = pts.isValid && pts.isNumeric ? CMTimeGetSeconds(pts) : 0.0
    let dimensions = CMVideoFormatDescriptionGetDimensions(formatDescription)

    writeLock.lock()
    if stopped {
      writeLock.unlock()
      return
    }

    let baseSeconds: Double
    if let existing = firstPtsSeconds {
      baseSeconds = existing
    } else {
      firstPtsSeconds = ptsSeconds
      baseSeconds = ptsSeconds
    }
    let relativeUs = UInt64(max(0.0, (ptsSeconds - baseSeconds) * 1_000_000.0)) & packetPtsMask

    var packetBytes: [UInt8] = []
    if !wroteCodecHeader {
      wroteCodecHeader = true
      appendUInt32BE(h264CodecId, to: &packetBytes)
      appendUInt32BE(UInt32(max(0, dimensions.width)), to: &packetBytes)
      appendUInt32BE(UInt32(max(0, dimensions.height)), to: &packetBytes)
    }

    if !extracted.config.isEmpty && (isKeyframe || extracted.config != lastConfigBytes) {
      lastConfigBytes = extracted.config
      appendUInt64BE(packetFlagConfig | relativeUs, to: &packetBytes)
      appendUInt32BE(UInt32(extracted.config.count), to: &packetBytes)
      packetBytes.append(contentsOf: extracted.config)
    }

    let frameFlags = (isKeyframe ? packetFlagKeyframe : 0) | relativeUs
    appendUInt64BE(frameFlags, to: &packetBytes)
    appendUInt32BE(UInt32(frameBytes.count), to: &packetBytes)
    packetBytes.append(contentsOf: frameBytes)

    let wroteOk = writeStdoutAll(packetBytes)
    if !wroteOk {
      stopped = true
    }
    writeLock.unlock()

    if !wroteOk {
      exit(0)
    }
  }
}

signal(SIGPIPE, SIG_IGN)
signal(SIGINT, SIG_IGN)
signal(SIGTERM, SIG_IGN)

let arguments = CommandLine.arguments
guard arguments.count >= 2, !arguments[1].isEmpty else {
  writeStderr("Usage: ios-capture <udid> [deviceName] [bitrate]")
  exit(2)
}

let targetUdid = arguments[1]
let targetDeviceName = arguments.count >= 3 ? arguments[2] : ""
let targetBitrate: Int32 = {
  if arguments.count >= 4, let parsed = Int32(arguments[3]), parsed > 0 {
    return parsed
  }
  return 6_000_000
}()

guard let device = findTargetDevice(udid: targetUdid, deviceName: targetDeviceName) else {
  exit(2)
}

let controller = CaptureController(bitrate: targetBitrate)
controller.installSignalHandlers()

guard controller.start(device: device) else {
  exit(1)
}

withExtendedLifetime(controller) {
  while true {
    RunLoop.main.run(until: Date.distantFuture)
  }
}
`;

const SOURCE_HASH = new Bun.CryptoHasher("sha256")
  .update(IOS_CAPTURE_SWIFT)
  .digest("hex")
  .slice(0, 16);

const inflightCompiles = new Map<string, Promise<string>>();

function concatBytes(first: Uint8Array, second: Uint8Array): Uint8Array {
  if (first.byteLength === 0) return second;
  if (second.byteLength === 0) return first;
  const combined = new Uint8Array(first.byteLength + second.byteLength);
  combined.set(first, 0);
  combined.set(second, first.byteLength);
  return combined;
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function compileBinary(cacheRoot: string, binaryPath: string): Promise<string> {
  await mkdir(cacheRoot, { recursive: true });
  const token = crypto.randomUUID();
  const sourcePath = join(cacheRoot, `ios-capture-${SOURCE_HASH}.${token}.swift`);
  const tempBinaryPath = join(cacheRoot, `ios-capture-${SOURCE_HASH}.${token}.tmp`);

  try {
    await writeFile(sourcePath, IOS_CAPTURE_SWIFT, { flag: "wx" });
    await exec("swiftc", ["-O", ...SWIFTC_FRAMEWORKS, sourcePath, "-o", tempBinaryPath], {
      timeout: COMPILE_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
    });
    // [NOTE] Atomic rename prevents concurrent readers from executing a partially written binary.
    await rename(tempBinaryPath, binaryPath);
    return binaryPath;
  } finally {
    await rm(sourcePath, { force: true });
    await rm(tempBinaryPath, { force: true });
  }
}

export async function ensureBinary(): Promise<string> {
  const cacheRoot = env.iosCacheRoot();
  const binaryPath = join(cacheRoot, `ios-capture-${SOURCE_HASH}.bin`);
  if (await isExecutable(binaryPath)) return binaryPath;

  const existing = inflightCompiles.get(binaryPath);
  if (existing) return existing;

  const compilation = compileBinary(cacheRoot, binaryPath).finally(() => {
    if (inflightCompiles.get(binaryPath) === compilation) {
      inflightCompiles.delete(binaryPath);
    }
  });
  inflightCompiles.set(binaryPath, compilation);
  return compilation;
}

export function createH264StreamParser(
  onHeader: (header: IosCaptureHeader) => void,
  onPacket: (packet: Extract<MirrorPacket, { kind: "frame" }>) => void,
): (chunk: Uint8Array) => void {
  let buffer: Uint8Array = EMPTY_BYTES;
  let parsedHeader = false;

  return (chunk: Uint8Array) => {
    if (chunk.byteLength === 0) return;
    buffer = concatBytes(buffer, chunk);

    if (!parsedHeader) {
      if (buffer.byteLength < 12) return;
      const headerView = new DataView(buffer.buffer, buffer.byteOffset, 12);
      const codecId = headerView.getUint32(0, false);
      const width = headerView.getUint32(4, false);
      const height = headerView.getUint32(8, false);
      if (codecId !== H264_CODEC_ID || width === 0 || height === 0) {
        buffer = EMPTY_BYTES;
        throw new Error(
          `Unexpected H.264 codec header: 0x${codecId.toString(16)} (${width}x${height}).`,
        );
      }
      buffer = buffer.byteLength === 12 ? EMPTY_BYTES : buffer.subarray(12);
      parsedHeader = true;
      onHeader({ width, height });
    }

    while (buffer.byteLength >= 12) {
      const packetView = new DataView(buffer.buffer, buffer.byteOffset, 12);
      const ptsAndFlags = packetView.getBigUint64(0, false);
      const payloadSize = packetView.getUint32(8, false);
      if (payloadSize > MAX_PACKET_BYTES) {
        buffer = EMPTY_BYTES;
        throw new Error(`H.264 packet size ${payloadSize} exceeds limit.`);
      }
      const totalSize = 12 + payloadSize;
      if (buffer.byteLength < totalSize) return;

      const header = buffer.slice(0, 12);
      const payload = buffer.slice(12, totalSize);
      buffer = buffer.byteLength === totalSize ? EMPTY_BYTES : buffer.subarray(totalSize);

      onPacket({
        kind: "frame",
        header,
        payload,
        config: (ptsAndFlags & PACKET_FLAG_CONFIG) !== 0n,
        keyframe: (ptsAndFlags & PACKET_FLAG_KEY_FRAME) !== 0n,
      });
    }
  };
}

export async function streamH264(options: IosCaptureOptions): Promise<boolean> {
  if (process.platform !== "darwin" || !env.iosCaptureEnabled() || options.signal.aborted) {
    return false;
  }

  let binaryPath: string;
  try {
    binaryPath = await ensureBinary();
  } catch {
    return false;
  }
  if (options.signal.aborted) return false;

  const args = [options.udid, options.deviceName ?? "", String(env.mirrorBitrate())];
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(binaryPath, args, { stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    return false;
  }

  const stdout = child.stdout;
  if (!stdout) {
    try {
      child.kill("SIGTERM");
    } catch {}
    return false;
  }
  child.stderr?.resume();

  return new Promise<boolean>((resolve) => {
    let receivedHeader = false;
    let receivedFrame = false;
    let settled = false;
    let terminated = false;

    const terminateChild = () => {
      if (terminated) return;
      terminated = true;
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        child.kill("SIGTERM");
      } catch {
        return;
      }
      const forceKillTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
      }, KILL_GRACE_MS);
      forceKillTimer.unref?.();
      child.once("exit", () => clearTimeout(forceKillTimer));
    };

    const finish = (streamed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(firstFrameTimer);
      options.signal.removeEventListener("abort", onAbort);
      stdout.off("data", onStdoutData);
      child.off("error", onChildStop);
      child.off("close", onChildStop);
      resolve(streamed);
    };

    const firstFrameTimer = setTimeout(() => {
      terminateChild();
      finish(false);
    }, FIRST_FRAME_TIMEOUT_MS);

    const parseChunk = createH264StreamParser(
      (header) => {
        if (settled || options.signal.aborted) return;
        receivedHeader = true;
        options.onHeader(header);
      },
      (packet) => {
        if (settled || options.signal.aborted) return;
        if (receivedHeader && !packet.config) {
          receivedFrame = true;
          clearTimeout(firstFrameTimer);
        }
        options.onPacket(packet);
      },
    );

    const onStdoutData = (chunk: Buffer | Uint8Array) => {
      if (settled) return;
      try {
        parseChunk(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      } catch {
        terminateChild();
        finish(receivedHeader && receivedFrame);
      }
    };

    const onAbort = () => {
      terminateChild();
      finish(receivedHeader && receivedFrame);
    };

    const onChildStop = () => {
      finish(receivedHeader && receivedFrame);
    };

    options.signal.addEventListener("abort", onAbort, { once: true });
    stdout.on("data", onStdoutData);
    child.once("error", onChildStop);
    child.once("close", onChildStop);

    if (options.signal.aborted) {
      onAbort();
    }
  });
}
