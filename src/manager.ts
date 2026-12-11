import { createPhone, listAllDevices } from "./devices";
import { Store, type StoreOptions } from "./store";
import type { ActionFlags, DeviceInfo, Phone, Selector, UiControl } from "./types";

export interface Devices {
  listDevices(probe?: boolean, serial?: string): Promise<DeviceInfo[]>;
  phone(serial: string): Phone;
}

const local: Devices = { listDevices: listAllDevices, phone: createPhone };

function hasDistinctId(control: UiControl): boolean {
  return Boolean(control.id) && control.id !== control.text && control.id !== control.desc;
}

export function compactUiElements(elements: UiControl[]): UiControl[] {
  const deduped = new Map<string, UiControl>();
  for (const element of elements) {
    if (!element.text && !element.desc && !element.id) continue;
    const key = `${element.text}\0${element.desc}\0${element.center[0]},${element.center[1]}`;
    const existing = deduped.get(key);
    if (!existing) {
      deduped.set(key, element);
      continue;
    }
    const preferNew =
      (!hasDistinctId(existing) && hasDistinctId(element)) ||
      (!existing.id && Boolean(element.id)) ||
      (!existing.clickable && element.clickable);
    if (preferNew) deduped.set(key, element);
  }
  return [...deduped.values()];
}

function actionOptions(options: string[]) {
  const split = options.indexOf("--");
  const rawFlags = split < 0 ? options : options.slice(0, split);
  const words = split < 0 ? [] : options.slice(split + 1);
  let selector: Selector | undefined;
  const flags: ActionFlags = {};
  for (let i = 0; i < rawFlags.length; i++) {
    const flag = rawFlags[i];
    if (flag === "--on") selector = JSON.parse(rawFlags[++i]!);
    else if (flag === "--until") selector = JSON.parse(rawFlags[++i]!).see;
    else if (flag === "--fresh") flags.fresh = true;
    else if (flag === "--scan") flags.scan = true;
    else if (flag === "--meta") flags.meta = Number(rawFlags[++i]);
    else if (flag === "--url") flags.url = rawFlags[++i];
    else if (flag === "--compact") flags.compact = true;
    else if (flag === "--snapshot") flags.snapshot = true;
  }
  return { words, selector, flags };
}

async function runSteps(
  store: Store,
  serial: string,
  auditAction: "routine-run" | "batch",
  commands: string[][],
  why: string,
  extend: () => Promise<void>,
  drive: (command: string, flags: string[], details: Record<string, unknown>) => Promise<unknown>,
  extraDetails: Record<string, unknown>,
  collectResults: boolean,
) {
  const runId = crypto.randomUUID().replaceAll("-", "");
  return await store.audit(
    serial,
    auditAction,
    why,
    async () => {
      await store.renew(serial);
      let completed = 0;
      let lastResult: unknown;
      const results: unknown[] = [];
      for (const [action, ...flags] of commands) {
        const step = completed + 1;
        try {
          await extend();
          lastResult = await drive(action!, flags, { ...extraDetails, runId, step });
          if (collectResults) results.push(lastResult);
          completed++;
        } catch (error) {
          throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), {
            runId,
            failedStep: step,
            completed,
          });
        }
      }
      return collectResults
        ? { runId, ...extraDetails, completed, results, lastResult }
        : { runId, ...extraDetails, completed, lastResult };
    },
    { runId, ...extraDetails },
  );
}

async function runRoutine(
  store: Store,
  serial: string,
  name: string,
  why: string,
  extend: () => Promise<void>,
  drive: (command: string, flags: string[], details: Record<string, unknown>) => Promise<unknown>,
) {
  const routine = await store.routine(name);
  return await runSteps(
    store,
    serial,
    "routine-run",
    routine.commands,
    why,
    extend,
    drive,
    { routine: name },
    false,
  );
}

export async function execute(
  args: string[],
  input?: string,
  devices: Devices = local,
  storeOptions?: StoreOptions,
): Promise<unknown> {
  const [command, serial = "", reason = "", ...options] = args;
  const store = new Store(storeOptions);
  try {
    switch (command) {
      case "history":
        return await store.history(serial);
      case "routine-list":
        return await store.listRoutines();
      case "routine-show":
        return { name: serial, steps: (await store.routine(serial)).steps };
      case "routine-save":
        return await store.save(serial, JSON.parse(input!));
      case "phones": {
        const phones = await devices.listDevices();
        for (const phone of phones) await store.migrateFileLease(phone.serial);
        return await store.inventory(phones);
      }
    }

    const why = reason.slice(reason.indexOf("=") + 1);
    const checkReady = async () => {
      const phones = await devices.listDevices(false, serial);
      if (!phones.some((p) => p.serial === serial && p.state === "device"))
        throw new Error("device_not_ready");
    };

    return await store.withLock(serial, async (extend) => {
      await store.migrateFileLease(serial, true);
      if (command === "release")
        return store.audit(serial, "release", "", () => store.release(serial));
      if (command === "lease") {
        return store.audit(serial, "lease", why, async () => {
          await checkReady();
          return store.reserve(serial, why);
        });
      }

      const phone = devices.phone(serial);
      const beforeInput = async () => {
        await extend();
        await store.requireOwner(serial);
      };
      const compactSnapshot = async () => {
        const raw = (await phone.drive("ui", [], undefined, beforeInput, {})) as {
          elements?: UiControl[];
        };
        return { elements: compactUiElements(Array.isArray(raw?.elements) ? raw.elements : []) };
      };
      const drive = (action: string, flags: string[], details: Record<string, unknown> = {}) => {
        const { selector, words, flags: parsedFlags } = actionOptions(flags);
        if (["open", "key", "swipe", "sleep"].includes(action) || (action === "tap" && !selector))
          details.arguments = words;
        if (action === "push" && words[1]) details.remotePath = words[1];
        if (action === "pull" && words[0]) details.remotePath = words[0];
        if (action !== "wait" && selector?.id) details.targetId = selector.id;
        return store.audit(
          serial,
          action === "ui" ? "snapshot" : action,
          why,
          async () => {
            await store.renew(serial);
            if (action === "sleep") {
              const ms = Number(words[0]);
              if (!Number.isInteger(ms) || ms < 0 || ms > 30_000) {
                throw new Error("invalid_sleep");
              }
              if (ms > 0) await Bun.sleep(ms);
              return { ms };
            }
            await checkReady();
            const result = await phone.drive(action, words, selector, beforeInput, parsedFlags);
            if (action === "ui" && parsedFlags.compact && result && typeof result === "object") {
              const elements = (result as { elements?: UiControl[] }).elements;
              if (Array.isArray(elements)) {
                return { elements: compactUiElements(elements) };
              }
            }
            return result;
          },
          details,
        );
      };

      try {
        if (command === "routine-run") {
          const name = actionOptions(options).words[0] ?? "";
          return await runRoutine(store, serial, name, why, extend, drive);
        }
        if (command === "batch") {
          const { flags: batchFlags } = actionOptions(options);
          const parsed = JSON.parse(input ?? "{}") as { commands?: string[][] };
          if (!Array.isArray(parsed.commands) || !parsed.commands.length) {
            throw new Error("invalid_batch");
          }
          const outcome = await runSteps(
            store,
            serial,
            "batch",
            parsed.commands,
            why,
            extend,
            drive,
            {},
            true,
          );
          if (batchFlags.snapshot) {
            return { ...outcome, snapshot: await compactSnapshot() };
          }
          return outcome;
        }
        const { flags: topFlags } = actionOptions(options);
        const answer = await drive(command ?? "", options);
        if (["ui", "find", "screenshot", "push", "pull"].includes(command ?? "")) return answer;
        if (topFlags.snapshot) {
          return { action: command, answer, snapshot: await compactSnapshot() };
        }
        return { action: command, answer };
      } finally {
        await phone.close();
      }
    });
  } finally {
    store.close();
  }
}
