import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as usbmux from "../src/usbmux";
import { WdaClient, WdaHttpError } from "../src/usbmux";

function framePlist(xml: string, tag = 1): Buffer {
  const body = Buffer.from(xml, "utf8");
  const header = Buffer.alloc(16);
  header.writeUInt32LE(16 + body.length, 0);
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(8, 8);
  header.writeUInt32LE(tag, 12);
  return Buffer.concat([header, body]);
}

function startFakeUsbmuxd(
  socketPath: string,
  options: {
    devices: Array<{ deviceId: number; serialNumber: string; connectionType?: string }>;
    wdaPort?: number;
    connectError?: number;
    onConnect?: (req: Record<string, unknown>) => void;
  },
): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer((client) => {
      let buf: Buffer = Buffer.alloc(0);
      let tunneled = false;

      const onData = (chunk: Buffer) => {
        if (tunneled) return;
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        if (buf.length < 16) return;
        const total = buf.readUInt32LE(0);
        if (buf.length < total) return;
        const tag = buf.readUInt32LE(12);
        const xml = buf.subarray(16, total).toString("utf8");
        const trailing = buf.subarray(total);
        buf = Buffer.alloc(0);

        const req = usbmux.parseXmlPlist(xml) as Record<string, unknown>;
        if (req.MessageType === "ListDevices") {
          const items = options.devices
            .map((d) =>
              [
                "<dict>",
                "<key>DeviceID</key>",
                `<integer>${d.deviceId}</integer>`,
                "<key>MessageType</key>",
                "<string>Attached</string>",
                "<key>Properties</key>",
                "<dict>",
                ...(d.connectionType
                  ? ["<key>ConnectionType</key>", `<string>${d.connectionType}</string>`]
                  : []),
                "<key>DeviceID</key>",
                `<integer>${d.deviceId}</integer>`,
                "<key>SerialNumber</key>",
                `<string>${d.serialNumber}</string>`,
                "</dict>",
                "</dict>",
              ].join(""),
            )
            .join("");
          const replyXml = [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
            `<plist version="1.0"><dict><key>DeviceList</key><array>${items}</array></dict></plist>`,
          ].join("\n");
          client.write(framePlist(replyXml, tag));
          return;
        }

        if (req.MessageType === "Connect") {
          options.onConnect?.(req);
          if (options.connectError !== undefined) {
            client.write(
              framePlist(
                usbmux.encodeXmlPlist({ MessageType: "Result", Number: options.connectError }),
                tag,
              ),
            );
            return;
          }
          if (!options.wdaPort) {
            client.write(
              framePlist(usbmux.encodeXmlPlist({ MessageType: "Result", Number: 3 }), tag),
            );
            return;
          }
          const upstream = createConnection({ host: "127.0.0.1", port: options.wdaPort }, () => {
            tunneled = true;
            client.off("data", onData);
            client.write(
              framePlist(usbmux.encodeXmlPlist({ MessageType: "Result", Number: 0 }), tag),
            );
            if (trailing.length > 0) upstream.write(trailing);
            client.pipe(upstream);
            upstream.pipe(client);
          });
          upstream.on("error", () => {
            client.write(
              framePlist(usbmux.encodeXmlPlist({ MessageType: "Result", Number: 3 }), tag),
            );
            client.end();
          });
          client.on("close", () => upstream.destroy());
        }
      };

      client.on("data", onData);
    });

    server.on("error", reject);
    server.listen(socketPath, () => resolve(server));
  });
}

describe("usbmux plist + tunnel + WdaClient", () => {
  const dirs: string[] = [];
  const servers: Array<Server | HttpServer> = [];
  const sockets: Socket[] = [];

  afterEach(async () => {
    for (const s of sockets.splice(0)) s.destroy();
    for (const srv of servers.splice(0)) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("encodes and parses Apple XML plists with nested containers, booleans, and XML escaping", () => {
    const encoded = usbmux.encodeXmlPlist({
      MessageType: "Connect",
      ClientVersionString: "agent&phone<1>",
      DeviceID: 42,
    });
    expect(usbmux.parseXmlPlist(encoded)).toEqual({
      MessageType: "Connect",
      ClientVersionString: "agent&phone<1>",
      DeviceID: 42,
    });

    const complex = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>FlagTrue</key><true/>
  <key>FlagFalse</key><false/>
  <key>Items</key>
  <array>
    <string>alpha</string>
    <integer>-7</integer>
    <dict><key>Nested</key><string>ok</string></dict>
  </array>
</dict>
</plist>`;
    expect(usbmux.parseXmlPlist(complex)).toEqual({
      FlagTrue: true,
      FlagFalse: false,
      Items: ["alpha", -7, { Nested: "ok" }],
    });
  });

  test("listDevices and connectPort tunnel keep-alive HTTP/1.1 requests over Unix socket", async () => {
    const dir = await mkdtemp(join(tmpdir(), "usbmux-test-"));
    dirs.push(dir);
    const sockPath = join(dir, "usbmuxd");

    let wdaConnections = 0;
    const wda = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
        if (req.url === "/status") {
          const payload = JSON.stringify({
            value: { state: "success", ready: true },
            sessionId: "warm-session-1",
          });
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
          });
          res.end(payload);
          return;
        }
        if (req.url === "/session/warm-session-1/echo") {
          const payload = JSON.stringify({ value: { received: body } });
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
          });
          res.end(payload);
          return;
        }
        const err = JSON.stringify({
          value: { error: "no such element", message: "missing control\nstack" },
        });
        res.writeHead(404, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(err),
        });
        res.end(err);
      });
    });
    wda.on("connection", () => {
      wdaConnections++;
    });
    await new Promise<void>((resolve) => wda.listen(0, "127.0.0.1", resolve));
    servers.push(wda);
    const addr = wda.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected address");

    let connectReq: Record<string, unknown> | undefined;
    const mux = await startFakeUsbmuxd(sockPath, {
      devices: [
        { deviceId: 99, serialNumber: "00008110001234567890001E", connectionType: "Network" },
        { deviceId: 7, serialNumber: "00008110001234567890001E", connectionType: "USB" },
      ],
      wdaPort: addr.port,
      onConnect: (req) => {
        connectReq = req;
      },
    });
    servers.push(mux);

    const devices = await usbmux.listDevices(sockPath);
    expect(devices).toEqual([
      { deviceId: 7, udid: "00008110001234567890001E", connectionType: "USB" },
    ]);

    // Match hyphenated devicectl UDID against raw usbmuxd SerialNumber.
    const sock = await usbmux.connectPort("00008110-001234567890001E", 8100, sockPath);
    sockets.push(sock);
    expect(connectReq).toMatchObject({
      MessageType: "Connect",
      DeviceID: 7,
      PortNumber: ((8100 & 0xff) << 8) | ((8100 >> 8) & 0xff),
    });

    const client = new WdaClient(sock);
    const st = await client.request<{ state: string; ready: boolean }>("GET", "/status");
    expect(st).toEqual({
      status: 200,
      sessionId: "warm-session-1",
      value: { state: "success", ready: true },
    });

    const echoed = await client.request<{ received: { text: string } }>(
      "POST",
      "/session/warm-session-1/echo",
      { text: "Café 🌅" },
    );
    expect(echoed.value).toEqual({ received: { text: "Café 🌅" } });

    await expect(client.request("GET", "/missing")).rejects.toThrow(WdaHttpError);
    try {
      await client.request("GET", "/missing");
    } catch (err) {
      expect(err).toBeInstanceOf(WdaHttpError);
      expect((err as WdaHttpError).code).toBe("no such element");
      expect((err as WdaHttpError).message).toBe("missing control");
      expect((err as WdaHttpError).status).toBe(404);
    }

    // Keep-alive socket survived both 200s and 404s on a single connection.
    const st2 = await client.request<{ ready: boolean }>("GET", "/status");
    expect(st2.value.ready).toBe(true);
    expect(wdaConnections).toBe(1);
    client.close();
  });

  test("connectPort reports missing devices and usbmux Connect failures", async () => {
    const dir = await mkdtemp(join(tmpdir(), "usbmux-err-"));
    dirs.push(dir);
    const sockPath = join(dir, "usbmuxd");

    const mux = await startFakeUsbmuxd(sockPath, {
      devices: [{ deviceId: 3, serialNumber: "KNOWN-UDID", connectionType: "USB" }],
      connectError: 3,
    });
    servers.push(mux);

    await expect(usbmux.connectPort("OTHER-UDID", 8100, sockPath)).rejects.toThrow(
      "usbmux_device_not_found",
    );
    await expect(usbmux.connectPort("KNOWN-UDID", 8100, sockPath)).rejects.toThrow(
      "usbmux_connect_failed: 3",
    );
  });

  test("WdaClient parses chunked Transfer-Encoding across fragmented packets without waiting for EOF", async () => {
    const server = createServer((conn) => {
      let reqCount = 0;
      conn.on("data", () => {
        reqCount++;
        if (reqCount === 1) {
          const part1 = Buffer.from('{"value":{"msg":"Caf');
          const part2 = Buffer.from('é 🌅"},"sessionId":"chunked-sid"}');
          const head =
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n";
          const c1 = `${part1.length.toString(16)};ext=1\r\n`;
          const c2 = `\r\n${part2.length.toString(16)}\r\n`;
          const end = "\r\n0\r\n\r\n";
          // Fragment writes across chunk boundaries.
          conn.write(head + c1);
          setTimeout(() => {
            conn.write(Buffer.concat([part1, Buffer.from(c2)]));
            setTimeout(() => {
              conn.write(Buffer.concat([part2, Buffer.from(end)]));
            }, 5);
          }, 5);
        } else {
          const body = JSON.stringify({ value: { ok: true } });
          conn.write(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
          );
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected address");

    const sock = await usbmux.connectTcp("127.0.0.1", addr.port, 1000);
    sockets.push(sock);
    const client = new WdaClient(sock);

    const first = await client.request<{ msg: string }>("GET", "/chunked");
    expect(first).toEqual({
      status: 200,
      sessionId: "chunked-sid",
      value: { msg: "Café 🌅" },
    });

    // Reuse the same keep-alive socket immediately after the chunked response.
    const second = await client.request<{ ok: boolean }>("GET", "/next");
    expect(second.value).toEqual({ ok: true });
    client.close();
  });

  test("grabMjpegFrame extracts first JPEG frame across split chunks and destroys socket", async () => {
    const frame1 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x11, 0x22, 0x33, 0xff, 0xd9]);
    const frame2 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x44, 0x55, 0xff, 0xd9]);
    let requestText = "";

    const server = createServer((conn) => {
      conn.once("data", (chunk) => {
        requestText = chunk.toString("latin1");
        const full = Buffer.concat([
          Buffer.from(
            "HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=BoundaryString\r\n\r\n",
          ),
          Buffer.from(
            `--BoundaryString\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame1.length}\r\n\r\n`,
          ),
          frame1,
          Buffer.from("\r\n--BoundaryString\r\nContent-Type: image/jpeg\r\n\r\n"),
          frame2,
          Buffer.from("\r\n"),
        ]);
        // Split across header end, SOI, payload, and EOI boundaries.
        const slices = [
          full.subarray(0, 86),
          full.subarray(86, 154),
          full.subarray(154, 155),
          full.subarray(155, 160),
          full.subarray(160, 161),
          full.subarray(161),
        ];
        slices.forEach((slice, idx) => {
          setTimeout(() => {
            if (!conn.destroyed) conn.write(slice);
          }, idx * 5);
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected address");

    const sock = await usbmux.connectTcp("127.0.0.1", addr.port, 1000);
    sockets.push(sock);

    const frame = await usbmux.grabMjpegFrame(sock, 1000);
    expect(Buffer.from(frame)).toEqual(frame1);
    expect(requestText).toBe("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
    expect(sock.destroyed).toBe(true);
  });

  test("grabMjpegFrame rejects non-2xx HTTP status, premature close, and timeout", async () => {
    const startRawServer = async (onData: (conn: Socket) => void) => {
      const server = createServer((conn) => {
        conn.once("data", () => onData(conn));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      servers.push(server);
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("unexpected address");
      const sock = await usbmux.connectTcp("127.0.0.1", addr.port, 1000);
      sockets.push(sock);
      return sock;
    };

    const sock503 = await startRawServer((conn) => {
      conn.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n");
    });
    await expect(usbmux.grabMjpegFrame(sock503, 500)).rejects.toThrow("mjpeg_http_status: 503");
    expect(sock503.destroyed).toBe(true);

    const sockClosed = await startRawServer((conn) => {
      conn.end(
        Buffer.concat([
          Buffer.from("HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace\r\n\r\n"),
          Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        ]),
      );
    });
    await expect(usbmux.grabMjpegFrame(sockClosed, 500)).rejects.toThrow("mjpeg_socket_closed");
    expect(sockClosed.destroyed).toBe(true);

    const sockTimeout = await startRawServer((conn) => {
      conn.write("HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace\r\n\r\n");
    });
    await expect(usbmux.grabMjpegFrame(sockTimeout, 80)).rejects.toThrow("mjpeg_timeout");
    expect(sockTimeout.destroyed).toBe(true);
  });
});
