import { createHash, randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { RedisClient } from "bun";
import * as env from "./env";
import type { DeviceInfo, DeviceKind, Platform } from "./types";

type Lease = { owner: string; task: string; since: number; until: number };
type Routine = { steps: string[][]; commands: string[][] };
type Seen = {
  model: string;
  platform?: Platform;
  kind?: DeviceKind;
  name?: string;
  android?: string;
  osVersion?: string;
  battery?: number | null;
  tempC?: number | null;
  problem?: string | null;
  lastSeen: number;
};
type Details = Record<string, unknown>;
type Update<T> = { command?: [string, ...string[]]; result: T };

const ttl = 600;
const seconds = () => Date.now() / 1000;

export type StoreOptions = {
  ownerLabel?: string;
  redisUrl?: string;
  localLeaseDir?: string;
};

export class Store {
  readonly user = userInfo().username;
  readonly owner: string;
  readonly prefix = `agent-phone:${hostname()}:`;
  private readonly url: string;
  private readonly leaseDir: string;
  private readonly db: RedisClient;
  private ready?: Promise<void>;

  constructor(options: StoreOptions = {}) {
    const label = options.ownerLabel ?? env.ownerLabel();
    this.owner = label ? `${this.user}/${label}` : this.user;
    this.url = (options.redisUrl ?? env.redisUrl()).replace(/^unix:/, "redis+unix:");
    this.leaseDir = options.localLeaseDir ?? env.localLeaseDir();
    this.db = this.client();
  }

  private client() {
    try {
      return new RedisClient(this.url, {
        autoReconnect: false,
        enableOfflineQueue: false,
        connectionTimeout: 3000,
      });
    } catch {
      throw new Error("redis_unavailable");
    }
  }

  close() {
    this.db.close();
  }

  private async connect(db: RedisClient) {
    try {
      await db.connect();
    } catch {
      throw new Error("redis_unavailable");
    }
  }

  private async send<T>(command: string, args: string[], db = this.db): Promise<T> {
    const timeout = setTimeout(() => db.close(), 5000);
    try {
      if (db === this.db) {
        if (!this.ready) this.ready = this.connect(db);
        await this.ready;
      }
      return await db.send(command, args);
    } catch {
      throw new Error("redis_unavailable");
    } finally {
      clearTimeout(timeout);
    }
  }

  // WATCH belongs to a connection. Isolate each transaction so concurrent callers cannot share its state.
  private async update<T>(key: string, decide: (value: string | null) => Update<T>): Promise<T> {
    const db = this.client();
    try {
      await this.connect(db);
      for (;;) {
        await this.send("WATCH", [key], db);
        const { command, result } = decide(await this.send<string | null>("GET", [key], db));
        if (!command) return result;
        const [name, ...args] = command;
        await this.send("MULTI", [], db);
        await this.send(name, [key, ...args], db);
        if ((await this.send("EXEC", [], db)) !== null) return result;
      }
    } finally {
      db.close();
    }
  }

  leaseKey(serial: string) {
    return this.prefix + "lease:" + serial;
  }

  async lease(serial: string): Promise<Lease | null> {
    const value = await this.send<string | null>("GET", [this.leaseKey(serial)]);
    return value === null ? null : JSON.parse(value);
  }

  private checkOwner(lease: Lease | null) {
    if (!lease) throw new Error("not_leased");
    if (lease.owner !== this.owner) throw new Error("leased_by_another_owner");
    return lease;
  }

  async requireOwner(serial: string) {
    return this.checkOwner(await this.lease(serial));
  }

  private writeLease(serial: string, task?: string) {
    return this.update(this.leaseKey(serial), (value) => {
      const current: Lease | null = value === null ? null : JSON.parse(value);
      if (current || task === undefined) this.checkOwner(current);
      const now = seconds();
      const lease = {
        owner: this.owner,
        task: task ?? current!.task,
        since: current?.since ?? now,
        until: now + ttl,
      };
      return {
        command: ["SET", JSON.stringify(lease), "EX", String(ttl)],
        result: { lease, renewed: current !== null },
      };
    });
  }

  reserve(serial: string, task: string) {
    return this.writeLease(serial, task);
  }

  renew(serial: string) {
    return this.writeLease(serial);
  }

  release(serial: string) {
    return this.update(this.leaseKey(serial), (value) => {
      if (value === null) return { result: {} };
      this.checkOwner(JSON.parse(value));
      return { command: ["DEL"], result: {} };
    });
  }

  async withLock<T>(serial: string, operation: (extend: () => Promise<void>) => Promise<T>) {
    const key = this.prefix + "operation:" + serial;
    const token = randomUUID();
    if (!(await this.send("SET", [key, token, "EX", String(ttl), "NX"])))
      throw new Error("device_busy");
    const extend = () =>
      this.update(key, (value) => {
        if (value !== token) throw new Error("operation_lock_lost");
        return { command: ["EXPIRE", String(ttl)], result: undefined };
      });
    try {
      return await operation(extend);
    } finally {
      await this.update(key, (value) => ({
        command: value === token ? ["DEL"] : undefined,
        result: undefined,
      }));
    }
  }

  async migrateFileLease(serial: string, locked = false): Promise<void> {
    const root = this.leaseDir;
    const path = join(root, createHash("sha256").update(serial).digest("hex"));
    if (!locked) {
      if (!(await Bun.file(path).exists())) return;
      try {
        await this.withLock(serial, () => this.migrateFileLease(serial, true));
      } catch (error) {
        if (!(error instanceof Error && error.message === "device_busy")) throw error;
      }
      return;
    }
    let data: string;
    try {
      data = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const old: { task: string; until: number } = JSON.parse(data);
    if (!Number.isFinite(old.until) || typeof old.task !== "string")
      throw new Error("invalid_legacy_lease");
    const remaining = Math.ceil(old.until - seconds());
    if (remaining > 0) {
      const lease = { ...old, owner: this.user, since: old.until - ttl };
      await this.send("SET", [
        this.leaseKey(serial),
        JSON.stringify(lease),
        "EX",
        String(remaining),
        "NX",
      ]);
    }
    await rm(path);
  }

  async inventory(devices: DeviceInfo[]) {
    const key = this.prefix + "inventory";
    const now = seconds();
    const existing = await this.send<Record<string, string>>("HGETALL", [key]);
    const live = new Map(devices.map((device) => [device.serial, device]));
    if (devices.length) {
      const fields = devices.flatMap((device) => {
        const rawPrior = existing[device.serial];
        const prior: Partial<Seen> = rawPrior ? JSON.parse(rawPrior) : {};
        const platform: Platform =
          device.platform ??
          prior.platform ??
          (device.serial.startsWith("ios:") || device.serial.startsWith("ios-sim:")
            ? "ios"
            : "android");
        const kind: DeviceKind =
          device.kind ??
          prior.kind ??
          (device.serial.startsWith("ios-sim:")
            ? "simulator"
            : device.serial.startsWith("ios:")
              ? "usb"
              : device.serial.startsWith("emulator-")
                ? "emulator"
                : "usb");
        const osVersion =
          device.osVersion || device.android || prior.osVersion || prior.android || "";
        const record: Seen = {
          model: device.model || prior.model || "",
          platform,
          kind,
          name: device.name || prior.name || "",
          android: device.android || prior.android || "",
          osVersion,
          battery: device.battery ?? null,
          tempC: device.tempC ?? null,
          problem:
            device.problem !== undefined
              ? device.problem
              : device.state === "device"
                ? null
                : device.state,
          lastSeen: now,
        };
        return [device.serial, JSON.stringify(record)];
      });
      await this.send("HSET", [key, ...fields]);
    }
    const seen = devices.length
      ? await this.send<Record<string, string>>("HGETALL", [key])
      : existing;
    const serials = Object.keys(seen).sort();
    const leases = serials.length
      ? await this.send<(string | null)[]>(
          "MGET",
          serials.map((s) => this.leaseKey(s)),
        )
      : [];
    const phones = serials.map((serial, index) => {
      const rawSeen = seen[serial];
      const info: Seen = rawSeen ? JSON.parse(rawSeen) : { model: "", lastSeen: now };
      const current = live.get(serial);
      const state = current?.state ?? "disconnected";
      const problem = current
        ? current.problem !== undefined
          ? current.problem
          : state === "device"
            ? null
            : state
        : "disconnected";
      const rawLease = leases[index];
      const lease: Lease | null = rawLease ? JSON.parse(rawLease) : null;
      const platform: Platform = info.platform ?? "android";
      const kind: DeviceKind | undefined =
        info.kind ??
        (platform === "android"
          ? serial.startsWith("emulator-")
            ? "emulator"
            : "usb"
          : undefined);
      const osVersion = info.osVersion ?? info.android ?? "";
      return {
        serial,
        platform,
        ...(kind ? { kind } : {}),
        name: info.name ?? "",
        model: info.model,
        android: info.android ?? "",
        osVersion,
        battery: current ? (info.battery ?? null) : null,
        tempC: current ? (info.tempC ?? null) : null,
        lastSeen: info.lastSeen,
        state,
        problem,
        healthy: state === "device" && problem === null,
        lease,
      };
    });
    const active = phones.filter((p) => p.healthy).length;
    const busy = phones.filter((p) => p.healthy && p.lease).length;
    return { phones, counts: { known: phones.length, active, busy, available: active - busy } };
  }

  async listRoutines() {
    const names = await this.send<string[]>("HKEYS", [this.prefix + "routines"]);
    return { routines: names.sort() };
  }

  async routine(name: string): Promise<Routine> {
    const value = await this.send<string | null>("HGET", [this.prefix + "routines", name]);
    if (value === null) throw new Error("routine_not_found");
    return JSON.parse(value);
  }

  async save(name: string, definition: Routine) {
    await this.send("HSET", [this.prefix + "routines", name, JSON.stringify(definition)]);
    return { name, steps: definition.steps };
  }

  private record(serial: string, event: Details) {
    return this.send("XADD", [
      this.prefix + "history:" + serial,
      "MAXLEN",
      "2000",
      "*",
      "event",
      JSON.stringify(event),
    ]);
  }

  async audit<T>(
    serial: string,
    action: string,
    why: string,
    operation: () => Promise<T>,
    details: Details = {},
  ) {
    const event = {
      actionId: randomUUID().replaceAll("-", ""),
      owner: this.owner,
      serial,
      action,
      why,
      ...details,
    };
    await this.record(serial, { ...event, status: "started" });
    let result: T;
    try {
      result = await operation();
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      // Driver diagnostics may contain the text supplied to a field.
      const known =
        /^(ambiguous|not_found|not_reached|target_moved|device_not_ready|device_busy|operation_lock_lost|not_leased|leased_by_another_owner|redis_unavailable|invalid_package|invalid_bundle_id|invalid_key|invalid_meta|invalid_remote_path|local_file_not_found|unsupported_ios_key_meta|unsupported_ios_key|not_editable)(?::|$)/.exec(
          message,
        );
      const reason = known?.[1] ?? "operation_failed";
      await this.record(serial, { ...event, status: "error", error: reason });
      throw error;
    }
    await this.record(serial, { ...event, status: "ok" });
    return result;
  }

  async history(serial: string) {
    const rows = await this.send<[string, [string, string]][]>("XREVRANGE", [
      this.prefix + "history:" + serial,
      "+",
      "-",
      "COUNT",
      "100",
    ]);
    const events = rows.map(([id, [, value]]) => ({
      id,
      at: Number(id.split("-")[0]) / 1000,
      ...JSON.parse(value),
    }));
    return { events };
  }
}
