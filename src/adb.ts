import { connect, type Socket } from "node:net";

const DEADLINE_MS = 15_000;
const FILE_DEADLINE_MS = 60_000;
// adbd refuses a sync DATA packet larger than 64 KiB.
const CHUNK = 64 * 1024;

export type Device = { serial: string; state: string; model: string };
export type ShellResult = { output: string; exit: number };

export type AdbStream = {
  read(size?: number): Promise<Buffer>;
  write(bytes: Uint8Array | Buffer): void;
  close(): void;
};

type Read = (size?: number) => Promise<Buffer>;

function adbHost(): string {
  return process.env.AGENT_PHONE_ADB_HOST?.trim() || "127.0.0.1";
}

function adbPort(): number {
  const raw = process.env.AGENT_PHONE_ADB_PORT?.trim();
  if (!raw) return 5037;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AdbError(`Invalid AGENT_PHONE_ADB_PORT: ${raw}`);
  }
  return port;
}

export class AdbError extends Error {
  // sent: the phone's service accepted the connection, so input may have executed; never resend.
  // gone: adb does not see the serial.
  // said: device-reported sync failure message.
  // late: deadline elapsed before completion.
  readonly sent: boolean;
  readonly gone: boolean;
  readonly said: string | undefined;
  readonly late: boolean;

  constructor(
    message: string,
    {
      sent = false,
      gone = false,
      said,
      late = false,
    }: { sent?: boolean; gone?: boolean; said?: string; late?: boolean } = {},
  ) {
    super(message);
    this.sent = sent;
    this.gone = gone;
    this.said = said;
    this.late = late;
  }
}

export function validateRemotePath(path: string): void {
  if (
    !path.startsWith("/") ||
    path.length > 1024 ||
    /[\u0000-\u001f\u007f]/.test(path)
  ) {
    throw new Error("invalid_remote_path");
  }
}

async function handshake(socket: Socket, read: Read, requests: string[]): Promise<void> {
  for (const request of requests) {
    const bytes = Buffer.from(request);
    socket.write(Buffer.concat([Buffer.from(bytes.length.toString(16).padStart(4, "0")), bytes]));
    if ((await read(4)).toString() !== "OKAY") {
      const said = (await read()).subarray(4).toString();
      throw new AdbError(`adb refused ${request}: ${said}`, {
        gone: /^device .*not found/.test(said),
      });
    }
  }
}

// Talks directly to the adb server over TCP instead of spawning the `adb` binary, avoiding
// subprocess overhead, accidental secondary daemon starts, and local port-forward leaks.
async function open<T>(
  requests: string[],
  deadlineMs: number,
  use: (read: Read, write: (bytes: Buffer) => void) => Promise<T>,
): Promise<T> {
  const socket = connect(adbPort(), adbHost());
  let sent = false;
  const timer = setTimeout(
    () => socket.destroy(new AdbError("adb did not answer in time", { sent, late: true })),
    deadlineMs,
  );
  try {
    const read = reader(socket);
    await handshake(socket, read, requests);
    sent = true;
    return await use(read, (bytes) => socket.write(bytes));
  } catch (error) {
    throw error instanceof AdbError ? error : new AdbError(String(error), { sent });
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

export async function openStream(
  serial: string,
  service: string,
  handshakeDeadlineMs = 5_000,
): Promise<AdbStream> {
  const socket = connect(adbPort(), adbHost());
  const timer = setTimeout(
    () => socket.destroy(new AdbError("adb did not answer in time", { late: true })),
    handshakeDeadlineMs,
  );
  const read = reader(socket);
  try {
    await handshake(socket, read, [`host:transport:${serial}`, service]);
    clearTimeout(timer);
    return {
      read,
      write: (bytes) => {
        if (!socket.destroyed) socket.write(bytes);
      },
      close: () => {
        socket.destroy();
      },
    };
  } catch (error) {
    clearTimeout(timer);
    socket.destroy();
    throw error instanceof AdbError ? error : new AdbError(String(error));
  }
}

export async function shell(
  serial: string,
  command: string,
  deadlineMs = DEADLINE_MS,
): Promise<ShellResult> {
  const packets = await open(
    [`host:transport:${serial}`, `shell,v2,raw:${command}`],
    deadlineMs,
    (read) => read(),
  );
  // Each shell v2 packet is [id:1][length:4 LE][data]: 1=stdout, 2=stderr, 3=exit code.
  const output: Buffer[] = [];
  let exit: number | undefined;
  for (let at = 0; at + 5 <= packets.length; ) {
    const size = packets.readUInt32LE(at + 1);
    const data = packets.subarray(at + 5, at + 5 + size);
    if (packets[at] === 3) exit = data[0];
    else output.push(data);
    at += 5 + size;
  }
  if (exit === undefined) {
    throw new AdbError(`the phone sent no exit code for ${command}`, { sent: true });
  }
  return { output: Buffer.concat(output).toString(), exit };
}

// Writes one request directly to a device TCP port through adb without creating a host forward.
// Never half-closes the socket after writing because adbd tears down the stream before replying.
export function send(
  serial: string,
  port: number,
  bytes: Buffer,
  deadlineMs = DEADLINE_MS,
): Promise<Buffer> {
  return open([`host:transport:${serial}`, `tcp:${port}`], deadlineMs, (read, write) => {
    write(bytes);
    return read();
  });
}

// Sets mtime to now so Android gallery/media indexers sort newly pushed media first.
export function push(
  serial: string,
  bytes: Uint8Array,
  remotePath: string,
  deadlineMs = FILE_DEADLINE_MS,
): Promise<void> {
  validateRemotePath(remotePath);
  const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return open([`host:transport:${serial}`, "sync:"], deadlineMs, async (read, write) => {
    write(syncPacket("SEND", Buffer.from(`${remotePath},${0o100644}`)));
    for (let at = 0; at < payload.length; at += CHUNK) {
      write(syncPacket("DATA", payload.subarray(at, at + CHUNK)));
    }
    write(syncPacket("DONE", Math.floor(Date.now() / 1000)));
    const answer = await read(8);
    if (answer.toString("latin1", 0, 4) !== "OKAY") {
      const said = (await read(answer.readUInt32LE(4))).toString();
      throw new AdbError(`the phone refused ${remotePath}: ${said}`, { sent: true, said });
    }
    write(syncPacket("QUIT", 0));
  });
}

export function pull(
  serial: string,
  remotePath: string,
  deadlineMs = FILE_DEADLINE_MS,
): Promise<Buffer> {
  validateRemotePath(remotePath);
  return open([`host:transport:${serial}`, "sync:"], deadlineMs, async (read, write) => {
    write(syncPacket("RECV", Buffer.from(remotePath)));
    const parts: Buffer[] = [];
    for (;;) {
      const head = await read(8);
      const id = head.toString("latin1", 0, 4);
      if (id === "DONE") break;
      const data = await read(head.readUInt32LE(4));
      if (id !== "DATA") {
        const said = data.toString();
        throw new AdbError(`the phone refused ${remotePath}: ${said}`, { sent: true, said });
      }
      parts.push(data);
    }
    write(syncPacket("QUIT", 0));
    return Buffer.concat(parts);
  });
}

export async function devices(deadlineMs = 3_000): Promise<Device[]> {
  const text = (await open(["host:devices-l"], deadlineMs, (read) => read())).toString().slice(4);
  return text
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields.length > 1)
    .map(([serial = "", ...rest]) => ({
      serial,
      state: rest[0] === "no" && rest[1] === "permissions" ? "no permissions" : (rest[0] ?? ""),
      model: rest.find((field) => field.startsWith("model:"))?.slice(6) ?? "",
    }));
}

function syncPacket(id: string, data: Buffer | number): Buffer {
  const head = Buffer.alloc(8);
  head.write(id, "latin1");
  head.writeUInt32LE(typeof data === "number" ? data : data.length, 4);
  return typeof data === "number" ? head : Buffer.concat([head, data]);
}

function reader(socket: Socket): Read {
  const chunks: Buffer[] = [];
  let length = 0;
  let closed = false;
  let failure: Error | undefined;
  let wake = () => {};
  socket.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    length += chunk.length;
    wake();
  });
  socket.on("close", () => {
    closed = true;
    wake();
  });
  socket.on("error", (error) => {
    failure = error;
    wake();
  });
  return async (size) => {
    while (!failure && !closed && (size === undefined || length < size)) {
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
    if (failure) throw failure;
    if (size !== undefined && length < size) throw new Error("adb closed the connection");
    const out: Buffer[] = [];
    for (let rest = size ?? length; rest > 0; ) {
      const chunk = chunks[0] as Buffer;
      const part = chunk.subarray(0, rest);
      out.push(part);
      rest -= part.length;
      if (part.length === chunk.length) chunks.shift();
      else chunks[0] = chunk.subarray(part.length);
    }
    length -= size ?? length;
    return Buffer.concat(out);
  };
}
