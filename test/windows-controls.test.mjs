import assert from "node:assert/strict";
import test from "node:test";
import { CuaRuntime } from "../dist/runtime/index.js";
import { Session } from "../dist/session.js";
import { CuaError, validate } from "../dist/protocol.js";

const open = 'const win = await cua.getWindow("Editor")';
const target = { appId: "editor", windowId: "w1" };
const png = {
  mimeType: "image/png",
  data: "iVBORw0KGgo=",
  width: 300,
  height: 200,
  active: true,
};
const id = "uia:3ecf0d23d5944691987ea0aebc9507f8:9";
const dispatched = { dispatched: true, verification: "dialog_closed" };

function fixture(
  t,
  { session = false, other = false, closed = false, screen = false } = {},
) {
  const calls = [];
  let n = 0;
  async function request(method, args) {
    calls.push([method, args]);
    switch (method) {
      case "listApps":
        return [{ id: target.appId, name: "Editor" }];
      case "getWindows":
        return [
          { id: "w1", title: "Document" },
          ...(other ? [{ id: "w2", title: "Draft" }] : []),
        ];
      case "tree":
        return {
          snapshotId: "s" + ++n,
          elements: [{ id, name: "Save", role: "Button" }],
        };
      case "readScreen":
        return {
          ...png,
          snapshotId: "s" + ++n,
          frameId: "f" + n,
          popup: true,
          popupTitle: "Confirm",
          labels: ["Cancel", "Cancel", "保 存"].map((text, i) => ({
            number: i + 1,
            id: i === 2 ? id : "button-" + i,
            text,
            role: "Button",
            point: [20 * i, 30],
          })),
        };
      case "screenshot":
        if (closed) throw new CuaError("stale_window", "Window disappeared");
        return { ...png, frameId: "f" + ++n };
      case "wait":
        return null;
      case "pressKey":
      case "click":
      case "clickElement":
        return dispatched;
      default:
        throw Error("Unexpected request " + method);
    }
  }
  if (session) {
    const host = new Session(
      async () => "session",
      () => ({ request, close() {} }),
      "win32",
    );
    t.after(() => host.reset());
    return {
      calls,
      run: (code) => host.run({ code }, undefined, screen, screen),
    };
  }
  const runtime = new CuaRuntime(request, "win32");
  t.after(() => runtime.dispose());
  return { calls, run: (code) => runtime.run(code) };
}

const click = (n) => [
  "clickElement",
  { ...target, snapshotId: "s" + n, elementId: id },
];

test("Windows accepts a tree ID, tree item or find handle without taking a screenshot", async (t) => {
  const { run, calls } = fixture(t);
  await run(open);
  await assert.rejects(
    run('await win.click("unknown")'),
    /win\.tree\(\).*readScreen/,
  );
  await assert.rejects(run("await win.click(3)"), /readScreen/);
  await run("const row=(await win.tree()).elements[0]");
  assert.deepEqual(await run("inspect(await win.click(row.id))"), [dispatched]);
  await run("await win.click((await win.tree()).elements[0])");
  await run('await win.click(await win.find({name:"Save"}))');
  await run('await (await win.find({name:"Save"})).click()');
  assert.deepEqual(
    calls.slice(2),
    [1, 2, 3, 4].flatMap((n) => [["tree", target], click(n)]),
  );
});

test("numbered Windows reads persist across cells, with exact text and private IDs", async (t) => {
  const { run, calls } = fixture(t);
  await run(open);
  const [shot] = await run("const shot=await win.readScreen(); image(shot)");
  assert.equal(shot.snapshotId, "s1");
  assert.equal(shot.frameId, "f1");
  assert.equal(shot.popupTitle, "Confirm");
  assert.equal(shot.labels[2].id, id);
  await run(
    'shot.labels[2].id="changed"; await (await cua.getWindow("Editor")).click(3)',
  );
  assert.deepEqual(calls.at(-1), click(1));
  await assert.rejects(run("await win.click(3)"), /readScreen/);
  await run("await win.screenshot({labels:true})");
  assert.deepEqual(calls.at(-1), ["readScreen", target]);
  await assert.rejects(run("await win.click(4)"), /numbered control not found/);
  await assert.rejects(run('await win.clickText("Cancel")'), /Ambiguous/);
  await assert.rejects(run('await win.clickText("存")'), /not found/);
  await run('await win.clickText("保存")');
  assert.deepEqual(calls.at(-1), click(2));
});

test("zoom uses local image coordinates and rejects invalid scale before dispatch", async (t) => {
  const { run, calls } = fixture(t);
  const region = { x: 140, y: 56, width: 150, height: 100 };
  await run(open + "; const region=" + JSON.stringify(region));
  for (const scale of [0, 0.8, 4.1, 5])
    await assert.rejects(run("await win.zoom(region," + scale + ")"), /scale/);
  await run("await win.zoom(region); await win.click([7,9])");
  await run(
    "await win.readScreen({region,scale:4}); await win.click({x:8,y:10})",
  );
  assert.deepEqual(calls.slice(2), [
    ["readScreen", { ...target, region, scale: 2 }],
    ["click", { ...target, frameId: "f1", x: 7, y: 9 }],
    ["readScreen", { ...target, region, scale: 4 }],
    ["click", { ...target, frameId: "f2", x: 8, y: 10 }],
  ]);
});

test("clicking a saved label retains its originating snapshot and honors thenCapture", async (t) => {
  const { run, calls } = fixture(t);
  await run(open + "; const label=(await win.readScreen()).labels[2]");
  const [shot] = await run(
    "inspect(await win.click(label,{thenCapture:true}))",
  );
  assert.equal(shot.frameId, "f2");
  assert.deepEqual(calls.slice(-3), [
    click(1),
    ["wait", { ms: 180 }],
    ["screenshot", target],
  ]);
  await assert.rejects(run("await win.click(3)"), /readScreen/);
});

test("the model sees a compact legend and click verification even when only an image is inspected", async (t) => {
  const { run } = fixture(t, { session: true });
  const { content } = await run(open + "; image(await win.readScreen())");
  assert.equal(content[1].type, "image");
  const info = JSON.parse(content[0].text);
  assert.equal(info.popupTitle, "Confirm");
  assert.deepEqual(info.labels[2], {
    number: 3,
    role: "Button",
    text: "保 存",
  });
  const after = await run("image(await win.click(3,{thenCapture:true}))");
  assert.equal(after.content[0].type, "image");
  assert.deepEqual(JSON.parse(after.content[1].text), dispatched);
});

test("a stale label never dispatches against a reused number or ID", async (t) => {
  const { run, calls } = fixture(t, { session: true });
  await run(open + "; const old=(await win.readScreen()).labels[2]");
  await run("await win.readScreen()");
  await assert.rejects(run("await win.click(old)"), { code: "stale_snapshot" });
  assert.equal(calls.at(-1)[0], "readScreen");
  await run("await win.readScreen(); await win.click(3)");
  assert.deepEqual(calls.at(-1), click(3));
  await run("await win.click([6,7])");
  assert.deepEqual(calls.at(-1), ["click", { ...target, x: 6, y: 7, frameId: "f3" }]);
  assert.equal(calls.filter(([m]) => m === "clickElement").length, 1);
});

test("Windows never transfers a control object between different windows", async (t) => {
  const { run, calls } = fixture(t, { other: true });
  await run(
    'const [a,b]=await (await cua.getApp("Editor")).getWindows(); const saved=(await a.tree()).elements[0]; await b.tree()',
  );
  await assert.rejects(run("await b.click(saved)"), /another window/);
  assert.equal(calls.at(-1)[0], "tree");
});

test("an intervening tree read keeps the original numbered frame, never a new ordinal", async (t) => {
  const { run, calls } = fixture(t, { session: true });
  await run(open + "; await win.readScreen(); await win.tree()");
  await run("await win.click(3)");
  assert.deepEqual(calls.at(-1), click(1));
  await assert.rejects(run("await win.click(3)"), /readScreen/);
  await run("await win.readScreen(); await win.tree(); await win.screenshot()");
  await assert.rejects(run("await win.click(3)"), /readScreen/);
  assert.equal(calls.filter(([method]) => method === "clickElement").length, 1);
});

test("a later failed capture retains the original error and the earlier click receipt", async (t) => {
  const { run, calls } = fixture(t, { session: true, closed: true });
  await run(open + "; await win.readScreen()");
  await assert.rejects(run('await win.click("3"); await win.screenshot()'), {
    code: "stale_window",
    message: /Earlier click dispatched.*dialog_closed.*Window disappeared/,
  });
  assert.equal(calls.filter(([m]) => m === "clickElement").length, 1);
  await assert.rejects(run("await win.screenshot()"), {
    message: "Window disappeared",
  });
});

test("desktop authority only comes from the host, never a click argument", async (t) => {
  for (const screen of [false, true]) {
    const { run, calls } = fixture(t, { session: true, screen });
    await run(
      open +
        "; await win.readScreen(); await win.click({number:3,screenControl:true})",
    );
    for (const [method, params] of calls.slice(-2)) {
      assert.equal(params.screenControl, screen || undefined);
      assert.throws(
        () => validate(method, { ...params, screenControl: true }),
        { code: "invalid_params" },
      );
    }
  }
});

test("window shorthand uses the same zoom, keyboard and tree contracts", async (t) => {
  const { run, calls } = fixture(t);
  const [tree, list] = await run(
    open +
      '; const tree=await win.tree();inspect(tree,tree.filter(x=>x.text==="Save").map(x=>x.name))',
  );
  assert.deepEqual(list, ["Save"]);
  assert.equal("text" in tree.elements[0], false);
  await run(
    'await win.getZoom({x:0,y:0,width:150,height:50}); await win.pressKey("Right"); await win.pressKey("Control+Home")',
  );
  assert.deepEqual(calls.slice(-3), [
    [
      "readScreen",
      { ...target, region: { x: 0, y: 0, width: 150, height: 50 }, scale: 2 },
    ],
    ["pressKey", { ...target, key: "ArrowRight" }],
    ["pressKey", { ...target, key: "Home", modifiers: ["Control"] }],
  ]);
});

test("fractional zoom selects the next native level and Return sends a single Enter", async (t) => {
  const { run, calls } = fixture(t);
  const region = { x: 25, y: 100, width: 1300, height: 350 };
  await run(
    open +
      "; await win.zoom(" +
      JSON.stringify(region) +
      ",1.4); await win.pressKey('Return')",
  );
  assert.deepEqual(calls.slice(2), [
    ["readScreen", { ...target, region, scale: 2 }],
    ["pressKey", { ...target, key: "Enter" }],
  ]);
});
