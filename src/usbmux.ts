import { createConnection, type Socket } from "node:net";
import { SaxesParser } from "saxes";

const USBMUX_VERSION_PLIST = 1;
const USBMUX_MSG_PLIST = 8;
const USBMUX_HEADER_LEN = 16;
const MAX_PLIST_FRAME_BYTES = 4 * 1024 * 1024;

let nextTag = 1;

export type UsbmuxDevice = {
  deviceId: number;
  udid: string;
  connectionType: string;
};

export class WdaHttpError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export type WdaResponse<T> = {
  status: number;
  sessionId?: string;
  value: T;
};

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function encodeXmlPlist(obj: Record<string, string | number>): string {
  const entries: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    entries.push(`<key>${escapeXml(key)}</key>`);
    if (typeof value === "number") {
      entries.push(`<integer>${Math.trunc(value)}</integer>`);
    } else {
      entries.push(`<string>${escapeXml(value)}</string>`);
    }
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    `<plist version="1.0"><dict>${entries.join("")}</dict></plist>`,
  ].join("\n");
}

type PlistContainer =
  | { kind: "dict"; obj: Record<string, unknown>; currentKey?: string }
  | { kind: "array"; arr: unknown[] };

export function parseXmlPlist(xml: string): unknown {
  const parser = new SaxesParser();
  const stack: PlistContainer[] = [];
  let root: unknown;
  let scalarTag: string | null = null;
  let scalarText = "";

  const attach = (value: unknown) => {
    const top = stack.at(-1);
    if (!top) {
      root = value;
    } else if (top.kind === "array") {
      top.arr.push(value);
    } else if (top.currentKey !== undefined) {
      top.obj[top.currentKey] = value;
      top.currentKey = undefined;
    }
  };

  parser.on("error", (err) => {
    throw err;
  });

  parser.on("opentag", (tag) => {
    switch (tag.name) {
      case "dict":
        stack.push({ kind: "dict", obj: {} });
        break;
      case "array":
        stack.push({ kind: "array", arr: [] });
        break;
      case "key":
      case "string":
      case "integer":
      case "real":
      case "data":
        scalarTag = tag.name;
        scalarText = "";
        break;
    }
  });

  parser.on("text", (text) => {
    if (scalarTag !== null) scalarText += text;
  });

  parser.on("closetag", (tag) => {
    switch (tag.name) {
      case "dict": {
        const frame = stack.pop();
        if (frame?.kind === "dict") attach(frame.obj);
        break;
      }
      case "array": {
        const frame = stack.pop();
        if (frame?.kind === "array") attach(frame.arr);
        break;
      }
      case "key": {
        const top = stack.at(-1);
        if (top?.kind === "dict") top.currentKey = scalarText;
        scalarTag = null;
        scalarText = "";
        break;
      }
      case "string":
        attach(scalarText);
        scalarTag = null;
        scalarText = "";
        break;
      case "integer":
        attach(Number.parseInt(scalarText.trim(), 10));
        scalarTag = null;
        scalarText = "";
        break;
      case "real":
        attach(Number.parseFloat(scalarText.trim()));
        scalarTag = null;
        scalarText = "";
        break;
      case "data":
        attach(scalarText.trim());
        scalarTag = null;
        scalarText = "";
        break;
      case "true":
        attach(true);
        break;
      case "false":
        attach(false);
        break;
    }
  });

  parser.write(xml).close();
  return root;
}

function encodePlistFrame(obj: Record<string, string | number>, tag: number): Buffer {
  const payload = Buffer.from(encodeXmlPlist(obj), "utf8");
  const header = Buffer.allocUnsafe(USBMUX_HEADER_LEN);
  header.writeUInt32LE(USBMUX_HEADER_LEN + payload.length, 0);
  header.writeUInt32LE(USBMUX_VERSION_PLIST, 4);
  header.writeUInt32LE(USBMUX_MSG_PLIST, 8);
  header.writeUInt32LE(tag >>> 0, 12);
  return Buffer.concat([header, payload]);
}

function htons(port: number): number {
  return ((port & 0xff) << 8) | ((port >> 8) & 0xff);
}

function normalizeUdid(udid: string): string {
  return udid.replaceAll("-", "").toLowerCase();
}

export function sameUdid(a: string, b: string): boolean {
  return a === b || normalizeUdid(a) === normalizeUdid(b);
}

function connectSocket(
  target: { path: string } | { host: string; port: number },
  timeoutMs: number,
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(target);
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      socket.off("connect", onConnect);
      socket.off("error", onError);
      socket.off("close", onClose);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    };

    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };

    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error("socket_closed_before_connect"));

    const timer = setTimeout(() => fail(new Error("socket_connect_timeout")), timeoutMs);
    socket.on("connect", onConnect);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

export function connectTcp(host: string, port: number, timeoutMs = 500): Promise<Socket> {
  return connectSocket({ host, port }, timeoutMs);
}

function sendPlistRequest(
  socket: Socket,
  request: Record<string, string | number>,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const tag = nextTag;
  nextTag = (nextTag % 0x7fffffff) + 1;
  const frame = encodePlistFrame(request, tag);

  return new Promise((resolve, reject) => {
    let settled = false;
    let buf: Buffer = Buffer.alloc(0);

    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      if (buf.length < USBMUX_HEADER_LEN) return;

      const totalLength = buf.readUInt32LE(0);
      if (totalLength < USBMUX_HEADER_LEN || totalLength > MAX_PLIST_FRAME_BYTES) {
        fail(new Error(`usbmux_invalid_frame_length: ${totalLength}`));
        return;
      }
      if (buf.length < totalLength) return;

      const xml = buf.subarray(USBMUX_HEADER_LEN, totalLength).toString("utf8");
      const trailing = buf.subarray(totalLength);
      settled = true;
      cleanup();
      if (trailing.length > 0) {
        socket.unshift(trailing);
      }
      try {
        const parsed = parseXmlPlist(xml);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("usbmux_invalid_plist_reply"));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    };

    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error("usbmux_socket_closed"));
    const timer = setTimeout(() => fail(new Error("usbmux_timeout")), timeoutMs);

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.write(frame);
  });
}

export function usbmuxSocketPath(): string {
  return (
    process.env.AGENT_PHONE_USBMUX_SOCKET?.trim() ||
    process.env.AGENT_PHONE_WDA_SOCKET?.trim() ||
    "/var/run/usbmuxd"
  );
}

export async function listUsbDevices(
  socketPath = "/var/run/usbmuxd",
  timeoutMs = 2000,
): Promise<UsbmuxDevice[]> {
  const socket = await connectSocket({ path: socketPath }, timeoutMs);
  try {
    const reply = await sendPlistRequest(
      socket,
      {
        MessageType: "ListDevices",
        ClientVersionString: "agent-phone",
        ProgName: "agent-phone",
      },
      timeoutMs,
    );
    const rawList = Array.isArray(reply.DeviceList) ? reply.DeviceList : [];
    const devices: UsbmuxDevice[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      const props =
        entry.Properties && typeof entry.Properties === "object"
          ? (entry.Properties as Record<string, unknown>)
          : entry;
      const deviceId =
        typeof entry.DeviceID === "number"
          ? entry.DeviceID
          : typeof props.DeviceID === "number"
            ? props.DeviceID
            : undefined;
      const udid = typeof props.SerialNumber === "string" ? props.SerialNumber : undefined;
      const connectionType = typeof props.ConnectionType === "string" ? props.ConnectionType : "";
      if (deviceId === undefined || !udid) continue;
      if (connectionType && connectionType !== "USB") continue;
      devices.push({
        deviceId,
        udid,
        connectionType: connectionType || "USB",
      });
    }
    return devices;
  } finally {
    socket.destroy();
  }
}

export async function connectUsbPort(
  udid: string,
  devicePort: number,
  socketPath = "/var/run/usbmuxd",
  timeoutMs = 2000,
): Promise<Socket> {
  const devices = await listUsbDevices(socketPath, timeoutMs);
  const device =
    devices.find((d) => d.udid === udid) ?? devices.find((d) => sameUdid(d.udid, udid));
  if (!device) {
    throw new Error("usbmux_device_not_found");
  }

  const socket = await connectSocket({ path: socketPath }, timeoutMs);
  try {
    const reply = await sendPlistRequest(
      socket,
      {
        MessageType: "Connect",
        ClientVersionString: "agent-phone",
        ProgName: "agent-phone",
        DeviceID: device.deviceId,
        PortNumber: htons(devicePort),
      },
      timeoutMs,
    );
    if (reply.Number !== 0) {
      throw new Error(`usbmux_connect_failed: ${String(reply.Number)}`);
    }
    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

const CRLF = Buffer.from("\r\n");
const HEADER_END = Buffer.from("\r\n\r\n");
const JPEG_SOI = Buffer.from([0xff, 0xd8]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);
const MAX_MJPEG_FRAME_BYTES = 16 * 1024 * 1024;

export function grabMjpegFrame(socket: Socket, timeoutMs = 1500): Promise<Uint8Array> {
  socket.setNoDelay(true);

  return new Promise((resolve, reject) => {
    let settled = false;
    let headersParsed = false;
    let hasSoi = false;
    let scanOffset = 2;
    let buf: Buffer = Buffer.alloc(0);

    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("end", onEnd);
      socket.off("close", onClose);
      socket.destroy();
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (frame: Uint8Array) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(frame);
    };

    const onData = (chunk: Buffer) => {
      if (settled || chunk.length === 0) return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      if (buf.length > MAX_MJPEG_FRAME_BYTES) {
        fail(new Error("mjpeg_buffer_overflow"));
        return;
      }

      if (!headersParsed) {
        const headerEnd = buf.indexOf(HEADER_END);
        if (headerEnd === -1) return;
        const rawHeaders = buf.subarray(0, headerEnd).toString("latin1");
        const statusLine = rawHeaders.split("\r\n")[0] ?? "";
        const statusMatch = /^HTTP\/\d+\.\d+\s+(\d{3})/.exec(statusLine);
        if (!statusMatch?.[1]) {
          fail(new Error(`mjpeg_invalid_http_status: ${statusLine}`));
          return;
        }
        const status = Number.parseInt(statusMatch[1], 10);
        if (status < 200 || status >= 300) {
          fail(new Error(`mjpeg_http_status: ${status}`));
          return;
        }
        headersParsed = true;
        buf = buf.subarray(headerEnd + HEADER_END.length);
      }

      if (!hasSoi) {
        const soi = buf.indexOf(JPEG_SOI);
        if (soi === -1) {
          buf =
            buf.length > 0 && buf[buf.length - 1] === 0xff ? Buffer.from([0xff]) : Buffer.alloc(0);
          return;
        }
        buf = buf.subarray(soi);
        hasSoi = true;
        scanOffset = 2;
      }

      const eoi = buf.indexOf(JPEG_EOI, scanOffset);
      if (eoi !== -1) {
        succeed(new Uint8Array(buf.subarray(0, eoi + 2)));
        return;
      }
      scanOffset = Math.max(2, buf.length - 1);
    };

    const onError = (err: Error) => fail(err);
    const onEnd = () => fail(new Error("mjpeg_socket_closed"));
    const onClose = () => fail(new Error("mjpeg_socket_closed"));
    const timer = setTimeout(() => fail(new Error("mjpeg_timeout")), timeoutMs);

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("end", onEnd);
    socket.on("close", onClose);
    socket.write("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
  });
}

export class WdaClient {
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  private closeError?: Error;
  private waiter?: { resolve: () => void; reject: (err: Error) => void };
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly socket: Socket) {
    socket.setNoDelay(true);
    socket.on("data", (chunk: Buffer) => {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      const w = this.waiter;
      this.waiter = undefined;
      w?.resolve();
    });
    socket.on("error", (err: Error) => {
      this.markClosed(err);
    });
    socket.on("close", () => {
      this.markClosed(new Error("wda_socket_closed"));
    });
  }

  private markClosed(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = err;
    const w = this.waiter;
    this.waiter = undefined;
    w?.reject(err);
  }

  close(): void {
    this.markClosed(new Error("wda_client_closed"));
    this.socket.destroy();
  }

  private waitForData(deadline: number): Promise<void> {
    if (this.closed) {
      return Promise.reject(this.closeError ?? new Error("wda_socket_closed"));
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return Promise.reject(new Error("wda_request_timeout"));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter) {
          this.waiter = undefined;
          reject(new Error("wda_request_timeout"));
        }
      }, remaining);
      this.waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
    });
  }

  private consume(length: number): Buffer {
    const result = this.buffer.subarray(0, length);
    this.buffer = length >= this.buffer.length ? Buffer.alloc(0) : this.buffer.subarray(length);
    return result;
  }

  private async readUntil(delimiter: Buffer, deadline: number): Promise<Buffer> {
    while (true) {
      const idx = this.buffer.indexOf(delimiter);
      if (idx !== -1) {
        const result = this.buffer.subarray(0, idx);
        const next = idx + delimiter.length;
        this.buffer = next >= this.buffer.length ? Buffer.alloc(0) : this.buffer.subarray(next);
        return result;
      }
      await this.waitForData(deadline);
    }
  }

  private async readExact(length: number, deadline: number): Promise<Buffer> {
    while (this.buffer.length < length) {
      await this.waitForData(deadline);
    }
    return this.consume(length);
  }

  private async readChunkedBody(deadline: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    while (true) {
      const line = (await this.readUntil(CRLF, deadline)).toString("ascii");
      const sizeHex = line.split(";")[0]?.trim() ?? "";
      const size = Number.parseInt(sizeHex, 16);
      if (!Number.isFinite(size) || size < 0) {
        throw new Error(`wda_invalid_chunk_size: ${line}`);
      }
      if (size === 0) {
        // Consume empty trailer ("\r\n") or trailer headers terminated by "\r\n\r\n".
        while (this.buffer.length < 2) {
          await this.waitForData(deadline);
        }
        if (this.buffer[0] === 0x0d && this.buffer[1] === 0x0a) {
          this.consume(2);
        } else {
          await this.readUntil(HEADER_END, deadline);
        }
        return Buffer.concat(chunks);
      }
      const chunkWithCrlf = await this.readExact(size + 2, deadline);
      chunks.push(chunkWithCrlf.subarray(0, size));
    }
  }

  private async readUntilClose(deadline: number): Promise<Buffer> {
    while (!this.closed) {
      try {
        await this.waitForData(deadline);
      } catch (err) {
        if (this.closed) break;
        throw err;
      }
    }
    const result = this.buffer;
    this.buffer = Buffer.alloc(0);
    return result;
  }

  private async execute<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<WdaResponse<T>> {
    if (this.closed) {
      throw this.closeError ?? new Error("wda_socket_closed");
    }

    const payload =
      body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), "utf8");
    const head = [
      `${method} ${path} HTTP/1.1`,
      "Host: localhost",
      "Content-Type: application/json",
      `Content-Length: ${payload.length}`,
      "",
      "",
    ].join("\r\n");

    const deadline = Date.now() + timeoutMs;

    try {
      this.socket.write(head);
      if (payload.length > 0) {
        this.socket.write(payload);
      }

      const rawHeaders = (await this.readUntil(HEADER_END, deadline)).toString("latin1");
      const lines = rawHeaders.split("\r\n");
      const statusLine = lines[0] ?? "";
      const statusMatch = /^HTTP\/\d+\.\d+\s+(\d{3})/.exec(statusLine);
      if (!statusMatch?.[1]) {
        throw new Error(`wda_invalid_http_status: ${statusLine}`);
      }
      const status = Number.parseInt(statusMatch[1], 10);

      const headers: Record<string, string> = {};
      for (let i = 1; i < lines.length; i++) {
        const line = lines[i] ?? "";
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        const name = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        headers[name] = headers[name] ? `${headers[name]}, ${value}` : value;
      }

      const transferEncoding = headers["transfer-encoding"]?.toLowerCase() ?? "";
      const connection = headers.connection?.toLowerCase() ?? "";
      let bodyBuf: Buffer;

      if (transferEncoding.includes("chunked")) {
        bodyBuf = await this.readChunkedBody(deadline);
      } else if (headers["content-length"] !== undefined) {
        const contentLength = Number.parseInt(headers["content-length"], 10);
        if (!Number.isFinite(contentLength) || contentLength < 0) {
          throw new Error(`wda_invalid_content_length: ${headers["content-length"]}`);
        }
        bodyBuf =
          contentLength > 0 ? await this.readExact(contentLength, deadline) : Buffer.alloc(0);
      } else if (status === 204 || status === 304) {
        bodyBuf = Buffer.alloc(0);
      } else if (connection.includes("close")) {
        bodyBuf = await this.readUntilClose(deadline);
      } else {
        bodyBuf = Buffer.alloc(0);
      }

      if (connection.includes("close")) {
        this.close();
      }

      if (bodyBuf.length === 0) {
        if (status >= 400) {
          throw new WdaHttpError("wda_error", `WDA HTTP ${status}`, status);
        }
        return { status, value: null as T };
      }

      const text = bodyBuf.toString("utf8");
      if (status >= 400) {
        let code = "wda_error";
        let message = text.split("\n")[0]?.trim() || `WDA HTTP ${status}`;
        try {
          const parsed = JSON.parse(text) as {
            value?: { error?: string; message?: string } | null;
          };
          if (parsed.value?.error) code = parsed.value.error;
          if (parsed.value?.message) message = parsed.value.message.split("\n")[0] || message;
        } catch {
          // Keep plain-text HTTP error message.
        }
        throw new WdaHttpError(code, message, status);
      }

      const parsed = JSON.parse(text) as {
        value?: unknown;
        sessionId?: unknown;
      };

      return {
        status,
        sessionId:
          typeof parsed.sessionId === "string" && parsed.sessionId ? parsed.sessionId : undefined,
        value: parsed.value as T,
      };
    } catch (err) {
      if (!(err instanceof WdaHttpError)) {
        // Destroy socket on transport/framing/timeout error to avoid stream desynchronization.
        this.close();
      }
      throw err;
    }
  }

  request<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
    timeoutMs = 60_000,
  ): Promise<WdaResponse<T>> {
    const run = this.tail.then(() => this.execute<T>(method, path, body, timeoutMs));
    this.tail = run.then(
      () => {},
      () => {},
    );
    return run;
  }
}
