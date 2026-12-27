import { test } from "node:test";
import assert from "node:assert/strict";
import { Session } from "../dist/session.js";
import { validate } from "../dist/protocol.js";

function fixture(t, platform = "darwin") {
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
            { id: "1", name: "Main", primary: true, width: 1024, height: 768 },
          ];
        if (method === "displayScreenshot" || method === "displayReadScreen") {
          const result = {
            displayId: params.displayId,
            frameId: "f" + ++next,
            width: 1024,
            height: 768,
          };
          if (method === "displayReadScreen")
            return { ...result, labels: [{ text: "A B", point: [52, 300] }] };
          return { ...result, mimeType: "image/png", data: "iVBORw0KGgo=" };
        }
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

for (const platform of ["win32", "x11"]) {
  test(
    platform + " binds foreground keyboard and pointer to one authorized frame",
    async (t) => {
      const { run, calls, session } = fixture(t, platform);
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
    },
  );
}
