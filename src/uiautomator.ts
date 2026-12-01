import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import * as adb from "./adb";
import type { AdbStream } from "./types";

const version = "0.4.1";
const digest = "87c8ac9505970d42aa5922baa90114808fda6f47f9e5fbd4caa0f621c2c8d30d";
const deviceJar = "/data/local/tmp/u2.jar";
const helperPort = 9008;
const release = `https://github.com/openatx/android-uiautomator-server-jar/releases/download/${version}/u2.jar`;

async function cachedJar(): Promise<Uint8Array> {
  const folder = join(homedir(), ".cache/agent-phone");
  const path = join(folder, `uiautomator-${version}.jar`);
  const hash = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const file = Bun.file(path);
  if (await file.exists()) {
    const existing = await file.bytes();
    if (hash(existing) === digest) return existing;
  }
  const reply = await fetch(release, { signal: AbortSignal.timeout(45_000) });
  if (!reply.ok) throw new Error(`Cannot download UIAutomator: HTTP ${reply.status}.`);
  const bytes = await reply.bytes();
  if (hash(bytes) !== digest) throw new Error("UIAutomator download checksum mismatch.");
  await mkdir(folder, { recursive: true });
  const part = path + "." + crypto.randomUUID();
  try {
    await writeFile(part, bytes, { flag: "wx" });
    await rename(part, path);
  } finally {
    await rm(part, { force: true });
  }
  return bytes;
}

function parseHttpReply(raw: Buffer): { status: number; body: string } {
  const text = raw.toString("utf8");
  const split = text.indexOf("\r\n\r\n");
  if (split < 0) throw new Error("Android helper returned malformed HTTP.");
  const head = text.slice(0, split);
  const status = Number(/^HTTP\/\S+\s+(\d{3})/.exec(head)?.[1] ?? 0);
  if (!status) throw new Error("Android helper returned no HTTP status.");
  return { status, body: text.slice(split + 4) };
}

export class UiAutomator {
  private started = false;
  private stream?: AdbStream;

  constructor(private readonly serial: string) {}

  private async alive(): Promise<boolean> {
    try {
      const raw = await adb.send(
        this.serial,
        helperPort,
        Buffer.from("GET /ping HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"),
        500,
      );
      const { status, body } = parseHttpReply(raw);
      return status === 200 && body === "pong";
    } catch {
      return false;
    }
  }

  private async start(): Promise<void> {
    const ready = await this.alive();
    const installedDigest = async () => {
      const { output, exit } = await adb.shell(
        this.serial,
        `if test -f ${deviceJar}; then toybox sha256sum ${deviceJar}; fi`,
        10_000,
      );
      if (exit !== 0) throw new Error("Cannot verify UIAutomator jar on device.");
      return output.trim().split(/\s+/)[0];
    };
    if ((await installedDigest()) !== digest) {
      if (ready) throw new Error("Another UIAutomator version is running on this device.");
      const bytes = await cachedJar();
      await adb.push(this.serial, bytes, deviceJar, 60_000);
      if ((await installedDigest()) !== digest)
        throw new Error("UIAutomator device checksum mismatch.");
    }
    if (ready) {
      this.started = true;
      return;
    }
    // Keep the shell stream open so closing it terminates only the helper process we started.
    let closed = false;
    const stream = await adb.openStream(
      this.serial,
      `shell,v2,raw:CLASSPATH=${deviceJar} exec app_process / com.wetest.uia2.Main -p ${helperPort}`,
      10_000,
    );
    this.stream = stream;
    void stream
      .read()
      .catch(() => {})
      .finally(() => {
        closed = true;
      });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !closed) {
      if (await this.alive()) {
        this.started = true;
        return;
      }
      await Bun.sleep(100);
    }
    stream.close();
    this.stream = undefined;
    throw new Error("Android UIAutomator did not start.");
  }

  async call<T>(method: string, params: unknown[] = []): Promise<T> {
    if (!this.started) await this.start();
    // Escape non-ASCII UTF-16 units as the upstream client does. Never resend an input.
    const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }).replace(
      /[\u0080-\uffff]/g,
      (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
    const bodyBytes = Buffer.from(payload, "utf8");
    const request = Buffer.concat([
      Buffer.from(
        `POST /jsonrpc/0 HTTP/1.0\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${bodyBytes.length}\r\nConnection: close\r\n\r\n`,
      ),
      bodyBytes,
    ]);
    const raw = await adb.send(this.serial, helperPort, request, 12_000);
    const { status, body } = parseHttpReply(raw);
    if (status < 200 || status >= 300)
      throw new Error(`Android refused ${method}: HTTP ${status}.`);
    const message = JSON.parse(body) as { error?: unknown; result?: T };
    if (message.error || !("result" in message)) throw new Error(`Android refused ${method}.`);
    return message.result as T;
  }

  async close(): Promise<void> {
    if (!this.started && !this.stream) return;
    const stream = this.stream;
    this.started = false;
    this.stream = undefined;
    if (!stream) return;
    stream.close();
    const deadline = Date.now() + 5_000;
    while (await this.alive()) {
      if (Date.now() >= deadline) throw new Error("Android UIAutomator did not stop.");
      await Bun.sleep(100);
    }
  }
}
