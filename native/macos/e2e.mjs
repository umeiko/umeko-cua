import { spawn } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { Native } from "../../dist/native.js";
import { compile } from "./compile.mjs";

const dir = mkdtempSync(join(tmpdir(), "umeko-fixture-"));
const bundle = join(realpathSync(dir), "UmekoFixture.app/Contents");
const executable = join(bundle, "MacOS/UmekoFixture");
const native = new Native();
const request = (method, params = {}) =>
  native.request(method, params, AbortSignal.timeout(16000));
let fixture, lines;
async function command(value) {
  if (value) fixture.stdin.write(value + "\n");
  const line = await Promise.race([
    lines.next(),
    delay(5000, null, { ref: false }).then(() => {
      throw Error("Fixture did not respond");
    }),
  ]);
  await delay(250);
  return JSON.parse(line.value);
}
async function assertNoOverlay(action) {
  await delay(120);
  assert.equal(
    await command("overlays " + native.child.pid),
    0,
    "Floating window still visible after " + action,
  );
}
async function start() {
  fixture = spawn(executable, [], { stdio: ["pipe", "pipe", "inherit"] });
  lines = createInterface({ input: fixture.stdout })[Symbol.asyncIterator]();
  const size = await command();
  for (let i = 0; i < 20; ++i) {
    const match = (await request("listApps")).find((app) =>
      app.id.startsWith(executable + "@" + fixture.pid + ":"),
    );
    if (match) return { appId: match.id, size };
    await delay(100);
  }
  throw Error("Fixture process not enumerated");
}
async function stop() {
  if (!fixture || fixture.exitCode !== null || fixture.signalCode !== null)
    return;
  const child = fixture;
  const exit = new Promise((resolve) => child.once("exit", resolve));
  child.stdin.end();
  const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
  await exit;
  clearTimeout(timer);
}
async function exercise(appId, size) {
  const strict = ["--require-ax", "--capture", "--expect-screen-denied"].some(
    (flag) => process.argv.includes(flag),
  );
  const requireWindow = [
    "--require-ax",
    "--capture",
    "--expect-screen-denied",
  ].some((flag) => process.argv.includes(flag));
  let windows;
  try {
    for (let attempt = 0; attempt < 10; attempt++) {
      windows = await request("getWindows", { appId });
      if (windows.length) break;
      await delay(200);
    }
  } catch (error) {
    if (error.code !== "permission_required" || requireWindow) throw error;
    console.log(
      "PASS Accessibility denied. SKIP tree, AX actions, close and capture",
    );
    return;
  }
  if (!windows.length && !requireWindow) {
    console.log("SKIP No verified AXWindow. AX actions and capture untested");
    return;
  }
  assert.equal(windows.length, 1);
  assert.ok(windows[0].title === "Umeko Fixture");
  const target = { appId, windowId: windows[0].id };
  const tree = () => request("tree", target);
  const first = await tree();
  assert.equal(
    first.elements.filter((el) => el.role === "AXTextField").length,
    1,
  );
  assert.ok(!JSON.stringify(first).includes("Excluded fixture control"));
  const field = (state) =>
    state.elements.find((el) => el.role === "AXTextField").id;
  const edit = (state) =>
    request("setValue", {
      ...target,
      snapshotId: state.snapshotId,
      elementId: field(state),
      value: "fixture-value",
    });
  const second = await tree();
  await assert.rejects(edit(first), { code: "stale_snapshot" });
  await edit(second);
  await assert.rejects(edit(second), { code: "stale_snapshot" });
  const third = await tree();
  const button = third.elements.find(
    (el) => el.name === "Apply fixture" && el.role === "AXButton",
  );
  await request("invoke", {
    ...target,
    snapshotId: third.snapshotId,
    elementId: button.id,
  });
  await delay(200);
  assert.equal((await tree()).elements[0].name, "Applied");
  console.log(
    "PASS secure exclusion, stale snapshot, AXValue + AXPress title readback",
  );
  if (process.argv.includes("--capture")) {
    const capture = async (expected) => {
      const frame = await request("screenshot", target);
      assert.deepEqual([frame.width, frame.height], expected);
      const png = Buffer.from(frame.data, "base64");
      assert.equal(png.subarray(1, 4).toString(), "PNG");
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], expected);
      return frame.frameId;
    };
    const scale = size[0] / 320;
    const click = (frameId, height = 36, x = 95) =>
      request("click", { ...target, frameId, x: Math.round(x * scale), y: size[1] - Math.round(height * scale) });
    await command("reset");
    const buttonFrame = await capture(size);
    assert.equal((await click(buttonFrame)).via, "AXPress");
    await delay(200);
    assert.equal((await tree()).elements[0].name, "Applied");
    await assert.rejects(click(buttonFrame), {code:"stale_frame"});
    await assert.rejects(click(await capture(size), 82), {code:"unavailable"});
    await assert.rejects(click(await capture(size), 36, 320), {code:"invalid_params"});
    const screen = await request("readScreen", target);
    await assertNoOverlay("readScreen");
    assert.deepEqual([screen.width, screen.height], size);
    const label = screen.labels.find((item) => item.text === "LIVE");
    assert.ok(label, "The canvas label should be readable");
    const [x, y] = label.point;
    const canvasClick = () =>
      request("click", {
        ...target, x, y, frameId: screen.frameId, sessionControl: true,
      });
    assert.equal((await canvasClick()).via, "process");
    await assertNoOverlay("canvas click");
    assert.equal((await tree()).elements[0].name, "Canvas clicked");
    await assert.rejects(canvasClick(), { code: "stale_frame" });
    console.log("PASS local text, session-authorized PID click and canvas readback");
    const beforeResize = await capture(size);
    await assertNoOverlay("screenshot");
    const resized = await command("resize");
    await assert.rejects(click(beforeResize));
    console.log("PASS pixel click title readback, replay, secure field, bounds and resize rejection");
    await capture(resized);
    await command("minimize");
    await assert.rejects(request("screenshot", target), (e) =>
      ["stale_window", "unavailable"].includes(e.code),
    );
    await command("restore");
    console.log(
      "PASS single-window PNG, backing pixels, resize, minimized rejection",
    );
  } else if (process.argv.includes("--expect-screen-denied")) {
    await assert.rejects(request("screenshot", target), {
      code: "permission_required",
    });
    console.log("PASS Screen Recording denied");
  }
  await command("close");
  await assert.rejects(tree(), { code: "stale_window" });
  console.log("PASS closed window");
}
try {
  mkdirSync(join(bundle, "MacOS"), { recursive: true });
  writeFileSync(
    join(bundle, "Info.plist"),
    `<plist version="1.0"><dict>
    <key>NSPrincipalClass</key><string>NSApplication</string>
    <key>CFBundleVersion</key><string>1</string>
    <key>CFBundleIdentifier</key><string>io.github.umeiko.cua.fixture</string>
    <key>CFBundleExecutable</key><string>UmekoFixture</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleName</key><string>UmekoFixture</string>
  </dict></plist>`,
  );
  compile("native/macos/Fixture.swift", executable);
  const { appId, size } = await start();
  await (await import("../../scripts/check-consent.mjs")).checkConsent(appId);
  await exercise(appId, size);
  await stop();
  const next = await start();
  assert.notEqual(next.appId, appId);
  await assert.rejects(request("getWindows", { appId }), { code: "stale_app" });
  console.log("PASS process restart and stale identity");
} finally {
  native.close();
  await stop();
  rmSync(dir, { recursive: true, force: true });
}
