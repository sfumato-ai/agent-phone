import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { listAllDevices, parseDeviceTarget } from "./devices";
import * as iosMirror from "./ios-mirror";
import * as mirror from "./mirror";
import { Store } from "./store";
import type { MirrorEvent, MirrorInput, WatchHandle, WatchOptions } from "./types";

function mirrorFor(serial: string) {
  return parseDeviceTarget(serial).platform === "ios" ? iosMirror : mirror;
}

const WEB_DIR = join(import.meta.dir, "..", "web");
const LEASE_CACHE_MS = 500;
const POLL_INTERVAL_MS = 2_000;
const MAX_PASTE_CHARS = 5_000;
const MAX_WS_BUFFERED_BYTES = 256 * 1024;
const textEncoder = new TextEncoder();

function logError(event: string, error: unknown, extra: Record<string, unknown> = {}): void {
  console.error(JSON.stringify({ event, ...extra, error: String(error) }));
}

const WEB_ASSETS: Record<string, { file: string; contentType: string }> = {
  "/": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", contentType: "text/javascript; charset=utf-8" },
  "/decoder.js": { file: "decoder.js", contentType: "text/javascript; charset=utf-8" },
  "/input.js": { file: "input.js", contentType: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", contentType: "text/css; charset=utf-8" },
  "/tokens.css": { file: "tokens.css", contentType: "text/css; charset=utf-8" },
  "/favicon.svg": { file: "favicon.svg", contentType: "image/svg+xml; charset=utf-8" },
  "/sfumato-mark.svg": { file: "sfumato-mark.svg", contentType: "image/svg+xml; charset=utf-8" },
};

type ActiveTouch = { x: number; y: number; width: number; height: number };

type WatchSession = {
  watches: Map<string, () => void>;
  activeTouches: Map<string, ActiveTouch>;
  // Cache lease ownership for 500 ms so 60 Hz pointer moves do not hit Redis on every frame.
  leaseValidUntil: Map<string, number>;
  // Serialize async control messages per socket so down -> move -> up never reorder.
  controlChain: Promise<void>;
  closed: boolean;
};

function frameVideoPacket(serial: string, header: Uint8Array, payload: Uint8Array): Uint8Array {
  const serialBytes = textEncoder.encode(serial);
  const out = new Uint8Array(1 + serialBytes.length + header.length + payload.length);
  out[0] = serialBytes.length;
  out.set(serialBytes, 1);
  out.set(header, 1 + serialBytes.length);
  out.set(payload, 1 + serialBytes.length + header.length);
  return out;
}

function sendJson(ws: ServerWebSocket<WatchSession>, payload: unknown): void {
  if (ws.data.closed) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {}
}

function isFiniteNumber(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function parseControlInput(msg: Record<string, unknown>): MirrorInput | null {
  switch (msg.type) {
    case "touch": {
      const action = msg.action;
      if (action !== "down" && action !== "move" && action !== "up" && action !== "cancel") {
        return null;
      }
      if (
        !isFiniteNumber(msg.x, 0, 100_000) ||
        !isFiniteNumber(msg.y, 0, 100_000) ||
        !isFiniteNumber(msg.width, 1, 100_000) ||
        !isFiniteNumber(msg.height, 1, 100_000)
      ) {
        return null;
      }
      return {
        kind: "touch",
        action,
        x: msg.x,
        y: msg.y,
        width: msg.width,
        height: msg.height,
      };
    }
    case "scroll": {
      if (
        !isFiniteNumber(msg.x, 0, 100_000) ||
        !isFiniteNumber(msg.y, 0, 100_000) ||
        !isFiniteNumber(msg.width, 1, 100_000) ||
        !isFiniteNumber(msg.height, 1, 100_000) ||
        !isFiniteNumber(msg.hScroll, -16, 16) ||
        !isFiniteNumber(msg.vScroll, -16, 16)
      ) {
        return null;
      }
      return {
        kind: "scroll",
        x: msg.x,
        y: msg.y,
        width: msg.width,
        height: msg.height,
        hScroll: msg.hScroll,
        vScroll: msg.vScroll,
      };
    }
    case "key": {
      if (
        (msg.action !== "down" && msg.action !== "up") ||
        !isFiniteNumber(msg.keycode, 0, 400) ||
        !Number.isInteger(msg.keycode)
      ) {
        return null;
      }
      const meta = msg.meta === undefined ? 0 : msg.meta;
      const repeat = msg.repeat === undefined ? 0 : msg.repeat;
      if (!isFiniteNumber(meta, 0, 0x7fffffff) || !isFiniteNumber(repeat, 0, 1000)) return null;
      return { kind: "key", action: msg.action, keycode: msg.keycode, meta, repeat };
    }
    case "paste": {
      if (typeof msg.text !== "string" || !msg.text.length || msg.text.length > MAX_PASTE_CHARS) {
        return null;
      }
      return { kind: "paste", text: msg.text };
    }
    default:
      return null;
  }
}

export function startWatchServer(options: WatchOptions = {}): WatchHandle {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8039;
  const discover = options.listDevices ?? listAllDevices;
  const store = new Store();
  const sockets = new Set<ServerWebSocket<WatchSession>>();

  function cancelTouchesForSerial(serial: string): void {
    for (const ws of sockets) {
      ws.data.leaseValidUntil.delete(serial);
      const held = ws.data.activeTouches.get(serial);
      if (held) {
        ws.data.activeTouches.delete(serial);
        mirrorFor(serial).sendInput(serial, { kind: "touch", action: "cancel", ...held });
      }
    }
  }

  async function currentPhones(probe = true) {
    const listed = await discover(probe);
    for (const phone of listed) await store.migrateFileLease(phone.serial);
    return store.inventory(listed);
  }

  async function broadcastPhones(probe = false): Promise<void> {
    if (sockets.size === 0) return;
    try {
      const inv = await currentPhones(probe);
      for (const ws of sockets) {
        sendJson(ws, { type: "phones", ...inv });
      }
    } catch (error) {
      logError("watch.phones.failed", error);
    }
  }

  async function handleControl(
    ws: ServerWebSocket<WatchSession>,
    serial: string,
    input: MirrorInput,
  ): Promise<void> {
    if (ws.data.closed) return;
    const now = Date.now();
    const cachedUntil = ws.data.leaseValidUntil.get(serial) ?? 0;
    const mustCheck =
      cachedUntil <= now ||
      input.kind === "paste" ||
      (input.kind === "touch" && input.action === "down") ||
      (input.kind === "key" && input.action === "down");
    if (mustCheck) {
      try {
        await store.requireOwner(serial);
        ws.data.leaseValidUntil.set(serial, Date.now() + LEASE_CACHE_MS);
      } catch (error) {
        ws.data.leaseValidUntil.delete(serial);
        const held = ws.data.activeTouches.get(serial);
        if (held) {
          ws.data.activeTouches.delete(serial);
          mirrorFor(serial).sendInput(serial, { kind: "touch", action: "cancel", ...held });
        }
        sendJson(ws, {
          type: "control.error",
          serial,
          error: error instanceof Error ? error.message : "not_leased",
        });
        return;
      }
    }

    if (input.kind === "touch") {
      if (input.action === "down" || input.action === "move") {
        ws.data.activeTouches.set(serial, {
          x: input.x,
          y: input.y,
          width: input.width,
          height: input.height,
        });
      } else {
        ws.data.activeTouches.delete(serial);
      }
    }

    if (!mirrorFor(serial).sendInput(serial, input)) {
      sendJson(ws, { type: "control.error", serial, error: "mirror_not_streaming" });
    }
  }

  function startWatch(ws: ServerWebSocket<WatchSession>, serial: string): void {
    if (ws.data.watches.has(serial)) return;
    const unsubscribe = mirrorFor(serial).subscribe(serial, (event: MirrorEvent) => {
      if (ws.data.closed) return;
      if (event.kind === "meta") {
        sendJson(ws, {
          type: "video.meta",
          serial,
          codec: event.codec,
          width: event.width,
          height: event.height,
          deviceWidth: event.deviceWidth,
          deviceHeight: event.deviceHeight,
        });
      } else if (event.kind === "frame") {
        // [NOTE] Skip delta frames when socket backpressure builds so slow or backgrounded tabs snap back to live on the next keyframe.
        if (!event.config && !event.keyframe && ws.getBufferedAmount() > MAX_WS_BUFFERED_BYTES) {
          return;
        }
        try {
          ws.sendBinary(frameVideoPacket(serial, event.header, event.payload));
        } catch {}
      } else if (event.kind === "error") {
        ws.data.watches.delete(serial);
        sendJson(ws, { type: "video.error", serial, error: event.type, message: event.message });
      } else if (event.kind === "closed") {
        ws.data.watches.delete(serial);
        sendJson(ws, { type: "video.closed", serial, reason: event.reason });
      }
    });
    ws.data.watches.set(serial, unsubscribe);
  }

  function stopWatch(ws: ServerWebSocket<WatchSession>, serial: string): void {
    const unsub = ws.data.watches.get(serial);
    if (!unsub) return;
    ws.data.watches.delete(serial);
    unsub();
  }

  const pollTimer = setInterval(() => {
    void broadcastPhones(true);
  }, POLL_INTERVAL_MS);

  const server = Bun.serve<WatchSession>({
    hostname: host,
    port,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/ws") {
        const upgraded = srv.upgrade(req, {
          data: {
            watches: new Map(),
            activeTouches: new Map(),
            leaseValidUntil: new Map(),
            controlChain: Promise.resolve(),
            closed: false,
          },
        });
        return upgraded ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
      }

      if (url.pathname === "/api/phones" && req.method === "GET") {
        try {
          return Response.json({ ok: true, owner: store.owner, ...(await currentPhones(true)) });
        } catch (error) {
          return Response.json(
            { ok: false, error: error instanceof Error ? error.message : String(error) },
            { status: 500 },
          );
        }
      }

      const leaseMatch = /^\/api\/phones\/([^/]+)\/lease$/.exec(url.pathname);
      if (leaseMatch?.[1]) {
        const serial = decodeURIComponent(leaseMatch[1]);
        try {
          if (req.method === "POST") {
            let task = "live watch";
            try {
              const body = (await req.json()) as { task?: unknown };
              if (typeof body?.task === "string" && body.task.trim()) {
                task = body.task.trim().slice(0, 80);
              }
            } catch {}
            const result = await store.withLock(serial, async () =>
              store.audit(serial, "lease", task, () => store.reserve(serial, task)),
            );
            void broadcastPhones(false);
            return Response.json({ ok: true, ...result }, { status: result.renewed ? 200 : 201 });
          }
          if (req.method === "DELETE") {
            await store.withLock(serial, async () =>
              store.audit(serial, "release", "", () => store.release(serial)),
            );
            cancelTouchesForSerial(serial);
            void broadcastPhones(false);
            return new Response(null, { status: 204 });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const status =
            message === "leased_by_another_owner" || message === "device_busy"
              ? 409
              : message === "not_leased"
                ? 404
                : 500;
          return Response.json({ ok: false, error: message }, { status });
        }
      }

      const historyMatch = /^\/api\/phones\/([^/]+)\/history$/.exec(url.pathname);
      if (historyMatch?.[1] && req.method === "GET") {
        const serial = decodeURIComponent(historyMatch[1]);
        try {
          return Response.json({ ok: true, ...(await store.history(serial)) });
        } catch (error) {
          return Response.json(
            { ok: false, error: error instanceof Error ? error.message : String(error) },
            { status: 500 },
          );
        }
      }

      const asset = WEB_ASSETS[url.pathname];
      if (asset && req.method === "GET") {
        const file = Bun.file(join(WEB_DIR, asset.file));
        if (!(await file.exists())) {
          return Response.json({ ok: false, error: "not_found" }, { status: 404 });
        }
        return new Response(file, {
          headers: { "Content-Type": asset.contentType, "Cache-Control": "no-store" },
        });
      }

      return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        sendJson(ws, {
          type: "ready",
          owner: store.owner,
          initialSerial: options.initialSerial ?? null,
        });
        void currentPhones(true)
          .then((inv) => sendJson(ws, { type: "phones", ...inv }))
          .catch((error) => logError("watch.phones.failed", error));
      },
      message(ws, raw) {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(raw)) as Record<string, unknown>;
        } catch {
          sendJson(ws, { type: "error", error: "bad_request" });
          return;
        }
        const type = msg.type;
        if (type === "ping") {
          sendJson(ws, { type: "pong" });
          return;
        }
        if (type === "refresh") {
          void currentPhones(true)
            .then((inv) => sendJson(ws, { type: "phones", ...inv }))
            .catch((error) => logError("watch.phones.failed", error));
          return;
        }
        const serial = typeof msg.serial === "string" ? msg.serial.trim() : "";
        if (!serial) {
          sendJson(ws, { type: "error", error: "bad_request" });
          return;
        }
        if (type === "watch") {
          startWatch(ws, serial);
          return;
        }
        if (type === "unwatch") {
          stopWatch(ws, serial);
          return;
        }
        const control = parseControlInput(msg);
        if (!control) {
          sendJson(ws, { type: "error", error: "bad_request" });
          return;
        }
        ws.data.controlChain = ws.data.controlChain
          .then(() => handleControl(ws, serial, control))
          .catch((error) => logError("watch.control.failed", error, { serial }));
      },
      close(ws) {
        ws.data.closed = true;
        sockets.delete(ws);
        for (const [serial, held] of ws.data.activeTouches.entries()) {
          mirrorFor(serial).sendInput(serial, { kind: "touch", action: "up", ...held });
        }
        ws.data.activeTouches.clear();
        ws.data.leaseValidUntil.clear();
        for (const unsub of ws.data.watches.values()) unsub();
        ws.data.watches.clear();
      },
    },
  });

  const boundPort = server.port ?? port;
  const suffix = options.initialSerial ? `#phone/${encodeURIComponent(options.initialSerial)}` : "";
  return {
    url: `http://${host}:${boundPort}/${suffix}`,
    port: boundPort,
    owner: store.owner,
    stop: () => {
      clearInterval(pollTimer);
      for (const ws of [...sockets]) {
        try {
          ws.close();
        } catch {}
      }
      sockets.clear();
      mirror.stopAll();
      iosMirror.stopAll();
      server.stop(true);
      store.close();
    },
  };
}
