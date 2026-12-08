const PACKET_FLAG_CONFIG = 1n << 63n;
const PACKET_FLAG_KEYFRAME = 1n << 62n;
const PACKET_PTS_MASK = (1n << 62n) - 1n;
const MAX_DECODE_QUEUE_SIZE = 4;
const textDecoder = new TextDecoder();

const toHexByte = (value) => value.toString(16).padStart(2, "0");

export function parseAvcCodecFromSps(bytes) {
  for (let i = 0; i < bytes.length - 4; i++) {
    let startLength = 0;
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) startLength = 3;
    else if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1)
      startLength = 4;
    if (!startLength) continue;
    const nalIndex = i + startLength;
    if (nalIndex + 3 >= bytes.length) break;
    if ((bytes[nalIndex] & 0x1f) === 7) {
      return `avc1.${toHexByte(bytes[nalIndex + 1])}${toHexByte(bytes[nalIndex + 2])}${toHexByte(bytes[nalIndex + 3])}`;
    }
    i = nalIndex;
  }
  return "avc1.42e01f";
}

export function parseBinaryVideoFrame(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 14) return null;
  const view = new DataView(buffer);
  const serialLength = view.getUint8(0);
  const headerOffset = 1 + serialLength;
  if (buffer.byteLength < headerOffset + 12) return null;

  const serial = textDecoder.decode(new Uint8Array(buffer, 1, serialLength));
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
    this.codecMode = "h264";
    this.decodingImage = false;
    this.disposed = false;
    this.decoder = null;
    this.codec = null;
    this.configBytes = null;
    this.waitingForKey = true;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.hasFrame = false;
    this.canvases = new Set();
    this.backingCanvas = document.createElement("canvas");
    this.backingContext = this.backingCanvas.getContext("2d");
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

  setCodec(codec) {
    const mode = codec === "jpeg" ? "jpeg" : "h264";
    if (this.codecMode === mode) return;
    this.codecMode = mode;
    if (mode === "jpeg") {
      this.waitingForKey = false;
      if (this.decoder) {
        try {
          if (this.decoder.state !== "closed") this.decoder.close();
        } catch {}
        this.decoder = null;
      }
    } else {
      this.waitingForKey = true;
    }
  }

  setMetaDimensions(width, height) {
    if (width > 0 && height > 0 && (this.videoWidth !== width || this.videoHeight !== height)) {
      this.videoWidth = width;
      this.videoHeight = height;
      this.#emitUpdate();
    }
  }

  handlePacket({ isConfig, isKeyframe, ptsUs, payload }) {
    if (this.codecMode === "jpeg") {
      this.#handleImagePacket(payload);
      return;
    }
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
    // [NOTE] Drop delta frames when WebCodecs falls behind so playback snaps back to live on the next keyframe.
    if (!isConfig && !isKeyframe && this.decoder.decodeQueueSize > MAX_DECODE_QUEUE_SIZE) {
      this.waitingForKey = true;
      return;
    }

    // [NOTE] Annex-B WebCodecs without an AVCC description needs SPS/PPS prepended to IDR frames.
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
      this.backingContext?.drawImage(frame, 0, 0, width, height);
      for (const canvas of this.canvases) this.#blitTo(canvas);
      if (changed) this.#emitUpdate();
    } finally {
      frame.close();
    }
  }

  #handleImagePacket(payload) {
    if (this.disposed || this.decodingImage || !payload?.byteLength) return;
    if (typeof createImageBitmap !== "function") return;
    this.decodingImage = true;
    const mime = payload[0] === 0x89 && payload[1] === 0x50 ? "image/png" : "image/jpeg";
    const blob = new Blob([payload], { type: mime });
    createImageBitmap(blob)
      .then((bitmap) => {
        try {
          if (this.disposed) return;
          const width = bitmap.width;
          const height = bitmap.height;
          if (width <= 0 || height <= 0) return;

          const changed =
            !this.hasFrame || this.videoWidth !== width || this.videoHeight !== height;
          this.videoWidth = width;
          this.videoHeight = height;
          this.hasFrame = true;

          if (this.backingCanvas.width !== width || this.backingCanvas.height !== height) {
            this.backingCanvas.width = width;
            this.backingCanvas.height = height;
          }
          this.backingContext?.drawImage(bitmap, 0, 0, width, height);
          for (const canvas of this.canvases) this.#blitTo(canvas);
          if (changed) this.#emitUpdate();
        } finally {
          bitmap.close();
        }
      })
      .catch(() => {})
      .finally(() => {
        this.decodingImage = false;
      });
  }

  #emitUpdate() {
    this.onUpdate(this.serial, {
      width: this.videoWidth,
      height: this.videoHeight,
      hasFrame: this.hasFrame,
    });
  }

  #blitTo(canvas) {
    const { width, height } = this.backingCanvas;
    if (width <= 0 || height <= 0) return;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    canvas.getContext("2d")?.drawImage(this.backingCanvas, 0, 0);
  }

  dispose() {
    this.disposed = true;
    this.decodingImage = false;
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
