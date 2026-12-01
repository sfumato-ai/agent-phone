import { createServer, type Socket } from "node:net";

type Reply = string | { stdout?: string; stderr?: string; exit: number };
type Answer = Reply | ((command: string) => Reply);

export type FakeFile = { data: Buffer; mode: number; mtime: number };
export type FakeSocket = "hang" | ((service: string, socket: Socket) => void | Promise<void>);

export type FakeAdb = {
  port: number;
  rows: string[];
  shells: Record<string, Answer>;
  streams: Record<string, (request: Buffer) => string | Buffer | Promise<string | Buffer>>;
  sockets: Record<string, FakeSocket>;
  files: Record<string, Record<string, FakeFile>>;
  log: string[];
  close: () => Promise<void>;
};

type State = Omit<FakeAdb, "port" | "close">;

export async function startFakeAdb(): Promise<FakeAdb> {
  const fake: State = { rows: [], shells: {}, streams: {}, sockets: {}, files: {}, log: [] };
  const open = new Set<Socket>();
  const server = createServer((socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    serve(socket, fake).catch(() => socket.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return Object.assign(fake, {
    port: typeof address === "object" && address ? address.port : 0,
    close: () => {
      for (const socket of open) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  });
}

async function serve(socket: Socket, fake: State): Promise<void> {
  const read = reader(socket);
  let serial = "";
  for (;;) {
    const request = (await read(Number.parseInt((await read(4)).toString(), 16))).toString();
    const command = /^shell,v2,raw:([\s\S]*)$/.exec(request);
    if (request === "host:devices-l") {
      socket.end(Buffer.concat([Buffer.from("OKAY"), framed(fake.rows.join("\n"))]));
      return;
    }
    if (request.startsWith("host:transport:")) {
      serial = request.slice("host:transport:".length);
      if (!(serial in fake.shells)) return fail(socket, `device '${serial}' not found`);
      socket.write("OKAY");
    } else if (command) {
      const [, text = ""] = command;
      fake.log.push(`${serial} ${text}`);
      const answer = fake.shells[serial];
      socket.write("OKAY");
      if (answer === "hang") return;
      const reply = typeof answer === "function" ? answer(text) : (answer ?? "");
      if (reply === "hang") return;
      const {
        stdout = "",
        stderr = "",
        exit,
      } = typeof reply === "string" ? { stdout: reply, exit: 0 } : reply;
      socket.end(
        Buffer.concat([
          shellPacket(1, Buffer.from(stdout)),
          shellPacket(2, Buffer.from(stderr)),
          shellPacket(3, Buffer.from([exit])),
        ]),
      );
      return;
    } else if (request.startsWith("tcp:")) {
      fake.log.push(`${serial} ${request}`);
      const answer = fake.streams[serial];
      if (!answer) return fail(socket, "closed");
      socket.write("OKAY");
      socket.end(await answer(await readHttp(read)));
      return;
    } else if (request.startsWith("localabstract:")) {
      fake.log.push(`${serial} ${request}`);
      const handler = fake.sockets[serial];
      if (!handler) return fail(socket, "closed");
      if (handler === "hang") return;
      socket.write("OKAY");
      await handler(request, socket);
      return;
    } else if (request === "sync:") {
      socket.write("OKAY");
      return sync(socket, read, serial, fake);
    }
  }
}

async function sync(socket: Socket, read: Read, serial: string, fake: State): Promise<void> {
  fake.files[serial] ??= {};
  const files = fake.files[serial];
  for (;;) {
    const head = await read(8);
    const id = head.toString("latin1", 0, 4);
    if (id === "QUIT") return void socket.end();
    const arg = (await read(head.readUInt32LE(4))).toString();
    fake.log.push(`${serial} ${id} ${arg}`);
    if (id === "SEND") {
      const comma = arg.lastIndexOf(",");
      const parts: Buffer[] = [];
      for (;;) {
        const data = await read(8);
        const size = data.readUInt32LE(4);
        if (data.toString("latin1", 0, 4) === "DONE") {
          files[arg.slice(0, comma)] = {
            data: Buffer.concat(parts),
            mode: Number(arg.slice(comma + 1)),
            mtime: size,
          };
          break;
        }
        parts.push(await read(size));
      }
      socket.write(Buffer.concat([Buffer.from("OKAY"), Buffer.alloc(4)]));
    } else if (id === "RECV") {
      const file = files[arg];
      if (!file) {
        return void socket.end(
          syncPacket("FAIL", Buffer.from("open failed: No such file or directory")),
        );
      }
      for (let at = 0; at < file.data.length; at += 64 * 1024) {
        socket.write(syncPacket("DATA", file.data.subarray(at, at + 64 * 1024)));
      }
      socket.write(syncPacket("DONE", Buffer.alloc(0)));
    } else {
      return void socket.end(syncPacket("FAIL", Buffer.from(`unknown command ${id}`)));
    }
  }
}

async function readHttp(read: Read): Promise<Buffer> {
  let request = Buffer.alloc(0);
  for (;;) {
    request = Buffer.concat([request, await read()]);
    const end = request.indexOf("\r\n\r\n");
    if (end < 0) continue;
    const length = /content-length: *(\d+)/i.exec(request.subarray(0, end).toString())?.[1];
    if (request.length >= end + 4 + Number(length ?? 0)) return request;
  }
}

function fail(socket: Socket, message: string): void {
  socket.end(Buffer.concat([Buffer.from("FAIL"), framed(message)]));
}

const framed = (text: string) => {
  const bytes = Buffer.from(text);
  return Buffer.concat([Buffer.from(bytes.length.toString(16).padStart(4, "0")), bytes]);
};

const shellPacket = (id: number, data: Buffer) => {
  const head = Buffer.alloc(5);
  head[0] = id;
  head.writeUInt32LE(data.length, 1);
  return Buffer.concat([head, data]);
};

const syncPacket = (id: string, data: Buffer) => {
  const head = Buffer.alloc(8);
  head.write(id, "latin1");
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data]);
};

type Read = (size?: number) => Promise<Buffer>;

function reader(socket: Socket): Read {
  let buffer = Buffer.alloc(0);
  let gone = false;
  let wake = () => {};
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    wake();
  });
  socket.on("close", () => {
    gone = true;
    wake();
  });
  socket.on("error", () => {});
  return async (size) => {
    while (buffer.length < (size ?? 1)) {
      if (gone) throw new Error("the client left");
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
    const out = buffer.subarray(0, size ?? buffer.length);
    buffer = buffer.subarray(out.length);
    return out;
  };
}
