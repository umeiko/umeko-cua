// Only the freshly compiled fixtures can receive a grant. No screen capture or input hooks.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

assert.equal(process.platform, "win32");
const framework = join(
  process.env.SystemRoot,
  "Microsoft.NET/Framework64/v4.0.30319",
);
const out = resolve("out");
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, "background-"));
function compile(name, refs = []) {
  const file = join(dir, name + ".exe");
  execFileSync(
    join(framework, "csc.exe"),
    [
      "/nologo",
      "/platform:x64",
      name === "BackgroundMonitor" ? "/target:exe" : "/target:winexe",
      ...refs.map((ref) => "/reference:" + ref + ".dll"),
      "/out:" + file,
      resolve("native/windows/tests", name + ".cs"),
    ],
    { windowsHide: true, stdio: "inherit" },
  );
  return file;
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const done = once(child, "exit");
  if (child.stdin) child.stdin.end();
  else child.kill();
  const timer = setTimeout(() => child.kill(), 2000);
  try {
    await done;
  } finally {
    clearTimeout(timer);
  }
}

function lines(proc) {
  return createInterface({ input: proc.stdout, crlfDelay: Infinity })[
    Symbol.asyncIterator
  ]();
}

async function probe(monitor, file, wpf) {
  const sampler = spawn(monitor, [], { windowsHide: true });
  const readings = lines(sampler);
  let engine, fixture, actionMonitor, actionReadings;
  const watchdog = setTimeout(() => {
    engine?.kill();
    fixture?.kill();
    sampler.kill();
    actionMonitor?.kill();
  }, 45000);
  try {
    assert.equal((await readings.next()).value, "ready");
    const flags =
      !wpf && process.argv.includes("--no-activate") ? ["--no-activate"] : [];
    fixture = spawn(file, flags, { stdio: "ignore" });
    engine = spawn(
      process.execPath,
      [
        process.argv.includes("--bundle")
          ? "out/check/dist/cli.js"
          : "dist/cli.js",
        "serve",
      ],
      {
        windowsHide: true,
        stdio: ["pipe", "pipe", "inherit"],
      },
    );
    const replies = lines(engine);
    let sequence = 0,
      grants = 0;
    const send = (msg) => engine.stdin.write(JSON.stringify(msg) + "\n");
    async function run(code) {
      const id = ++sequence;
      send({ id, method: "run", params: { code } });
      for (;;) {
        const reply = await replies.next();
        assert.ok(!reply.done, "serve exited");
        const msg = JSON.parse(reply.value);
        if (msg.method === "approval") {
          assert.ok(
            msg.params.appId.toLowerCase() === file.toLowerCase(),
            "unexpected approval",
          );
          assert.equal(fixture.exitCode, null);
          assert.equal(++grants, 1);
          send({
            method: "approvalResult",
            params: { requestId: msg.params.requestId, allowed: true },
          });
          continue;
        }
        assert.equal(msg.id, id);
        if (msg.error) throw Error(msg.error.code + ": " + msg.error.message);
        return msg.result.content[0].text;
      }
    }
    async function until(condition, description) {
      for (let n = 0; n < 40; n++) {
        if ((await run("inspect(" + condition + ")")) === "true") return;
        await sleep(80);
      }
      throw Error("Missing " + description);
    }
    const title = wpf ? "CUA WPF" : "CUA target";
    const editor = wpf ? "WPF editor" : "Public editor";
    const apply = wpf ? "WPF apply" : "Apply";
    const expected = (wpf ? "WPF applied " : "Applied 1 ") + "Background";
    const key = JSON.stringify(file.toLowerCase());
    await until(
      `(await cua.listApps()).some(a=>a.id.toLowerCase()===${key})`,
      "fixture",
    );
    await run(
      `const app = await cua.getApp((await cua.listApps()).find(a=>a.id.toLowerCase()===${key}).id)`,
    );
    await until(
      `(await app.getWindows()).some(w=>w.title==="${title}")`,
      "target",
    );
    await run(
      `const win=(await app.getWindows()).find(w=>w.title==="${title}")`,
    );
    // Separate fixture startup/teardown from the complete UIA operation.
    // Check the target PID as well as changes, so an already-active fixture fails.
    actionMonitor = spawn(monitor, [String(fixture.pid)], {
      windowsHide: true,
    });
    actionReadings = lines(actionMonitor);
    assert.equal((await actionReadings.next()).value, "ready");
    await until(
      `(await win.tree()).elements.some(e=>e.name==="${editor}")`,
      "editor",
    );
    await run(
      `await (await win.find({name:"${editor}"})).setValue("Background")`,
    );
    await run(`await (await win.find({name:"${apply}"})).invoke()`);
    await until(
      `(await app.getWindows()).some(w=>w.title==="${expected}")`,
      "applied title",
    );
    await run(
      `const target=(await app.getWindows()).find(w=>w.title==="${expected}")`,
    );
    const option = 'await target.find({name:"Fixture option",role:"CheckBox"})';
    const item = 'await target.find({name:"Second item",role:"ListItem"})';
    await until(`(${option}).toggleState==="off"`, "unchecked option");
    await run(`await (${option}).toggle()`);
    await until(`(${option}).toggleState==="on"`, "checked option");
    await until(`(${item}).selected===false`, "unselected item");
    await run(`await (${item}).select()`);
    await until(`(${item}).selected===true`, "selected item");
    assert.equal(grants, 1);
    await sleep(200);
    actionMonitor.stdin.end();
    const actionStats = JSON.parse((await actionReadings.next()).value);
    console.log(wpf ? "WPF UIA" : "WinForms UIA", actionStats);
    assert.ok(actionStats.samples > 1);
    assert.equal(actionStats.targetForeground, 0);
    assert.equal(actionStats.foregroundChanges, 0);
    assert.equal(actionStats.cursorChanges, 0);
  } finally {
    try {
      await stop(actionMonitor);
      await stop(engine);
      await stop(fixture);
      sampler.stdin.end();
      const result = await readings.next();
      assert.ok(!result.done, "sampler unavailable");
      const stats = JSON.parse(result.value);
      console.log(wpf ? "WPF" : "WinForms", stats);
      assert.ok(stats.samples > 1);
      assert.equal(stats.foregroundChanges, 0);
      assert.equal(stats.cursorChanges, 0);
    } finally {
      clearTimeout(watchdog);
      await stop(sampler);
    }
  }
  console.log("PASS UIA edit, apply, toggle and select with readback");
}

try {
  const monitor = compile("BackgroundMonitor");
  const forms = compile("Fixture", ["System.Windows.Forms", "System.Drawing"]);
  const wpf = compile("WpfFixture", [
    "System.Xaml",
    ...[
      "WindowsBase",
      "PresentationCore",
      "PresentationFramework",
      "UIAutomationTypes",
    ].map((name) => join(framework, "WPF", name)),
  ]);
  if (!process.argv.includes("--build-only")) {
    await probe(monitor, forms, false);
    await probe(monitor, wpf, true);
  }
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
}
