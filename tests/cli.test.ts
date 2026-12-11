import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileSteps, plan } from "../src/cli";

const cli = join(import.meta.dir, "../agent-phone");

async function call(...args: string[]) {
  const child = Bun.spawn([cli, ...args], {
    env: { ...process.env, AGENT_PHONE_REDIS_URL: "redis://127.0.0.1:1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { status, output, error };
}

test("public command arguments preserve IDs, Unicode, empty fields and literal dashes", () => {
  const why = "--why=review";
  const phone = ["emu", why];
  const cases: [string[], string[]][] = [
    [["devices"], ["phones"]],
    [["--local", "devices"], ["phones"]],
    [
      ["lease", ...phone],
      ["lease", "emu", "--task=review"],
    ],
    [
      ["release", "emu"],
      ["release", "emu"],
    ],
    [
      ["history", "emu"],
      ["history", "emu"],
    ],
    [
      ["snapshot", ...phone],
      ["ui", ...phone],
    ],
    [
      ["state", ...phone],
      ["state", ...phone],
    ],
    [
      ["screenshot", ...phone, "screen.jpg"],
      ["screenshot", ...phone, "--", "screen.jpg"],
    ],
    [
      ["open", ...phone, "demo.app"],
      ["open", ...phone, "--", "demo.app"],
    ],
    [
      ["open", ...phone, "--fresh", "demo.app"],
      ["open", ...phone, "--fresh", "--", "demo.app"],
    ],
    [
      ["open", ...phone, "https://example.com/path?a=1&b=2"],
      ["open", ...phone, "--", "https://example.com/path?a=1&b=2"],
    ],
    [
      ["open", ...phone, "--fresh", "https://example.com"],
      ["open", ...phone, "--fresh", "--", "https://example.com"],
    ],
    [
      ["open", ...phone, "com.reddit.Reddit", "--url", "https://reddit.com/r/ios"],
      ["open", ...phone, "--url", "https://reddit.com/r/ios", "--", "com.reddit.Reddit"],
    ],
    [
      ["open", ...phone, "--fresh", "com.reddit.Reddit", "--url", "https://reddit.com/r/ios"],
      ["open", ...phone, "--fresh", "--url", "https://reddit.com/r/ios", "--", "com.reddit.Reddit"],
    ],
    [
      ["paste", ...phone, "Café 🌅"],
      ["paste", ...phone, "--", "Café 🌅"],
    ],
    [
      ["paste", ...phone, "--", "--leading-dash"],
      ["paste", ...phone, "--", "--leading-dash"],
    ],
    [
      ["paste", ...phone, ""],
      ["paste", ...phone, "--", ""],
    ],
    [
      ["key", ...phone, "BACK"],
      ["key", ...phone, "--", "BACK"],
    ],
    [
      ["key", ...phone, "WAKEUP", "--meta", "1"],
      ["key", ...phone, "--meta", "1", "--", "WAKEUP"],
    ],
    [
      ["push", ...phone, "reel.mp4", "/sdcard/DCIM/reel.mp4", "--scan"],
      ["push", ...phone, "--scan", "--", "reel.mp4", "/sdcard/DCIM/reel.mp4"],
    ],
    [
      ["pull", ...phone, "/sdcard/DCIM/reel.mp4", "local.mp4"],
      ["pull", ...phone, "--", "/sdcard/DCIM/reel.mp4", "local.mp4"],
    ],
    [
      ["tap", ...phone, "120", "300"],
      ["tap", ...phone, "--", "120", "300"],
    ],
    [
      ["swipe", ...phone, "1", "20", "3", "4"],
      ["swipe", ...phone, "--", "1", "20", "3", "4"],
    ],
    [
      ["tap", ...phone, "Confirm"],
      ["tap", ...phone, "--on", JSON.stringify({ text: "Confirm" })],
    ],
    [
      ["tap", ...phone, "--id", "done"],
      ["tap", ...phone, "--on", JSON.stringify({ id: "done" })],
    ],
    [
      ["find", ...phone, "--id", "name"],
      ["find", ...phone, "--on", JSON.stringify({ id: "name" })],
    ],
    [
      ["set-text", ...phone, "--", "--Café 🌅"],
      ["set-text", ...phone, "--", "--Café 🌅"],
    ],
    [
      ["set-text", ...phone, ""],
      ["set-text", ...phone, "--", ""],
    ],
    [
      ["set-text", ...phone, "Café 🌅", "--id", "name"],
      ["set-text", ...phone, "--on", JSON.stringify({ id: "name" }), "--", "Café 🌅"],
    ],
    [
      ["wait", ...phone, "Done 🌅"],
      ["wait", ...phone, "--until", JSON.stringify({ see: { text: "Done 🌅" } })],
    ],
    [
      ["wait", ...phone, "--id", "done"],
      ["wait", ...phone, "--until", JSON.stringify({ see: { id: "done" } })],
    ],
    [
      ["open", "ios:00008101-000123450000021E", why, "--fresh", "com.example.my-app"],
      ["open", "ios:00008101-000123450000021E", why, "--fresh", "--", "com.example.my-app"],
    ],
    [
      ["key", "ios-sim:booted-id", why, "LOCK"],
      ["key", "ios-sim:booted-id", why, "--", "LOCK"],
    ],
    [
      ["key", "ios-sim:booted-id", why, "UNLOCK"],
      ["key", "ios-sim:booted-id", why, "--", "UNLOCK"],
    ],
    [
      [
        "push",
        "ios:00008101-000123450000021E",
        why,
        "photo.jpg",
        "@com.example.my-app:Documents/photo.jpg",
      ],
      [
        "push",
        "ios:00008101-000123450000021E",
        why,
        "--",
        "photo.jpg",
        "@com.example.my-app:Documents/photo.jpg",
      ],
    ],
    [
      ["pull", "ios-sim:booted-id", why, "@com.example.my-app:Documents/photo.jpg", "local.jpg"],
      [
        "pull",
        "ios-sim:booted-id",
        why,
        "--",
        "@com.example.my-app:Documents/photo.jpg",
        "local.jpg",
      ],
    ],
  ];
  for (const [args, expected] of cases) expect(plan(args)).toEqual(expected);
});

test("the executable shows help and version without Redis or a phone", async () => {
  const result = await call("--help");
  expect(result.status).toBe(0);
  expect(result.output).toContain("agent-phone routine run");
  expect(result.output).toContain("agent-phone batch SERIAL");
  expect(result.output).toContain("open APP|URL [--fresh] [--url URL]");
  expect(result.output).toContain("paste TEXT");
  expect(result.output).toContain("agent-phone --version");
  expect(result.error).toBe("");

  const expectedVersion = (await Bun.file(join(import.meta.dir, "../package.json")).json())
    .version as string;
  for (const flag of ["--version", "-v"]) {
    const versionResult = await call(flag);
    expect(versionResult.status).toBe(0);
    expect(versionResult.output.trim()).toBe(expectedVersion);
    expect(versionResult.error).toBe("");
  }
});

test("invalid commands exit with a JSON usage error before accessing Redis", async () => {
  for (const args of [
    ["devices", "extra"],
    ["snapshot", "emu"],
    ["lease", "emu", "--why", "x".repeat(81)],
    ["tap", "emu", "1", "bad", "--why", "review"],
    ["tap", "emu", "A", "--id", "B", "--why", "review"],
    ["set-text", "emu", "x", "--id", "", "--why", "review"],
    ["swipe", "emu", "1", "2", "--why", "review"],
    ["key", "emu", "NONEXISTENT_KEY", "--why", "review"],
    ["key", "emu", "BACK", "--meta", "bad", "--why", "review"],
    ["push", "emu", "local.mp4", "relative/path.mp4", "--why", "review"],
    ["push", "emu", "local.mp4", "@com.example.app:Documents/a.mp4", "--why", "review"],
    ["push", "emu", "local.mp4", "/sdcard/../etc/passwd", "--why", "review"],
    ["push", "ios:abc", "local.mp4", "@com.example.app:../secret", "--why", "review"],
    ["pull", "emu", "relative/path.mp4", "local.mp4", "--why", "review"],
    ["pull", "ios-sim:abc", "@badbundle:Documents/a.mp4", "local.mp4", "--why", "review"],
    ["open", "emu", "https://", "--why", "review"],
    ["open", "emu", "https://example.com", "--url", "https://other.com", "--why", "review"],
    ["open", "emu", "com.example.app", "--url", "ftp://example.com", "--why", "review"],
    ["open", "emu", "com.example.app", "--url", "https://example.com/a b", "--why", "review"],
    ["open", "emu", "com.example.app", "--url", "https://example.com/\n", "--why", "review"],
    ["paste", "emu", "--why", "review"],
    ["paste", "emu", "hello", "--id", "field", "--why", "review"],
    ["paste", "emu", "hello", "--url", "https://example.com", "--why", "review"],
    ["snapshot", "emu", "--url", "https://example.com", "--why", "review"],
  ]) {
    const result = await call(...args);
    expect(result.status).toBe(2);
    expect(result.output).toBe("");
    expect(JSON.parse(result.error).error).toBeString();
  }
});

test("a malformed later step prevents saving a routine", async () => {
  const folder = await mkdtemp(join(tmpdir(), "agent-phone-cli-"));
  try {
    const path = join(folder, "invalid.json");
    await Bun.write(
      path,
      JSON.stringify([
        ["open", "com.android.settings"],
        ["lease", "another-phone"],
      ]),
    );
    const result = await call("routine", "save", "example", path);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.error).error).toContain("Step 2");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("plan and compileSteps support --compact, --snapshot, sleep, and batch validation", () => {
  const why = "--why=fast";
  expect(plan(["snapshot", "emu", why, "--compact"])).toEqual(["ui", "emu", why, "--compact"]);
  expect(plan(["tap", "emu", why, "--snapshot", "10", "20"])).toEqual([
    "tap",
    "emu",
    why,
    "--snapshot",
    "--",
    "10",
    "20",
  ]);
  expect(plan(["swipe", "emu", why, "--snapshot", "1", "2", "3", "4"])).toEqual([
    "swipe",
    "emu",
    why,
    "--snapshot",
    "--",
    "1",
    "2",
    "3",
    "4",
  ]);
  expect(plan(["open", "emu", why, "--fresh", "--snapshot", "com.apple.Preferences"])).toEqual([
    "open",
    "emu",
    why,
    "--fresh",
    "--snapshot",
    "--",
    "com.apple.Preferences",
  ]);
  expect(
    compileSteps([
      ["tap", "207", "678"],
      ["sleep", "250"],
      ["tap", "About"],
      ["snapshot", "--compact"],
    ]),
  ).toEqual([
    ["tap", "--", "207", "678"],
    ["sleep", "--", "250"],
    ["tap", "--on", JSON.stringify({ text: "About" })],
    ["ui", "--compact"],
  ]);
  expect(() => compileSteps([["sleep", "99999"]])).toThrow(/Step 1/);
  expect(() => compileSteps([])).toThrow(/1 to 100/);
});
