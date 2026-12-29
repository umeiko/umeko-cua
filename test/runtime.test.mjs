import assert from "node:assert/strict";
import test from "node:test";
import {
  CuaRuntime,
  CuaTimeoutError,
  sdkPlatform,
} from "../dist/runtime/index.js";

const apps = [
  { id: "editor", name: "Editor" },
  { id: "other", name: "Other" },
];
const windows = [{ id: "w1", title: "Document" }];
const image = {
  frameId: "f1",
  data: "iVBORw0KGgo=",
  mimeType: "image/png",
  width: 800,
  height: 600,
};
const target = { appId: "editor", windowId: "w1" };
const open =
  'const app = await cua.getApp("Editor"); const win = await app.getWindow()';

function setup(t, replies = {}, platform = "win32") {
  const calls = [];
  let snapshot = 0;
  const runtime = new CuaRuntime(async (method, params) => {
    calls.push([method, params]);
    if (replies[method]) return replies[method](params);
    if (method === "listApps") return apps;
    if (method === "getWindows") return windows;
    if (method === "screenshot") return image;
    if (method === "tree")
      return {
        snapshotId: "s" + ++snapshot,
        elements: [
          { id: "a", name: "Save", role: "Button" },
          { id: "b", name: "Text", role: "Edit" },
          { id: "c", name: "Cancel", role: "Button" },
        ],
      };
    return { dispatched: true };
  }, platform);
  t.after(() => runtime.dispose());
  return { run: runtime.run.bind(runtime), calls, runtime };
}

test("top-level await, lexical bindings, closures and handles persist across calls", async (t) => {
  const { run, calls } = setup(t);
  assert.deepEqual(
    await run(
      "const [first, {name}] = await cua.listApps(); let n = 0; function count(){ return ++n }",
    ),
    [],
  );
  await run(
    "const app = await cua.getApp(first.id); const [info] = await app.getWindows()",
  );
  await run("const win = await app.getWindow(info.id); n = 5");
  assert.deepEqual(await run("inspect(count(), n, name); inspect(win)"), [
    6,
    6,
    "Other",
    windows[0],
  ]);
  assert.deepEqual(calls, [
    ["listApps", {}],
    ["listApps", {}],
    ["getWindows", { appId: "editor" }],
  ]);
  await assert.rejects(run("win = null"), /read-only|constant/i);
  assert.deepEqual(await run("inspect(win.title)"), ["Document"]);
});

test("no fuzzy matches or automatic choice of ambiguous apps, windows or elements", async (t) => {
  const { run, calls } = setup(t, {
    listApps: () => [...apps, { id: "e2", name: "Editor" }],
    getWindows: () => [...windows, { id: "w2", title: "Other" }],
  });
  await assert.rejects(run('await cua.getApp("Ed")'), /not found/);
  await assert.rejects(run('await cua.getApp("Editor")'), /Ambiguous/);
  assert.ok(calls.every(([method]) => method === "listApps"));
  await run('const app = await cua.getApp("editor")');
  await assert.rejects(run("await app.getWindow()"), /Ambiguous/);
  await run('const win = await app.getWindow("w1")');
  await assert.rejects(run('await win.find({ role: "Button" })'), /Ambiguous/);
  await assert.rejects(
    run('await win.find({ label: "Save" })'),
    /name and\/or role/,
  );
  assert.deepEqual(
    await run('inspect((await win.findAll({role:"Button"})).map(e => e.name))'),
    [["Save", "Cancel"]],
  );
});

test("element actions retain originating snapshot and raw IDs use the latest read", async (t) => {
  const { run, calls } = setup(t);
  await run(open);
  await assert.rejects(run('await win.invoke("a")'), /tree/);
  await run('const button = await win.find({ name: "Save", role: "Button" })');
  await run(
    'const edit = await win.find({ name: "Text" }); await win.getAccessibilityTree()',
  );
  await run(
    'await button.click(); await button.invoke(); await edit.setValue("a")',
  );
  await run('await win.invoke("c"); await win.setValue("b", "文档")');
  assert.deepEqual(calls.slice(-5), [
    ["clickElement", { ...target, snapshotId: "s1", elementId: "a" }],
    ["invoke", { ...target, snapshotId: "s1", elementId: "a" }],
    ["setValue", { ...target, snapshotId: "s2", elementId: "b", value: "a" }],
    ["invoke", { ...target, snapshotId: "s3", elementId: "c" }],
    [
      "setValue",
      { ...target, snapshotId: "s3", elementId: "b", value: "文档" },
    ],
  ]);
});

test("screen capture, frame-relative input and keyboard actions", async (t) => {
  const { run, calls } = setup(t);
  await run(open);
  await run("await win.click([5, 6])");
  assert.deepEqual(calls.at(-1), ["click", { ...target, x: 5, y: 6 }]);
  assert.deepEqual(await run("inspect(await win.getScreenshot())"), [image]);
  await run("await win.click([5, 6]); await win.scroll([1, 2], -120)");
  await run(
    'await win.typeText("你好"); await win.pressKey("s", ["Control"]); await win.pressKey("Enter")',
  );
  assert.deepEqual(calls.slice(-6), [
    ["screenshot", target],
    ["click", { ...target, x: 5, y: 6, frameId: "f1" }],
    ["scroll", { ...target, x: 1, y: 2, frameId: "f1", delta: -120 }],
    ["typeText", { ...target, text: "你好" }],
    ["pressKey", { ...target, key: "s", modifiers: ["Control"] }],
    ["pressKey", { ...target, key: "Enter" }],
  ]);
});

test("permission rejection stops the action, preserving original host error and previous variables", async (t) => {
  const denied = Object.assign(new Error("Permission denied"), {
    code: "denied",
  });
  const { run, calls } = setup(t, {
    getWindows: () => {
      throw denied;
    },
  });
  await run('const app = await cua.getApp("Editor")');
  await assert.rejects(
    run('const win = await app.getWindow(); await win.typeText("hi")'),
    (e) => e === denied,
  );
  assert.deepEqual(
    calls.map(([m]) => m),
    ["listApps", "getWindows"],
  );
  assert.deepEqual(await run("inspect(app.id, typeof win)"), [
    "editor",
    "undefined",
  ]);
  assert.deepEqual(
    await run(
      "try { await app.getWindows() } catch (e) { inspect(e.message) }",
    ),
    ["Permission denied"],
  );
});

test("no Node APIs, external modules or state shared across runtimes", async (t) => {
  const { run } = setup(t);
  const other = setup(t);
  await run("const secret = 42");
  assert.deepEqual(
    await other.run(
      "inspect(typeof secret, typeof process, typeof require, typeof fetch, typeof Buffer, typeof request)",
    ),
    Array(6).fill("undefined"),
  );
  await assert.rejects(run('await import("node:fs")'), /module/);
  await assert.rejects(run('import fs from "node:fs"'), /import/);
  await assert.rejects(
    run('({}).constructor.constructor("return process")()'),
    /process/,
  );
});

test("busy loops, endless promise jobs and unresolved promises time out, then runtime is reusable", async (t) => {
  const { run } = setup(t);
  await run("let old = 1");
  for (const script of [
    "for (;;) {}",
    "while(true) await 1",
    "await new Promise(() => {})",
  ]) {
    await assert.rejects(run(script, { timeoutMs: 35 }), CuaTimeoutError);
    assert.deepEqual(await run("inspect(typeof old, 2+2)"), ["undefined", 4]);
  }
});

test("abort cleans up pending requests, late replies cannot trigger additional dispatch", async (t) => {
  const busy = Promise.withResolvers(),
    native = Promise.withResolvers();
  const { run, calls } = setup(t, {
    listApps: () => {
      busy.resolve();
      return native.promise;
    },
  });
  const controller = new AbortController();
  const pending = run(open, { signal: controller.signal });
  await busy.promise;
  await assert.rejects(run("inspect(1)"), /already running/);
  controller.abort();
  await assert.rejects(pending, /abort|cancel/i);
  native.resolve(apps);
  assert.deepEqual(await run("inspect(7)"), [7]);
  assert.deepEqual(calls, [["listApps", {}]]);
});

test("unawaited calls are discarded and dispose stops in-flight work", async (t) => {
  const busy = Promise.withResolvers();
  const { run, calls, runtime } = setup(t, {
    listApps: () => {
      busy.resolve();
      return new Promise(() => {});
    },
  });
  await assert.rejects(run("cua.listApps()"), /Await all/);
  assert.equal(calls.length, 0);
  const pending = run("await cua.listApps()");
  await busy.promise;
  runtime.dispose();
  await assert.rejects(pending, /disposed/);
  await assert.rejects(run("inspect(1)"), /disposed/);
});

test("large source, request, output and native responses are bounded", async (t) => {
  const { run } = setup(t, { listApps: () => "x".repeat(16 * 1024 * 1024) });
  await assert.rejects(run(" ".repeat(100001)), /100000/);
  await assert.rejects(run("inspect(...Array(513))"), /512/);
  await assert.rejects(
    run("new ArrayBuffer(150 * 1024 * 1024)"),
    /out of memory/i,
  );
  await assert.rejects(run("await cua.listApps()"), /response too large/);
  await assert.rejects(
    run("for(let i=0; i<129; i++) cua.listApps()"),
    /request limit/,
  );
  assert.deepEqual(await run("inspect(1)"), [1]);
});

test("large screenshot can be inspected, followed by another action and clean disposal", async (t) => {
  const data = "A".repeat(8 * 1024 * 1024);
  const { run } = setup(t, { screenshot: () => ({ ...image, data }) });
  await run(open);
  const [capture] = await run("inspect(await win.screenshot())");
  assert.equal(capture.data.length, data.length);
  assert.deepEqual(await run("inspect(await win.click([0, 0]))"), [
    { dispatched: true },
  ]);
});

test("a stalled native action times out without dispatching a queued action", async (t) => {
  const { run, calls } = setup(t, { listApps: () => new Promise(() => {}) });
  await run("inspect(0)");
  await assert.rejects(
    run("await Promise.all([cua.listApps(), cua.listApps()])", {
      timeoutMs: 50,
    }),
    CuaTimeoutError,
  );
  assert.deepEqual(calls, [["listApps", {}]]);
  assert.deepEqual(await run("inspect(1)"), [1]);
});

test("Windows control actions use the exact snapshot and never synthesize a click", async (t) => {
  const { run, calls } = setup(t);
  await run(open);
  await assert.rejects(run('await win.toggle("a")'), /tree/);
  await run(
    'const item=await win.find({name:"Save"}); await item.toggle(); await win.tree(); await win.select("b"); await win.tree(); await win.toggle("a"); await (await win.find({name:"Text"})).select()',
  );
  assert.deepEqual(
    calls.filter(
      ([method]) => !["listApps", "getWindows", "tree"].includes(method),
    ),
    [
      ["toggle", { ...target, snapshotId: "s1", elementId: "a" }],
      ["select", { ...target, snapshotId: "s2", elementId: "b" }],
      ["toggle", { ...target, snapshotId: "s3", elementId: "a" }],
      ["select", { ...target, snapshotId: "s4", elementId: "b" }],
    ],
  );
});

test("window and element methods reflect backend support", async (t) => {
  for (const [platform, supported, absent] of [
    [
      sdkPlatform("darwin", {}, "25.1"),
      ["scroll", "pressKey", "typeText", "readScreen"],
      ["toggle", "select"],
    ],
    [
      sdkPlatform("darwin", {}, "22.0"),
      ["typeText", "pressKey"],
      ["scroll", "click", "screenshot", "readScreen"],
    ],
    [
      sdkPlatform("linux", { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" }),
      ["typeText"],
      ["click", "scroll", "pressKey", "readScreen"],
    ],
    [
      sdkPlatform("linux", { DISPLAY: ":1" }),
      ["click", "scroll", "pressKey"],
      ["toggle", "select", "readScreen"],
    ],
    [
      sdkPlatform("win32"),
      ["toggle", "select", "pressKey", "readScreen", "clickText", "zoom"],
      [],
    ],
  ]) {
    const { run } = setup(t, {}, platform);
    const [methods, controls] = await run(
      open +
        '; inspect(Object.keys(win),Object.keys(await win.find({name:"Save"})))',
    );
    for (const name of supported)
      assert.ok(methods.includes(name), platform + " " + name);
    for (const name of absent)
      assert.ok(!methods.includes(name), platform + " " + name);
    assert.equal(controls.includes("toggle"), platform === "win32");
    assert.equal(controls.includes("select"), platform === "win32");
  }
});

test("console.log in an app discovery loop returns bounded inspect output", async (t) => {
  const { run } = setup(t, {}, "darwin");
  assert.deepEqual(
    await run(`
    for (const name of ["Editor","Other"]) {
      const app = await cua.getApp(name);
      console.log(name, JSON.stringify(await app.getWindows()));
    }
  `),
    ["Editor", JSON.stringify(windows), "Other", JSON.stringify(windows)],
  );
  await assert.rejects(run("console.log(...Array(513))"), /512/);
  assert.deepEqual(await run('console.error("diagnostic", {ok:true})'), [
    "diagnostic",
    { ok: true },
  ]);
});

test("image accepts an inspected screenshot and a PNG data URL without fetching sources", async (t) => {
  const { run, calls } = setup(t, {}, "darwin");
  await run(open);
  const result = await run(
    'const shot=await win.screenshot();image(shot);image("data:"+shot.mimeType+";base64,"+shot.data)',
  );
  assert.deepEqual(result, [
    image,
    { mimeType: image.mimeType, data: image.data },
  ]);
  await assert.rejects(
    run('image("https://invalid.test/example.png")'),
    /PNG data URL/,
  );
  assert.deepEqual(
    calls.map(([name]) => name),
    ["listApps", "getWindows", "screenshot"],
  );
});

test("Windows crop and captured click survive handle reselection across cells", async t => {
  const {run, calls} = setup(t);
  await run(open);
  await run("await win.screenshot({region:{x:2,y:4,width:30,height:40}})");
  const result = await run('return await (await (await cua.getApp("Editor")).getWindow("w1")).click([6,7],{thenCapture:true})');
  assert.deepEqual(result,[image]);
  assert.deepEqual(calls.find(([name]) => name === "screenshot")[1].region,{x:2,y:4,width:30,height:40});
  assert.deepEqual(calls.slice(-3).map(c => c[0]), ["click","wait","screenshot"]);
  assert.equal(calls.at(-3)[1].frameId, "f1");
  assert.deepEqual(await run("return 4 + 5"), [9]);
});
