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
async function command(value, pause = 250) {
  if (value) fixture.stdin.write(value + "\n");
  const line = await Promise.race([
    lines.next(),
    delay(5000, null, { ref: false }).then(() => {
      throw Error("Fixture did not respond");
    }),
  ]);
  await delay(pause);
  return JSON.parse(line.value);
}
const overlays = () => command("overlays " + native.child.pid, 0);
async function assertNoOverlay(action) {
  await delay(120);
  assert.equal(
    (await overlays()).length,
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
// Explicit opt-in only. No display images or OCR output are printed, saved
// or sent to a provider. Only the foreground fixture may receive input.
async function checkDisplay(target, tree) {
  await command("reset");
  await command("primary");
  await request("focus", { ...target, sessionControl: true });
  const expected = await command("canvasPoint");
  const [x, y, width, height] = expected;
  assert.ok(x > 0 && x < width && y > 0 && y < height);
  const host = { continuousActivity: true, screenControl: true, sessionControl:true };
  const displays = await request("listDisplays", host);
  const primary = displays.find(d => d.primary);
  assert.ok(primary);
  const display = { ...host, displayId:primary.id };
  const preview = await request("displayScreenshot", display);
  const png = Buffer.from(preview.data,"base64");
  assert.equal(png.readUInt32BE(16), preview.width);
  assert.equal(png.readUInt32BE(20), preview.height);
  const read = await request("displayReadScreen", display);
  assert.equal(read.width, preview.width);
  assert.equal(read.height, preview.height);
  assert.ok(Array.isArray(read.labels));
  const point = {
    ...display,
    x:Math.floor(x * read.width / width),
    y:Math.floor(y * read.height / height),
  };
  await assert.rejects(request("displayClick",{...point,frameId:preview.frameId}));
  const current = await request("displayScreenshot", display);
  assert.deepEqual(await command("canvasPoint", 0), expected);
  const click = { ...point, frameId:current.frameId };
  assert.equal((await request("displayClick", click)).dispatched,true);
  await delay(220);
  assert.equal((await tree()).elements[0].name,"Canvas clicked");
  await assert.rejects(request("displayClick",click));
  const scroll = await request("displayScreenshot", display);
  assert.deepEqual(await command("canvasPoint", 0), expected);
  await request("displayScroll", { ...point, frameId:scroll.frameId, delta:-120 });
  await delay(220);
  assert.equal((await tree()).elements[0].name,"Scrolled down");
  await request("endActivity");
  await assertNoOverlay("display end");
  console.log("PASS local-only display enumeration, capture, OCR, fixture click, scroll and no replay");
}
async function exercise(appId, size) {
  const strict = ["--require-ax", "--capture", "--expect-screen-denied"].some(
    (flag) => process.argv.includes(flag),
  );
  const requireWindow = [
    "--require-ax",
    "--display",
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
  assert.equal((await request("focus", { ...target, sessionControl:true })).active, true);
  await assertNoOverlay("focus");
  if (process.argv.includes("--display") && !process.argv.includes("--capture")) {
    await checkDisplay(target,tree);
    return;
  }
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
    await command("reset");
    await request("focus", { ...target, sessionControl:true });
    const focusedButton = await capture(size);
    assert.equal((await request("click", { ...target, frameId:focusedButton, sessionControl:true,
      x:Math.round(95 * scale), y:size[1] - Math.round(36 * scale) })).via, "process");
    await delay(200);
    assert.equal((await tree()).elements[0].name, "Applied");
    await command("settle");
    const screen = await request("readScreen", target);
    await assertNoOverlay("readScreen");
    assert.deepEqual([screen.width, screen.height], size);
    const label = screen.labels.find((item) => item.text === "LIVE");
    assert.ok(label, "The canvas label should be readable");
    const [x, y] = label.point;
    // A model may select the same window again in the next tool call.
    assert.equal((await request("getWindows", { appId }))[0].id, target.windowId);
    const canvasClick = () =>
      request("click", {
        ...target, x, y, frameId: screen.frameId, sessionControl: true,
      });
    assert.equal((await canvasClick()).via, "process");
    await assertNoOverlay("canvas click");
    assert.equal((await tree()).elements[0].name, "Canvas clicked");
    await assert.rejects(canvasClick(), { code: "stale_frame" });
    console.log("PASS local text, session-authorized PID click and canvas readback");
    const scroll = (frameId, delta) =>
      request("scroll", { ...target, x, y, frameId, delta, sessionControl: true });
    const original = await capture(size);
    await scroll(original, -240);
    await delay(180);
    assert.equal((await tree()).elements[0].name, "Scrolled down");
    await assert.rejects(scroll(original, -240), { code: "stale_frame" });
    await scroll(await capture(size), 120);
    await delay(180);
    assert.equal((await tree()).elements[0].name, "Scrolled up");
    console.log("PASS directed scrolling on canvas, both directions and consumed frame");
    const type = (text) => request("typeText", { ...target, text, sessionControl:true });
    const key = (key, modifiers = []) =>
      request("pressKey", { ...target, key, modifiers, sessionControl:true });
    await command("secure");
    await assert.rejects(type("blocked"), { code: "no_focus" });
    await assert.rejects(key("Enter"), { code: "no_focus" });
    await command("settle");
    await request("click", { ...target, frameId:await capture(size), sessionControl:true,
      x:Math.round(180*scale), y:size[1]-Math.round(122*scale) });
    await delay(180);
    await assert.rejects(key("unknown"), { code: "invalid_params" });
    await assert.rejects(key("a", ["unknown"]), { code: "invalid_params" });
    await assert.rejects(type("line\n"), { code: "invalid_params" });
    await type("热图 A🙂!");
    await delay(150);
    assert.deepEqual(await command("value"), ["热图 A🙂!"]);
    await key("Left", ["Shift"]);
    await key("Backspace");
    await delay(150);
    assert.deepEqual(await command("value"), ["热图 A🙂"]);
    await command("focus");
    await type("fixture-value");
    await key("ENTER");
    await delay(180);
    assert.equal((await tree()).elements[0].name, "Applied");
    console.log("PASS focused Unicode typing, modifier chord, Enter and secure exclusion");
    // Sample the actual helper panels from a separate process, including
    // periods without any native requests. Only the cursor panel may move.
    const active = { ...target, continuousActivity: true };
    const pointer = (panels) => panels.find((p) => p.Width === 136 && p.Height === 136);
    const ids = (panels) => panels.map((p) => p.id).sort();
    await command("settle");
    const plain = await request("screenshot", target);
    await request("tree", active);
    await delay(700);
    const initial = await overlays();
    assert.equal(initial.length, 3);
    assert.ok(pointer(initial));
    const visible = await request("screenshot", active);
    assert.ok(plain.data === visible.data, "Indicator leaked into a window screenshot");
    const reading = await request("readScreen", active);
    const live = reading.labels.find((l) => l.text === "LIVE");
    assert.ok(live);
    const moving = request("click", {
      ...active, frameId: reading.frameId, sessionControl: true,
      x: live.point[0], y: live.point[1],
    });
    await delay(120);
    const midway = await overlays();
    assert.equal((await moving).via, "process");
    const landed = await overlays();
    assert.deepEqual(ids(midway), ids(initial));
    assert.deepEqual(ids(landed), ids(initial));
    assert.notDeepEqual(pointer(landed), pointer(initial));
    assert.notDeepEqual(pointer(midway), pointer(initial));
    await request("readScreen", active);
    await request("tree", active);
    await delay(850);
    assert.deepEqual(pointer(await overlays()), pointer(landed));
    await request("endActivity");
    await assertNoOverlay("endActivity");
    await request("tree", active);
    await command("minimize");
    await delay(500);
    await assertNoOverlay("idle minimize");
    await command("restore");
    console.log("PASS continuous panels, PID motion, clean captures, retained position, end and idle minimize");
    if (process.argv.includes("--display")) await checkDisplay(target,tree);
    const beforeResize = await capture(size);
    await assertNoOverlay("screenshot");
    const resized = await command("resize");
    await assert.rejects(click(beforeResize));
    console.log("PASS pixel click title readback, replay, secure field, bounds and resize rejection");
    await capture(resized);
    // A large backing image should use the same wire pixels for OCR, PNG and
    // the canvas hit. A read of another app must not consume this frame.
    const wide = await command("wide");
    await command("reset");
    await command("settle");
    const preview = await request("screenshot", active);
    const png = Buffer.from(preview.data, "base64");
    assert.equal(preview.width, 1024);
    assert.equal(preview.height, Math.round(1024 * wide[1] / wide[0]));
    assert.equal(png.readUInt32BE(16), preview.width);
    assert.equal(png.readUInt32BE(20), preview.height);
    const scaled = await request("readScreen", active);
    assert.equal(scaled.width, preview.width);
    assert.equal(scaled.height, preview.height);
    const point = scaled.labels.find(l => l.text === "LIVE")?.point;
    assert.ok(point);
    const savedFixture = {fixture, lines};
    try {
      const other = await start();
      // User foreground switches must retire decorations without another
      // engine request. The fixture counts actual WindowServer panels.
      await command("settle");
      await delay(500);
      await assertNoOverlay("foreground change while idle");
      const [second] = await request("getWindows", { appId:other.appId });
      const next = {appId:other.appId, windowId:second.id, sessionControl:true};
      await request("focus", next);
      assert.ok((await request("readScreen", next)).active);
      const background = await request("readScreen", active);
      assert.equal(background.active, false);
      await assertNoOverlay("background read");
      await request("listApps", {continuousActivity:true});
      await request("getWindows", {appId:other.appId, continuousActivity:true});
      await assertNoOverlay("discovery after background read");
      const location = background.labels.find(l => l.text === "LIVE")?.point;
      assert.deepEqual(location, point);
      await request("click", { ...active, sessionControl:true,
        x:location[0], y:location[1], frameId:background.frameId });
      await delay(250);
      assert.equal((await tree()).elements[0].name, "Canvas clicked");
      assert.ok((await request("readScreen", active)).active);
    } finally {
      if (fixture !== savedFixture.fixture) await stop();
      ({fixture,lines}=savedFixture);
    }
    console.log("PASS scaled PNG, foreground loss, background reads without overlays, reactivation and canvas click");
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
  if (process.argv.includes("--capture")) {
    await request("tree", { ...target, continuousActivity: true });
    await delay(150);
    assert.equal((await overlays()).length, 3);
  }
  await command("close");
  if (process.argv.includes("--capture")) {
    await delay(550);
    await assertNoOverlay("idle close");
  }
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
