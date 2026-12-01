const PACKET_FLAG_CONFIG = 1n << 63n;
const PACKET_FLAG_KEYFRAME = 1n << 62n;
const PACKET_PTS_MASK = (1n << 62n) - 1n;
const textDecoder = new TextDecoder();

const hex2 = (value) => value.toString(16).padStart(2, "0");

export function parseAvcCodecFromSps(bytes) {
  for (let i = 0; i < bytes.length - 4; i++) {
    let startLen = 0;
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) startLen = 3;
    else if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1)
      startLen = 4;
    if (!startLen) continue;
    const nalIdx = i + startLen;
    if (nalIdx + 3 >= bytes.length) break;
    if ((bytes[nalIdx] & 0x1f) === 7) {
      return `avc1.${hex2(bytes[nalIdx + 1])}${hex2(bytes[nalIdx + 2])}${hex2(bytes[nalIdx + 3])}`;
    }
    i = nalIdx;
  }
  return "avc1.42e01f";
}

export function parseBinaryVideoFrame(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 14) return null;
  const view = new DataView(buffer);
  const serialLen = view.getUint8(0);
  const headerOffset = 1 + serialLen;
  if (buffer.byteLength < headerOffset + 12) return null;

  const serial = textDecoder.decode(new Uint8Array(buffer, 1, serialLen));
  const ptsAndFlags = view.getBigUint64(headerOffset, false);
  const payloadSize = view.getUint32(headerOffset + 8, false);
  const payloadOffset = headerOffset + 12;
  if (buffer.byteLength < payloadOffset + payloadSize) return null;

  return {
    serial,
    isConfig: (ptsAndFlags & PACKET_FLAG_CONFIG) !== 0n,
    isKeyframe: (ptsAndFlags & PACKET_FLAG_KEYFRAME) !== 0n,
    ptsUs: Number(ptsAndFlags & PACKET_PTS_MASK),
    payload: new Uint8Array(buffer, payloadOffset, payloadSize),
  };
}

export class PhoneDecoder {
  constructor(serial, onUpdate) {
    this.serial = serial;
    this.onUpdate = onUpdate;
    this.supported =
      typeof VideoDecoder !== "undefined" && typeof EncodedVideoChunk !== "undefined";
    this.decoder = null;
    this.codec = null;
    this.configBytes = null;
    this.waitingForKey = true;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.hasFrame = false;
    this.canvases = new Set();
    this.backingCanvas = document.createElement("canvas");
    this.backingCtx = this.backingCanvas.getContext("2d");
  }

  attachCanvas(canvas) {
    if (!canvas) return;
    this.canvases.add(canvas);
    if (this.hasFrame && this.backingCanvas.width > 0 && this.backingCanvas.height > 0) {
      this.#blitTo(canvas);
    }
  }

  detachCanvas(canvas) {
    if (canvas) this.canvases.delete(canvas);
  }

  setMetaDimensions(width, height) {
    if (width > 0 && height > 0 && (this.videoWidth !== width || this.videoHeight !== height)) {
      this.videoWidth = width;
      this.videoHeight = height;
      this.#emitUpdate();
    }
  }

  handlePacket({ isConfig, isKeyframe, ptsUs, payload }) {
    if (!this.supported) return;

    if (isConfig) {
      this.configBytes = new Uint8Array(payload);
      this.#configure(parseAvcCodecFromSps(this.configBytes));
      this.waitingForKey = true;
      if (!isKeyframe) return;
    }

    if (this.decoder?.state !== "configured") return;
    if (this.waitingForKey) {
      if (!isKeyframe) return;
      this.waitingForKey = false;
    }

    // Annex-B WebCodecs without an AVCC description needs SPS/PPS prepended to IDR frames.
    let data = payload;
    if (isKeyframe && this.configBytes && !isConfig) {
      const merged = new Uint8Array(this.configBytes.length + payload.length);
      merged.set(this.configBytes, 0);
      merged.set(payload, this.configBytes.length);
      data = merged;
    }

    try {
      this.decoder.decode(
        new EncodedVideoChunk({ type: isKeyframe ? "key" : "delta", timestamp: ptsUs, data }),
      );
    } catch {
      this.waitingForKey = true;
    }
  }

  #configure(codec) {
    if (this.decoder?.state === "closed") this.decoder = null;
    if (!this.decoder) {
      this.decoder = new VideoDecoder({
        output: (frame) => this.#onFrame(frame),
        error: () => {
          this.waitingForKey = true;
          this.decoder = null;
        },
      });
    }
    this.codec = codec;
    this.decoder.configure({ codec, optimizeForLatency: true });
  }

  #onFrame(frame) {
    try {
      const width = frame.displayWidth || frame.codedWidth;
      const height = frame.displayHeight || frame.codedHeight;
      if (width <= 0 || height <= 0) return;

      const changed = !this.hasFrame || this.videoWidth !== width || this.videoHeight !== height;
      this.videoWidth = width;
      this.videoHeight = height;
      this.hasFrame = true;

      if (this.backingCanvas.width !== width || this.backingCanvas.height !== height) {
        this.backingCanvas.width = width;
        this.backingCanvas.height = height;
      }
      this.backingCtx?.drawImage(frame, 0, 0, width, height);
      for (const canvas of this.canvases) this.#blitTo(canvas);
      if (changed) this.#emitUpdate();
    } finally {
      frame.close();
    }
  }

  #emitUpdate() {
    this.onUpdate(this.serial, {
      width: this.videoWidth,
      height: this.videoHeight,
      hasFrame: this.hasFrame,
    });
  }

  #blitTo(canvas) {
    const { width: w, height: h } = this.backingCanvas;
    if (w <= 0 || h <= 0) return;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    canvas.getContext("2d")?.drawImage(this.backingCanvas, 0, 0);
  }

  dispose() {
    this.canvases.clear();
    this.configBytes = null;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.hasFrame = false;
    this.waitingForKey = true;
    if (this.decoder) {
      try {
        if (this.decoder.state !== "closed") this.decoder.close();
      } catch {}
      this.decoder = null;
    }
  }
}
