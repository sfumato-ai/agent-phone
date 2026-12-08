import { afterEach, beforeEach, expect, test } from "bun:test";
import type { SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WdaSpawnedProcess } from "../src/types";
import * as wdaRunner from "../src/wda-runner";

class FakeChildProcess extends EventEmitter implements WdaSpawnedProcess {
  unrefCalled = false;
  exitCode: number | null = null;

  unref(): void {
    this.unrefCalled = true;
  }

  emitExit(code = 1): void {
    this.exitCode = code;
    this.emit("exit", code, null);
  }
}

type SpawnCall = {
  command: string;
  args: readonly string[];
  options: SpawnOptions;
  child: FakeChildProcess;
};

const savedAutostart = process.env.AGENT_PHONE_IOS_AUTOSTART;
let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "agent-phone-wda-runner-"));
  delete process.env.AGENT_PHONE_IOS_AUTOSTART;
});

afterEach(async () => {
  if (savedAutostart === undefined) delete process.env.AGENT_PHONE_IOS_AUTOSTART;
  else process.env.AGENT_PHONE_IOS_AUTOSTART = savedAutostart;
  await rm(tempDir, { recursive: true, force: true });
});

async function createProductsDir(derivedDataPath: string): Promise<string> {
  const products = join(derivedDataPath, "Build", "Products");
  await mkdir(products, { recursive: true });
  return products;
}

test("findXctestrun returns undefined when Products directory or matching file is missing", async () => {
  expect(await wdaRunner.findXctestrun(join(tempDir, "missing"), true)).toBeUndefined();

  const products = await createProductsDir(tempDir);
  await writeFile(join(products, "README.txt"), "not xctestrun");
  expect(await wdaRunner.findXctestrun(tempDir, true)).toBeUndefined();
  expect(await wdaRunner.findXctestrun(tempDir, false)).toBeUndefined();
});

test("findXctestrun selects iphoneos for physical and iphonesimulator for simulator", async () => {
  const products = await createProductsDir(tempDir);
  const physicalFile = join(products, "WebDriverAgentRunner_iphoneos17.5-arm64.xctestrun");
  const simFile = join(products, "WebDriverAgentRunner_iphonesimulator18.0-arm64.xctestrun");
  await writeFile(physicalFile, "<plist/>");
  await writeFile(simFile, "<plist/>");

  expect(await wdaRunner.findXctestrun(tempDir, true)).toBe(physicalFile);
  expect(await wdaRunner.findXctestrun(tempDir, false)).toBe(simFile);
});

test("findXctestrun picks the newest mtimeMs when multiple files match", async () => {
  const products = await createProductsDir(tempDir);
  const older = join(products, "WebDriverAgentRunner_iphoneos17.0-arm64.xctestrun");
  const newer = join(products, "WebDriverAgentRunner_iPhoneOS18.2-arm64.xctestrun");
  await writeFile(older, "<plist/>");
  await writeFile(newer, "<plist/>");

  const tOld = new Date("2025-01-01T00:00:00Z");
  const tNew = new Date("2025-06-01T00:00:00Z");
  await utimes(older, tOld, tOld);
  await utimes(newer, tNew, tNew);

  expect(await wdaRunner.findXctestrun(tempDir, true)).toBe(newer);
});

test("probe returns true when WDA /status responds on simulator port and false otherwise", async () => {
  const server: HttpServer = createHttpServer((req, res) => {
    if (req.method === "GET" && req.url === "/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ value: { state: "success" }, sessionId: "s1" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected numeric port.");
  }

  try {
    expect(await wdaRunner.probe("sim-udid", false, address.port, 500)).toBe(true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  expect(await wdaRunner.probe("sim-udid", false, address.port, 200)).toBe(false);
});

test("ensureRunning returns false when AGENT_PHONE_IOS_AUTOSTART=0", async () => {
  process.env.AGENT_PHONE_IOS_AUTOSTART = "0";
  const products = await createProductsDir(tempDir);
  await writeFile(join(products, "WebDriverAgentRunner_iphoneos18.0-arm64.xctestrun"), "<plist/>");

  let spawned = false;
  const started = await wdaRunner.ensureRunning(
    "udid-disabled",
    true,
    { wdaLocalPort: 20000, derivedDataPath: tempDir },
    {
      developerDir: "/Applications/Xcode.app/Contents/Developer",
      spawn: () => {
        spawned = true;
        return new FakeChildProcess();
      },
      probe: async () => true,
    },
  );

  expect(started).toBe(false);
  expect(spawned).toBe(false);
});

test("ensureRunning returns false when no cached .xctestrun exists", async () => {
  let spawned = false;
  const started = await wdaRunner.ensureRunning(
    "udid-missing",
    true,
    { wdaLocalPort: 20000, derivedDataPath: tempDir },
    {
      developerDir: "/Applications/Xcode.app/Contents/Developer",
      spawn: () => {
        spawned = true;
        return new FakeChildProcess();
      },
      probe: async () => true,
    },
  );

  expect(started).toBe(false);
  expect(spawned).toBe(false);
});

test("ensureRunning spawns detached xcodebuild with DEVELOPER_DIR, unrefs, and polls until ready", async () => {
  const products = await createProductsDir(tempDir);
  const xctestrun = join(products, "WebDriverAgentRunner_iphoneos18.0-arm64.xctestrun");
  await writeFile(xctestrun, "<plist/>");

  const spawns: SpawnCall[] = [];
  let probeAttempts = 0;

  const started = await wdaRunner.ensureRunning(
    "00008020-000123456789002E",
    true,
    { wdaLocalPort: 20000, derivedDataPath: tempDir },
    {
      developerDir: "/Applications/Xcode.app/Contents/Developer",
      pollIntervalMs: 10,
      timeoutMs: 2_000,
      spawn: (command, args, options) => {
        const child = new FakeChildProcess();
        spawns.push({ command, args, options, child });
        return child;
      },
      probe: async () => {
        probeAttempts += 1;
        return probeAttempts >= 3;
      },
    },
  );

  expect(started).toBe(true);
  expect(probeAttempts).toBe(3);
  expect(spawns).toHaveLength(1);
  const call = spawns[0];
  expect(call).toBeDefined();
  if (!call) throw new Error("Expected one spawn call.");
  expect(call.command).toBe("xcodebuild");
  expect(call.args).toEqual([
    "test-without-building",
    "-xctestrun",
    xctestrun,
    "-destination",
    "id=00008020-000123456789002E",
  ]);
  expect(call.options.detached).toBe(true);
  expect(call.options.stdio).toBe("ignore");
  expect(call.options.env?.DEVELOPER_DIR).toBe("/Applications/Xcode.app/Contents/Developer");
  expect(call.child.unrefCalled).toBe(true);
});

test("ensureRunning returns false early when spawned process exits before probe succeeds", async () => {
  const products = await createProductsDir(tempDir);
  await writeFile(join(products, "WebDriverAgentRunner_iphoneos18.0-arm64.xctestrun"), "<plist/>");

  const start = performance.now();
  const started = await wdaRunner.ensureRunning(
    "udid-crash",
    true,
    { wdaLocalPort: 20000, derivedDataPath: tempDir },
    {
      developerDir: "/Applications/Xcode.app/Contents/Developer",
      pollIntervalMs: 500,
      timeoutMs: 10_000,
      spawn: () => {
        const child = new FakeChildProcess();
        setTimeout(() => child.emitExit(65), 25);
        return child;
      },
      probe: async () => false,
    },
  );
  const elapsed = performance.now() - start;

  expect(started).toBe(false);
  expect(elapsed).toBeLessThan(1_000);
});

test("ensureRunning deduplicates concurrent calls for the same UDID", async () => {
  const products = await createProductsDir(tempDir);
  await writeFile(join(products, "WebDriverAgentRunner_iphoneos18.0-arm64.xctestrun"), "<plist/>");

  let spawnCount = 0;
  let probeCount = 0;
  const options = {
    developerDir: "/Applications/Xcode.app/Contents/Developer",
    pollIntervalMs: 15,
    timeoutMs: 2_000,
    spawn: () => {
      spawnCount += 1;
      return new FakeChildProcess();
    },
    probe: async () => {
      probeCount += 1;
      await Bun.sleep(10);
      return probeCount >= 3;
    },
  };

  const ports = { wdaLocalPort: 20000, derivedDataPath: tempDir };
  const [first, second, third] = await Promise.all([
    wdaRunner.ensureRunning("udid-dedup", true, ports, options),
    wdaRunner.ensureRunning("udid-dedup", true, ports, options),
    wdaRunner.ensureRunning("udid-dedup", true, ports, options),
  ]);

  expect(first).toBe(true);
  expect(second).toBe(true);
  expect(third).toBe(true);
  expect(spawnCount).toBe(1);
});

test("ensureRunning respects AbortSignal cancellation", async () => {
  const products = await createProductsDir(tempDir);
  await writeFile(join(products, "WebDriverAgentRunner_iphoneos18.0-arm64.xctestrun"), "<plist/>");

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);

  const start = performance.now();
  const started = await wdaRunner.ensureRunning(
    "udid-abort",
    true,
    { wdaLocalPort: 20000, derivedDataPath: tempDir },
    {
      developerDir: "/Applications/Xcode.app/Contents/Developer",
      pollIntervalMs: 500,
      timeoutMs: 10_000,
      signal: controller.signal,
      spawn: () => new FakeChildProcess(),
      probe: async () => false,
    },
  );
  const elapsed = performance.now() - start;

  expect(started).toBe(false);
  expect(elapsed).toBeLessThan(1_000);
});
