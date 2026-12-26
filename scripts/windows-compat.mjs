// A browser profile alone does not separate Windows path-based application grants.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

assert.equal(process.platform, "win32");
console.log(
  "SKIP Chrome: a fresh profile cannot guarantee a non-activating launch or a separate executable identity. No browser launched or granted.",
);
const out = resolve("out");
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, "qt-"));
const name = "UmekoQt-" + randomUUID();
const exe = join(dir, name + ".exe");
const monitor = join(dir, "BackgroundMonitor.exe");
const children = [];
function start(file, args = [], env = process.env) {
  const child = spawn(file, args, {
    windowsHide: true,
    stdio: ["pipe", "pipe", "inherit"],
    env,
  });
  children.push(child);
  return child;
}
function lines(child) {
  return createInterface({ input: child.stdout, crlfDelay: Infinity })[
    Symbol.asyncIterator
  ]();
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const done = once(child, "exit");
  child.stdin.end();
  const timer = setTimeout(() => child.kill(), 1500);
  try {
    await done;
  } finally {
    clearTimeout(timer);
  }
}

function prepare() {
  // Never authorize the shared python.exe. Use a private copy and an isolated
  // CPython module path, with no package installation or environment changes.
  const python = JSON.parse(
    execFileSync(
      "python",
      [
        "-I",
        "-B",
        "-c",
        "import sys,json,pathlib,PyQt6; print(json.dumps(dict(exe=sys.executable,paths=sys.path,dlls=[str(p) for p in pathlib.Path(sys.base_prefix).glob('*.dll') if p.name.lower().startswith(('python','vcruntime'))])))",
      ],
      { encoding: "utf8", windowsHide: true },
    ),
  );
  copyFileSync(python.exe, exe);
  for (const dll of python.dlls) copyFileSync(dll, join(dir, basename(dll)));
  writeFileSync(join(dir, name + "._pth"), python.paths.join("\n") + "\n");
  execFileSync(
    join(
      process.env.SystemRoot,
      "Microsoft.NET/Framework64/v4.0.30319/csc.exe",
    ),
    [
      "/nologo",
      "/platform:x64",
      "/target:exe",
      "/out:" + monitor,
      resolve("native/windows/tests/BackgroundMonitor.cs"),
    ],
    { windowsHide: true, stdio: "inherit" },
  );
}
async function test() {
  const sampler = start(monitor);
  const readings = lines(sampler);
  assert.equal((await readings.next()).value, "ready");
  const fixture = start(
    exe,
    ["-I", "-B", resolve("native/windows/tests/QtFixture.py"), name],
    { ...process.env, QT_QPA_PLATFORM: "windows" },
  );
  let engine;
  try {
    const ready = await lines(fixture).next();
    assert.ok(!ready.done, "Qt fixture did not confirm a background window");
    const proof = JSON.parse(ready.value);
    assert.equal(proof.pid, fixture.pid);
    assert.ok(Number.isSafeInteger(proof.hwnd) && proof.hwnd > 0);
    assert.equal(proof.title, name);
    assert.ok(
      proof.exe.toLowerCase() === exe.toLowerCase(),
      "wrong process image",
    );
    engine = start(process.execPath, ["dist/cli.js", "serve"]);
    const replies = lines(engine);
    let sequence = 0,
      grants = 0;
    const send = (msg) => engine.stdin.write(JSON.stringify(msg) + "\n");
    async function run(code) {
      assert.equal(fixture.exitCode, null);
      assert.equal(fixture.signalCode, null);
      const id = ++sequence;
      send({ id, method: "run", params: { code, timeoutMs: 8000 } });
      for (;;) {
        const reply = await replies.next();
        assert.ok(!reply.done, "serve exited");
        const msg = JSON.parse(reply.value);
        if (msg.method === "approval") {
          assert.equal(fixture.exitCode, null);
          assert.ok(
            msg.params.appId.toLowerCase() === exe.toLowerCase(),
            "unexpected approval",
          );
          assert.equal(msg.params.name, name);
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
    const path = JSON.stringify(exe.toLowerCase());
    await run(`const matches=(await cua.listApps()).filter(a=>a.id.toLowerCase()===${path});
      if(matches.length!==1) throw Error("Missing unique Qt process");
      const app=await cua.getApp(matches[0].id);
      const win=await app.getWindow();
      if(win.title!=="${name}") throw Error("Wrong Qt window")`);
    for (let i = 0; i < 20; i++) {
      if (
        (await run(
          'inspect((await win.tree()).elements.some(e=>e.name==="Qt editor"))',
        )) === "true"
      )
        break;
      await sleep(100);
    }
    await run(
      'await (await win.find({name:"Qt editor",role:"Edit"})).setValue("Background")',
    );
    await run(
      'await (await win.find({name:"Qt apply",role:"Button"})).invoke()',
    );
    for (let i = 0; i < 20; i++) {
      if (
        (await run(
          `inspect((await app.getWindow()).title==="${name} applied Background")`,
        )) === "true"
      ) {
        await run("const changed=await app.getWindow()");
        const option = 'await changed.find({name:"Qt option",role:"CheckBox"})';
        const item = 'await changed.find({name:"Second item",role:"ListItem"})';
        assert.equal(await run(`inspect((${option}).toggleState)`), "off");
        await run(`await (${option}).toggle()`);
        assert.equal(await run(`inspect((${option}).toggleState)`), "on");
        assert.equal(await run(`inspect((${item}).selected)`), "false");
        await run(`await (${item}).select()`);
        assert.equal(await run(`inspect((${item}).selected)`), "true");
        assert.equal(grants, 1);
        return;
      }
      await sleep(100);
    }
    throw Error("Qt title readback did not confirm UIA actions");
  } finally {
    await stop(engine);
    fixture.kill();
    await stop(fixture);
    sampler.stdin.end();
    const result = await readings.next();
    assert.ok(!result.done, "monitor exited");
    const stats = JSON.parse(result.value);
    console.log("Qt", stats);
    assert.ok(stats.samples > 1);
    assert.equal(stats.foregroundChanges, 0);
    assert.equal(stats.cursorChanges, 0);
  }
}
const watchdog = setTimeout(
  () => children.forEach((child) => child.kill()),
  40000,
);
try {
  prepare();
  await test();
  console.log(
    "PASS Qt serve UIA setValue, invoke, toggle and select with readback",
  );
} finally {
  clearTimeout(watchdog);
  await Promise.all(children.map(stop));
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
