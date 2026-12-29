import { test } from "node:test";
import assert from "node:assert/strict";
import { Session } from "../dist/session.js";
import { validate } from "../dist/protocol.js";

function fixture(t, platform = "darwin", point = null) {
  const calls = [];
  let next = 0;
  const session = new Session(
    async () => "session",
    () => ({
      async request(method, params) {
        calls.push([method, params]);
        if (method === "listApps") return [{ id: "a", name: "App" }];
        if (method === "getWindows") return [{ id: "w", title: "Window" }];
        if (method === "screenshot") return { frameId: "window" };
        if (method === "listDisplays")
          return [
            {
              id: "2",
              name: "Secondary",
              primary: false,
              width: 900,
              height: 1024,
            },
            { id: "1", name: "Main", primary: true, width: 1024, height: 768,
              ...(platform === "win32" ? { pixelWidth: 2048, pixelHeight: 1536 } : {}) },
          ];
        if (method === "displayScreenshot" || method === "displayReadScreen") {
          const result = {
            displayId: params.displayId,
            frameId: "f" + ++next,
            width: 1024,
            height: 768,
          };
          if (platform === "win32") Object.assign(result, {foreground:"SearchHost",foregroundTitle:"Test private title"});
          if (params.taskbar)
            return { ...result, buttons:[{kind:"search", name:"Search", point:[777,22]}] };
          if (method === "displayReadScreen")
            return { ...result, labels: [{ text: "A B", point: [52, 300] }] };
          return { ...result, mimeType: "image/png", data: "iVBORw0KGgo=" };
        }
        if (method === "displayTypeText" && platform === "win32")
          return {dispatched:true,queryVerified:params.text === "Fixture"};
        if (point && (method === "click" || method === "displayClick")) return point;
        if (method === "endActivity") return { ended: true };
        return { dispatched: true };
      },
      close() {
        calls.push(["close", {}]);
      },
    }),
    platform,
  );
  t.after(() => session.reset());
  return {
    calls,
    session,
    run: (code, grant = true, desktop = true) =>
      session.run({ code }, undefined, desktop, grant),
  };
}

test("MCP, older desktop, AX-only and Wayland sessions have no display methods", async (t) => {
  for (const [platform, grant, desktop] of [
    ["darwin", false, false],
    ["darwin", true, false],
    ["darwin", false, true],
    ["mac-ax", true, true],
    ["linux", true, true],
    ["win32", true, false],
    ["x11", false, true],
  ]) {
    const { calls, run } = fixture(t, platform);
    const output = await run(
      "inspect(typeof cua.getDisplay,typeof cua.listDisplays)",
      grant,
      desktop,
    );
    assert.deepEqual(
      output.content.map((c) => c.text),
      ["undefined", "undefined"],
    );
    assert.equal(calls.length, 0);
  }
});
test("screen access is a host decision for every run, never a guest flag", async (t) => {
  const { calls, session, run } = fixture(t);
  for (const [operation, params] of [
    ["listDisplays", {}],
    ["displayReadScreen", { displayId: "1" }],
    ["displayClick", { displayId: "1", frameId: "f", x: 1, y: 2 }],
  ]) {
    assert.throws(
      () => validate(operation, { ...params, screenControl: true }),
      { code: "invalid_params" },
    );
  }
  await assert.rejects(
    session.run(
      { code: "await cua.listDisplays()", screenControl: true },
      undefined,
      true,
    ),
    { code: "invalid_params" },
  );
  await run("const d=await cua.getDisplay();await d.screenshot()");
  await assert.rejects(run("await d.click([41,42])", false), {
    code: "denied",
  });
  await assert.rejects(run("await d.click([41,42])"), { code: "stale_frame" });
  assert.equal(calls.length, 2);
  session.reset();
  assert.equal(
    (await run("inspect(typeof cua.getDisplay)", false)).content[0].text,
    "undefined",
  );
});
test("display selection and input use the latest single-use frame in wire pixels", async (t) => {
  const { calls, run } = fixture(t);
  const out = await run(
    "let d=await cua.getDisplay();inspect(await d.screenshot())",
  );
  assert.equal(out.content[1].type, "image");
  assert.deepEqual(JSON.parse(out.content[0].text), {
    width: 1024,
    height: 768,
    displayId: "1",
  });
  await assert.rejects(run("await d.click([0.2,0.8])"), /integer/);
  await run('const side=await cua.getDisplay("2");await side.readScreen()');
  await run('await (await cua.getDisplay("2")).clickText("AB")');
  assert.deepEqual(calls.at(-1), [
    "displayClick",
    {
      displayId: "2",
      x: 52,
      y: 300,
      frameId: "f2",
      continuousActivity: true,
      screenControl: true,
    },
  ]);
  await assert.rejects(run("await side.click([52,300])"), {
    code: "stale_frame",
  });
  await run("await side.screenshot(); await side.scroll([8,12],-200)");
  assert.equal(calls.at(-1)[0], "displayScroll");
  assert.equal(calls.at(-1)[1].delta, -200);
  await run("await d.screenshot(); await side.screenshot()");
  await assert.rejects(run("await d.click([41,42])"), { code: "stale_frame" });
  await assert.rejects(run('await cua.getDisplay("999")'), /not found/);
  assert.equal(calls.filter(([name]) => name === "displayClick").length, 1);
});
test("window and screen actions invalidate each other and the helper closes at turn end", async (t) => {
  const { calls, session, run } = fixture(t);
  await run(
    "let d=await cua.getDisplay();let w=await cua.getWindow('App');await d.screenshot();await w.focus()",
  );
  await assert.rejects(run("await d.click([12,34])"), { code: "stale_frame" });
  await run("await w.screenshot();await d.screenshot();await d.click([12,34])");
  await assert.rejects(run("await w.click([10,10])"), { code: "stale_frame" });
  await run("await d.screenshot()");
  await session.endActivity();
  assert.equal(calls.at(-1)[0], "close");
  await assert.rejects(run("await d.click([12,34])"), {
    code: "stale_display",
  });
  await run("d=await cua.getDisplay();await d.screenshot()");
});

test("display dimensions need one enumeration and no screen capture", async (t) => {
  const { run, calls } = fixture(t);
  const r = await run(
    "inspect((await cua.listDisplays()).map(d=>d.screenshotSize))",
  );
  assert.deepEqual(JSON.parse(r.content[0].text), [
    { width: 900, height: 1024 },
    { width: 1024, height: 768 },
  ]);
  assert.deepEqual(
    calls.map(([method]) => method),
    ["listDisplays"],
  );
});

test("x11 binds foreground keyboard and pointer to one authorized frame", async (t) => {
  const { run, calls, session } = fixture(t, "x11");
  const out = await run(
    "const d=await cua.getDisplay(); inspect(typeof d.readScreen); await d.screenshot(); await d.typeText('中文')",
  );
  assert.equal(out.content[0].text, "undefined");
  assert.equal(calls.at(-1)[0], "displayTypeText");
  await assert.rejects(run("await d.pressKey('a',['Control'])"), {
    code: "stale_frame",
  });
  await run("await d.screenshot(); await d.pressKey('a',['Control'])");
  assert.equal(calls.at(-1)[0], "displayPressKey");
  await run(
    "await d.screenshot(); await d.click([20,20]); await d.screenshot()",
  );
  await session.endActivity();
  await assert.rejects(run("await d.click([20,20])"), {
    code: "stale_frame",
  });
  await assert.rejects(run("await d.screenshot()", false), {
    code: "denied",
  });
});

test("Windows display and window input work sequentially without screenshots", async (t) => {
  const { calls, run } = fixture(t, "win32");
  const size = await run(
    "const d=await cua.getDisplay(); inspect([d.pixelWidth,d.pixelHeight,d.screenshotSize])",
  );
  assert.deepEqual(JSON.parse(size.content[0].text), [
    2048,
    1536,
    { width: 1024, height: 768 },
  ]);
  await run('const w=await cua.getWindow("App")');
  const steps = (
    target,
  ) => `await ${target}.click([1165,562]); await ${target}.scroll([9,10],120);
    await ${target}.typeText("example"); await ${target}.pressKey("Control+Home")`;
  calls.length = 0;
  await run(steps("d"));
  await run(steps("w"));
  assert.deepEqual(
    calls.map(([m]) => m),
    [
      "displayClick",
      "displayScroll",
      "displayTypeText",
      "displayPressKey",
      "click",
      "scroll",
      "typeText",
      "pressKey",
    ],
  );
  for (const [method, params] of calls) {
    assert.equal("frameId" in params, false);
    assert.equal(params.screenControl, true);
    if (method.endsWith("ressKey")) {
      assert.equal(params.key, "Home");
      assert.deepEqual(params.modifiers, ["Control"]);
    }
  }
  calls.length = 0;
  await assert.rejects(run("await d.click([5,6])", false), { code: "denied" });
  await run(steps("w"), false);
  assert.equal(calls.length, 4);
  for (const [, params] of calls)
    assert.equal("screenControl" in params, false);
  assert.throws(
    () =>
      validate("click", {
        appId: "a",
        windowId: "w",
        x: 5,
        y: 6,
        screenControl: true,
      }),
    { code: "invalid_params" },
  );
});

test("Windows retains each display and window mapping across inputs with per-call raw override", async (t) => {
  const { calls, run, session } = fixture(t, "win32");
  await run(
    'const d=await cua.getDisplay(); const w=await cua.getWindow("App"); const crop={x:45,y:20,width:140,height:90}; await d.screenshot(crop); await w.screenshot(crop)',
  );
  await run(
    'const other=await cua.getDisplay("2"); await other.screenshot(); await d.click([7,8]); await w.typeText("abc"); await w.scroll([5,6],120)',
  );
  await run(
    "await d.click({x:4,y:5,raw:true}); await w.scroll({x:4,y:5,raw:true},-120); await (await cua.getDisplay()).scroll([7,8],120); await w.click([9,10]); await other.click([20,30])",
  );
  const pointers = calls.filter(([m]) =>
    ["displayClick", "displayScroll", "click", "scroll"].includes(m),
  );
  assert.deepEqual(
    pointers.map(([, p]) => p.frameId),
    ["f1", "window", undefined, undefined, "f1", "window", "f2"],
  );
  await session.endActivity();
  await run(
    "await d.click([1,2]); await other.click([2,3]); await w.click([4,5])",
  );
  assert.deepEqual(
    calls.slice(-3).map(([, p]) => p.frameId),
    [undefined, undefined, "window"],
  );
  await run("await d.screenshot(crop); await d.click([7,8])");
  assert.equal(calls.at(-1)[1].frameId, "f3");
});

test("Windows taskbar and crop share the display grant and reusable mapping", async t => {
  const { calls, run } = fixture(t, "win32");
  await run("const d=await cua.getDisplay();const bar=await d.taskbar()");
  assert.equal(calls.at(-1)[1].taskbar, true);
  await run("await d.click(bar[0].point)");
  assert.equal(calls.at(-1)[1].x, 777);
  await run("await d.click(bar[0].point)");
  assert.equal(calls.at(-1)[1].frameId, "f1");
  const region = {x:5,y:2,width:400,height:90};
  await run("await d.screenshot({region:"+JSON.stringify(region)+"})");
  assert.deepEqual(calls.at(-1)[1].region, region);
  await assert.rejects(run("await d.screenshot({x:0,y:0,width:0,height:1})"), {code:"invalid_params"});
  await assert.rejects(run("await d.taskbar()", false), {code:"denied"});
  assert.throws(() => validate("displayScreenshot",{displayId:"1",region,taskbar:true}), {code:"invalid_params"});
  const other = fixture(t, "darwin");
  assert.equal((await other.run("inspect(typeof (await cua.getDisplay()).taskbar)")).content[0].text,"undefined");
});

test("Windows Search exposes readback without a title or image in ordinary status checks", async t => {
  const { run, calls } = fixture(t, "win32");
  const shot = await run("let s=await cua.getDisplay();inspect(await s.screenshot())");
  const meta = JSON.parse(shot.content[0].text);
  assert.equal(meta.foreground,"SearchHost");
  assert.equal("foregroundTitle" in meta,false);
  const typed = await run("inspect(await s.typeText('Fixture'))");
  assert.deepEqual(JSON.parse(typed.content[0].text),{dispatched:true,queryVerified:true});
  const status = await run("let v=await s.screenshot();inspect(v.foregroundTitle.includes('private'))");
  assert.deepEqual(status.content,[{type:"text",text:"true"}]);
  assert.equal(calls.filter(([m])=>m==="displayTypeText").length,1);
});

test("corrected pointer reports the actual point once, even after a capture",async t=>{
  const point={dispatched:true,snapped:true,x:22,y:30};
  const {run}=fixture(t,"win32",point);
  const result=await run("let s=await cua.getDisplay(); await s.screenshot(); await s.click([17,30])");
  assert.deepEqual(JSON.parse(result.content[0].text),point);
  assert.equal((await run("await s.screenshot();inspect(await s.click([17,30]))")).content.length,1);
  const w=await run('let w=await cua.getWindow("App"); await w.screenshot(); inspect(await w.click([17,30],{thenCapture:true}))');
  assert.deepEqual(JSON.parse(w.content.at(-1).text),point);
  assert.equal((await run("inspect(1)")).content.length,1);
});
