// This probe controls only a unique, temporary executable built from tests/Fixture.cs.
import { checkConsent } from "./check-consent.mjs";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { resolve, join } from "node:path";
import { rmSync, mkdirSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";

assert.equal(process.platform, "win32");
const out = resolve(process.argv[2] ?? "out");
mkdirSync(out, { recursive: true });
const name = "UmekoFixture-" + randomUUID();
const exe = join(out, name + ".exe");
execFileSync(
  join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"),
  [
    "/nologo",
    "/target:winexe",
    "/platform:x64",
    "/reference:System.Windows.Forms.dll",
    "/reference:System.Drawing.dll",
    "/out:" + exe,
    resolve("native/windows/tests/Fixture.cs"),
  ],
  { windowsHide: true },
);
const fixture = spawn(exe, ["--stall-on-apply"], { stdio: "ignore" });
const engine = spawn(process.execPath, ["dist/cli.js", "serve"], {
  stdio: ["pipe", "pipe", "inherit"],
  windowsHide: true,
});
let sequence = 0,
  grants = 0;
const replies = createInterface({ input: engine.stdout, crlfDelay: Infinity })[
  Symbol.asyncIterator
]();
function send(value) {
  engine.stdin.write(JSON.stringify(value) + "\n");
}
async function run(code, approve = true, timeoutMs) {
  const id = ++sequence;
  send({
    id,
    method: code ? "run" : "reset",
    params: code ? { code, timeoutMs } : {},
  });
  for (;;) {
    const { value, done } = await replies.next();
    assert.ok(!done, "engine exited");
    const msg = JSON.parse(value);
    if (msg.method === "approval") {
      assert.equal(msg.params.appId.toLowerCase(), exe.toLowerCase());
      assert.equal(msg.params.name, name);
      ++grants;
      send({
        method: "approvalResult",
        params: { requestId: msg.params.requestId, allowed: approve },
      });
      continue;
    }
    assert.equal(msg.id, id);
    if (msg.error) throw Error(msg.error.code + ": " + msg.error.message);
    return msg.result.content[0];
  }
}
const watchdog = setTimeout(() => engine.kill(), 40000);
try {
  const lookup =
    "const app=await cua.getApp(" +
    JSON.stringify(name) +
    "); const wins=await app.getWindows(); const win=wins.find(w=>w.title==='CUA target');inspect(win.title)";
  for (let i = 0; i < 50; i++) {
    const reply = await run(
      "inspect((await cua.listApps()).some(a=>a.name===" +
        JSON.stringify(name) +
        "))",
    );
    if (reply.text === "true") break;
    await sleep(100);
  }
  await checkConsent(exe);
  await assert.rejects(run(lookup, false), /denied/);
  await run();
  assert.equal((await run(lookup)).text, "CUA target");
  assert.equal((await run("inspect(await win.screenshot())")).type, "image");
  await run(
    'const editor=await win.find({name:"Public editor"});await editor.setValue("Umeko中文")',
  );
  await run('const apply=await win.find({name:"Apply"});await apply.invoke()');
  let observed;
  for (let i = 0; i < 20; i++) {
    observed = (await run("inspect((await app.getWindows()).map(w=>w.title))"))
      .text;
    if (observed.includes("Applied 1 Umeko中文")) break;
    await sleep(100);
  }
  assert.match(observed, /Applied 1 Umeko中文/);
  assert.equal(grants, 2);
  // Reacquire a current token. The disposable form pauses inside WM_PRINT.
  await run(
    'const blocked=(await app.getWindows()).find(w=>w.title==="Applied 1 Umeko中文")',
  );
  await assert.rejects(
    run("inspect(await blocked.screenshot())", true, 1500),
    /^Error: timeout:/,
  );
  assert.equal((await run("inspect(typeof blocked)")).text, "undefined");
  // GetWindowText can read a cross-process caption without the blocked UI
  // pumping messages. This proves we actually reached the fixture's handler.
  assert.equal(
    (await run(lookup.replace("CUA target", "CUA blocked"))).text,
    "CUA blocked",
  );
  assert.equal(grants, 3);
  console.log(
    "PASS stalled PrintWindow → script timeout → fresh consent and window bindings",
  );
  await run();
  assert.equal((await run("inspect(typeof win)")).text, "undefined");
  console.log(
    "PASS serve → consent/deny → QuickJS → WinForms screenshot + UIA → Chinese title readback → reset",
  );
} finally {
  clearTimeout(watchdog);
  engine.stdin.end();
  const engineExit =
    engine.exitCode === null && engine.signalCode === null
      ? once(engine, "exit")
      : undefined;
  const grace = setTimeout(() => engine.kill(), 2000);
  await engineExit;
  clearTimeout(grace);
  if (fixture.exitCode === null && fixture.signalCode === null) {
    const exit = once(fixture, "exit");
    fixture.kill();
    await exit;
  }
  rmSync(exe, { maxRetries: 4 });
}
