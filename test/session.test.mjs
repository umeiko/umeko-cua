import { test } from "node:test";
import assert from "node:assert/strict";
import { Session } from "../dist/session.js";
import { makeServer } from "../dist/mcp.js";
import { validate } from "../dist/protocol.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

function fixture() {
  const calls = [];
  const create = () => ({
    async request(method, p) {
      calls.push(method);
      if (method === "listApps")
        return [{ id: "/test/fixture", name: "Fixture" }];
      assert.equal(p.appId, "/test/fixture");
      if (method === "getWindows") return [{ id: "w", title: "Window" }];
      assert.equal(p.windowId, "w");
      if (method === "tree")
        return {
          snapshotId: "token",
          elements: [{ name: "Apply", role: "Button", id: "apply" }],
        };
      if (method === "invoke") {
        assert.equal(p.snapshotId, "token");
        assert.equal(p.elementId, "apply");
        return { dispatched: true };
      }
      throw Error("Unexpected request: " + method);
    },
    close() {
      calls.push("close");
    },
  });
  return { calls, create };
}
const select =
  'const app=await cua.getApp("Fixture"); const win=await app.getWindow(); inspect(win.title)';
test("consent gates all window reads, grants are scoped and revoked on reset", async (t) => {
  const { calls, create } = fixture();
  let count = 0;
  const session = new Session(async (app) => {
    assert.equal(app.id, "/test/fixture");
    count++;
    return true;
  }, create);
  t.after(() => session.reset());
  const result = await session.run({ code: select });
  assert.equal(result.content[0].text, "Window");
  await session.run({
    code: 'const btn=await win.find({name:"Apply"}); await btn.invoke(); await app.getWindows()',
  });
  assert.deepEqual(calls, [
    "listApps",
    "getWindows",
    "tree",
    "invoke",
    "getWindows",
  ]);
  assert.equal(count, 1);
  session.reset();
  await session.run({ code: select });
  assert.equal(count, 2);
});
test("deny prevents native enumeration", async (t) => {
  const { calls, create } = fixture();
  const session = new Session(async () => false, create);
  t.after(() => session.reset());
  await assert.rejects(session.run({ code: select }), { code: "denied" });
  assert.deepEqual(calls, ["listApps"]);
});
test("reject unknown methods, stale identifiers and injected routes", async () => {
  for (const method of ["constructor", "__proto__", "exec", "toString"])
    assert.throws(() => validate(method, {}));
  assert.throws(() =>
    validate("invoke", { windowId: "a", appId: "a", elementId: "a" }),
  );
  assert.throws(() =>
    validate("click", {
      windowId: "w",
      appId: "a",
      x: 4,
      y: 1,
      frameId: "f",
      useSystemInput: true,
    }),
  );
});
test("abort pending approval; late consent never results in native operations", async (t) => {
  const { calls, create } = fixture();
  const consent = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const session = new Session(() => {
    ready.resolve();
    return consent.promise;
  }, create);
  t.after(() => session.reset());
  const parent = new AbortController();
  const pending = session.run({ code: select }, parent.signal);
  await ready.promise;
  await assert.rejects(session.run({ code: "inspect(1)" }), { code: "busy" });
  parent.abort();
  await assert.rejects(pending, { code: "cancelled" });
  consent.resolve(true);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ["listApps", "close"]);
});
test("sync time limit also revokes grants", async (t) => {
  const { create } = fixture();
  let count = 0;
  const session = new Session(async () => {
    count++;
    return true;
  }, create);
  t.after(() => session.reset());
  await session.run({ code: select });
  await assert.rejects(session.run({ code: "while(true){}", timeoutMs: 75 }), {
    code: "timeout",
  });
  await session.run({ code: select });
  assert.equal(count, 2);
});
for (const canAsk of [false, true]) {
  test("MCP local transport, form elicitation " + canAsk, async (t) => {
    const { create, calls } = fixture();
    const server = makeServer(create);
    const [left, right] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: "test", version: "1" },
      { capabilities: canAsk ? { elicitation: { form: {} } } : {} },
    );
    let prompts = 0;
    if (canAsk)
      client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
        prompts++;
        assert.match(params.message, /\/test\/fixture/);
        return { action: "accept", content: { allow: true } };
      });
    await Promise.all([client.connect(left), server.connect(right)]);
    t.after(() => client.close());
    assert.deepEqual(
      (await client.listTools()).tools.map((x) => x.name).sort(),
      ["cua_get_api_reference", "cua_reset", "cua_run_code"],
    );
    const reply = await client.callTool({
      name: "cua_run_code",
      arguments: { code: select },
    });
    assert.equal(prompts, canAsk ? 1 : 0);
    if (canAsk) assert.equal(reply.content[0].text, "Window");
    else {
      assert.equal(reply.isError, true);
      assert.deepEqual(calls, ["listApps"]);
    }
    const reset = await client.callTool({ name: "cua_reset", arguments: {} });
    assert.match(reset.content[0].text, /reset/);
  });
}

import { PassThrough } from "node:stream";
import { readLines } from "../dist/native.js";
test("native IPC preserves split UTF-8 characters and caps bytes before a newline", () => {
  const pipe = new PassThrough();
  const lines = [];
  let failed = false;
  readLines(
    pipe,
    6,
    (line) => lines.push(line),
    () => (failed = true),
  );
  const bytes = Buffer.from("测试\nok\n");
  pipe.write(bytes.subarray(0, 2));
  pipe.write(bytes.subarray(2));
  assert.deepEqual(lines, ["测试", "ok"]);
  pipe.write(Buffer.from("三四五"));
  assert.ok(failed);
  assert.ok(pipe.destroyed);
});

test("a dispatch consumes both observations, even on uncertain delivery", async (t) => {
  const { create, calls } = fixture();
  const backend = create();
  const original = backend.request;
  backend.request = async (method, p) => {
    if (method === "screenshot") return { frameId: "f" };
    if (method === "click") return {};
    return original(method, p);
  };
  const session = new Session(
    async () => true,
    () => backend,
    "darwin",
  );
  t.after(() => session.reset());
  const run = (code) => session.run({ code });
  await run(select);
  await run(
    'await win.tree(); await win.screenshot(); await win.invoke("apply")',
  );
  await assert.rejects(run('await win.invoke("apply")'), {
    code: "stale_snapshot",
  });
  await assert.rejects(run("await win.click([0,0])"), { code: "stale_frame" });
  await run("await win.tree(); await win.screenshot()");
  await assert.rejects(run("await win.click([0,0])"), { code: "uncertain" });
  await assert.rejects(run('await win.invoke("apply")'), {
    code: "stale_snapshot",
  });
  assert.equal(calls.filter((x) => x === "invoke").length, 1);
});

for (const response of [
  { action: "decline" },
  { action: "cancel" },
  { action: "accept", content: { allow: false } },
]) {
  test("MCP refuses " + JSON.stringify(response), async (t) => {
    const { create, calls } = fixture();
    const [left, right] = InMemoryTransport.createLinkedPair();
    const server = makeServer(create);
    const client = new Client(
      { name: "test", version: "1" },
      { capabilities: { elicitation: { form: {} } } },
    );
    client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
      assert.equal(params.requestedSchema.properties.allow.default, false);
      assert.match(params.message, /all windows/);
      return response;
    });
    await Promise.all([client.connect(left), server.connect(right)]);
    t.after(() => client.close());
    const reply = await client.callTool({
      name: "cua_run_code",
      arguments: { code: select },
    });
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /denied/);
    assert.deepEqual(calls, ["listApps"]);
  });
}

for (const method of ["toggle", "select"]) {
  test(
    method +
      " requires a fresh authorized snapshot and rejects injected parameters",
    async (t) => {
      const element = {
        appId: "app",
        windowId: "win",
        snapshotId: "snapshot",
        elementId: "element",
      };
      assert.deepEqual(validate(method, element), element);
      assert.throws(() => validate(method, { ...element, x: 1 }));
      assert.throws(() => validate(method, { ...element, snapshotId: "" }));
      const { create, calls } = fixture();
      const backend = create();
      const request = backend.request;
      backend.request = async (name, p) => {
        if (name !== method) return request(name, p);
        calls.push(name);
        assert.equal(p.elementId, "apply");
        assert.equal(p.snapshotId, "token");
        return { dispatched: true };
      };
      const session = new Session(
        async () => true,
        () => backend,
        "win32",
      );
      t.after(() => session.reset());
      await session.run({ code: select });
      const action = "await win." + method + '("apply")';
      await session.run({ code: "await win.tree();" + action });
      await assert.rejects(session.run({ code: action }), {
        code: "stale_snapshot",
      });
      assert.deepEqual(calls, ["listApps", "getWindows", "tree", method]);
    },
  );
}

test("only the host can grant session clicks, tied to the current observation", async (t) => {
  const { create } = fixture();
  const backend = create();
  const original = backend.request;
  const clicks = [];
  let labels = [
    { text: "相册 / 实时", point: [39, 467] },
    { text: "未连接", point: [714, 62] },
  ];
  let frame = 0;
  backend.request = async (method, params) => {
    if (method === "readScreen") return { frameId: "f" + ++frame, labels };
    if (method === "click") {
      clicks.push(params);
      return { dispatched: true };
    }
    return original(method, params);
  };
  let asks = 0;
  const session = new Session(
    async () => (++asks === 1 ? "session" : true),
    () => backend,
    "darwin",
  );
  t.after(() => session.reset());
  const run = (code) => session.run({ code });
  const open =
    'let win = await cua.getWindow("Fixture"); inspect(await win.readScreen())';
  const first = await run(open);
  assert.match(first.content[0].text, /未连接/);
  await assert.rejects(run("await win.click([0.1,0.7])"), /integer/);
  await assert.rejects(run('await win.clickText("实时")'), /not found/);
  assert.equal(clicks.length, 0);
  await run('await win.clickText("相册/实时")');
  await assert.rejects(run('await win.clickText("相册/实时")'), /readScreen/);
  assert.deepEqual(clicks[0], {
    appId: "/test/fixture",
    windowId: "w",
    frameId: "f1",
    x: 39,
    y: 467,
    sessionControl: true,
  });
  assert.throws(() => validate("click", clicks[0]), { code: "invalid_params" });
  labels = [...labels, { text: "相册/实时", point: [9, 9] }];
  await assert.rejects(
    run('await win.readScreen(); await win.clickText("相册/实时")'),
    /Ambiguous/,
  );
  assert.equal(clicks.length, 1);
  assert.equal(asks, 1);
  session.reset();
  await run(open);
  await run("await win.click({x: 39, y: 467})");
  assert.equal(asks, 2);
  assert.equal(clicks[1].sessionControl, undefined);
  assert.equal(clicks[1].y, 467);
  const request = backend.request;
  backend.request = (method, params) =>
    method === "getWindows"
      ? [{ id: "new", title: "new" }]
      : request(method, params);
  await run('await cua.getWindow("Fixture")');
  await assert.rejects(run("await win.tree()"), { code: "stale_window" });
  assert.equal(asks, 2);
});

test("only a host can extend and end an activity without resetting guest or grants", async (t) => {
  const { create } = fixture();
  const backend = create();
  const original = backend.request;
  const events = [];
  backend.request = async (method, params) => {
    events.push([method, params.continuousActivity]);
    if (method === "endActivity") return { ended: true };
    return original(method, params);
  };
  let asks = 0;
  const session = new Session(
    async () => (++asks, true),
    () => backend,
  );
  t.after(() => session.reset());
  assert.throws(() => validate("endActivity", {}), { code: "unsupported" });
  assert.throws(
    () =>
      validate("tree", {
        appId: "/test/fixture",
        windowId: "w",
        continuousActivity: true,
      }),
    { code: "invalid_params" },
  );
  await assert.rejects(
    session.run({ code: select, continuousActivity: true }),
    {
      code: "invalid_params",
    },
  );
  await session.run({ code: select }, undefined, true);
  await session.run({ code: "await win.tree()" }, undefined, true);
  await session.endActivity();
  await session.endActivity();
  await session.run({ code: "await win.tree(); await app.getWindows()" });
  await session.endActivity();
  assert.equal(asks, 1);
  assert.deepEqual(events, [
    ["listApps", true],
    ["getWindows", true],
    ["tree", true],
    ["endActivity", undefined],
    ["tree", undefined],
    ["getWindows", undefined],
  ]);
});

test("wait stays in the host, observes cancellation, and never starts a native operation", async (t) => {
  const { create, calls } = fixture();
  const session = new Session(async () => true, create);
  t.after(() => session.reset());
  const run = (code) => session.run({ code });
  for (const ms of [-1, 10001, 1.5]) {
    await assert.rejects(run("await cua.wait(" + ms + ")"), {
      code: "invalid_params",
    });
  }
  await run("await cua.wait(15)");
  const waiting = run("await cua.wait(9000); await cua.listApps()");
  setTimeout(() => session.cancel(), 25);
  await assert.rejects(waiting, { code: "cancelled" });
  assert.deepEqual(calls, []);
});

test("only a session grant enables directed keyboard and scroll without one-shot consent", async (t) => {
  for (const grant of ["session", true]) {
    const { create } = fixture();
    const backend = create();
    const original = backend.request;
    const seen = [];
    backend.request = async (method, params) => {
      if (method === "screenshot") return { frameId: "frame" };
      if (!["scroll", "typeText", "pressKey"].includes(method))
        return original(method, params);
      assert.equal(
        params.sessionControl,
        grant === "session" ? true : undefined,
      );
      assert.throws(
        () => validate(method, { ...params, sessionControl: true }),
        { code: "invalid_params" },
      );
      seen.push(method);
      return { dispatched: true };
    };
    const session = new Session(
      async () => grant,
      () => backend,
      "darwin",
    );
    t.after(() => session.reset());
    const run = (code) => session.run({ code });
    await run(select);
    await run("await win.screenshot(); await win.scroll([22,33],-360)");
    await assert.rejects(run("await win.scroll([22,33],-360)"), {
      code: "stale_frame",
    });
    await run('await win.typeText("help"); await win.pressKey("Enter")');
    assert.deepEqual(seen, ["scroll", "typeText", "pressKey"]);
  }
});

test("macOS retains verified observation tokens across window reselection, never across failures", async (t) => {
  const { create } = fixture();
  const backend = create();
  const original = backend.request;
  let fail = false;
  const dispatched = [];
  backend.request = async (method, params) => {
    if (method === "getWindows" && fail) throw new Error("enumeration failed");
    if (method === "readScreen")
      return { frameId: "live", labels: [{ text: "View", point: [51, 588] }] };
    if (method === "screenshot")
      return {
        frameId: "capture",
        width: 1024,
        height: 996,
        active: true,
        mimeType: "image/png",
        data: "iVBORw0KGgo=",
      };
    if (method === "click" || method === "focus") {
      dispatched.push({ method, ...params });
      return { dispatched: true, active: true };
    }
    return original(method, params);
  };
  const session = new Session(
    async () => "session",
    () => backend,
    "darwin",
  );
  t.after(() => session.reset());
  const run = (code) => session.run({ code });
  await run(select);
  await run("await win.readScreen()");
  await run(
    'let again=await cua.getWindow("Fixture"); await again.clickText("View")',
  );
  assert.deepEqual(dispatched[0], {
    method: "click",
    appId: "/test/fixture",
    windowId: "w",
    x: 51,
    y: 588,
    frameId: "live",
    sessionControl: true,
  });
  await assert.rejects(run("await win.click([51,588])"), {
    code: "stale_frame",
  });
  await run(
    'await win.tree(); await app.getWindows(); await again.invoke("apply")',
  );
  const shot = await run("inspect(await win.screenshot())");
  assert.deepEqual(JSON.parse(shot.content[0].text), {
    width: 1024,
    height: 996,
    active: true,
  });
  assert.equal(shot.content[1].type, "image");
  await run("await again.focus()");
  assert.equal(dispatched[1].sessionControl, true);
  assert.throws(
    () =>
      validate("focus", {
        appId: "/test/fixture",
        windowId: "w",
        sessionControl: true,
      }),
    { code: "invalid_params" },
  );
  await assert.rejects(run("await win.click([51,588])"), {
    code: "stale_frame",
  });
  await run("await win.readScreen()");
  fail = true;
  await assert.rejects(run("await app.getWindows()"), /enumeration failed/);
  await assert.rejects(run('await win.clickText("View")'), {
    code: "stale_window",
  });
  fail = false;
  await run("await app.getWindows()");
  await assert.rejects(run("await again.click([51,588])"), {
    code: "stale_frame",
  });
  assert.equal(dispatched.length, 2);
});

test("macOS app consent does not imply a session grant for focus", async (t) => {
  const { create } = fixture();
  const backend = create();
  const request = backend.request;
  backend.request = async (method, params) => {
    if (method !== "focus") return request(method, params);
    assert.equal(params.sessionControl, undefined);
    return { dispatched: true };
  };
  const session = new Session(
    async () => true,
    () => backend,
    "mac-ax",
  );
  t.after(() => session.reset());
  await session.run({ code: select + ";await win.focus()" });
});

test("finishing a Mac capture turn releases the native client but retains JS and consent", async (t) => {
  const { create } = fixture();
  let starts = 0,
    closed = 0,
    asks = 0;
  const session = new Session(
    async () => {
      asks++;
      return "session";
    },
    () => {
      const backend = create();
      starts++;
      const original = backend.request;
      backend.request = async (method, params) => {
        if (method === "screenshot" || method === "readScreen")
          return { frameId: "f" };
        if (method === "endActivity") return { ended: true };
        return original(method, params);
      };
      backend.close = () => closed++;
      return backend;
    },
    "darwin",
  );
  t.after(() => session.reset());
  const run = (code) => session.run({ code }, undefined, true);
  await run(select + "; await win.screenshot()");
  await run("await win.readScreen()");
  assert.equal(closed, 0);
  await session.endActivity();
  assert.equal(closed, 1);
  await assert.rejects(run("await win.tree()"), { code: "stale_window" });
  await run("await (await app.getWindow()).readScreen()");
  assert.equal(asks, 1);
  assert.equal(starts, 2);
  await session.endActivity();
  assert.equal(closed, 2);
});

test("a late Stop remains effective when a Mac capture helper exits", async (t) => {
  const { create } = fixture();
  const session = new Session(
    async () => "session",
    () => {
      const backend = create();
      const request = backend.request;
      backend.request = async (method, params) => {
        if (method === "screenshot") return { frameId: "f" };
        if (method === "endActivity") return { ended: true, stopped: true };
        return request(method, params);
      };
      return backend;
    },
    "darwin",
  );
  t.after(() => session.reset());
  await session.run(
    { code: select + "; await win.screenshot()" },
    undefined,
    true,
  );
  await session.endActivity();
  await assert.rejects(session.run({ code: select }), { code: "denied" });
  session.reset();
  await session.run({ code: select });
});

test("Windows form helpers re-find each named field, verify results and avoid duplicate toggles", async t => {
  let version = 0;
  const state = {Name:"", Count:"", Room:"East", Projector:"off"};
  const sent = [];
  const session = new Session(async () => "session", () => ({
    async request(method, p) {
      if (method === "listApps") return [{id:"a",name:"Fixture"}];
      if (method === "getWindows") return [{id:"w",title:"Window"}];
      if (method === "tree") {
        const elements = Object.entries(state).map(([name,value]) => ({
          name, id:name, enabled:true, password:false,
          role:name==="Room"?"ComboBox":name==="Projector"?"CheckBox":"Edit",
          ...(name==="Projector"?{toggleState:value}:{value})
        }));
        elements.push({id:"secret",name:"Hidden",role:"Edit",password:true,enabled:true});
        return {snapshotId:String(++version),elements};
      }
      assert.equal(p.snapshotId,String(version));
      sent.push([method,p.elementId]);
      state[p.elementId] = method==="toggle" ? "on" : p.value;
      return {dispatched:true};
    },
    close() {}
  }), "win32");
  t.after(() => session.reset());
  const run = code => session.run({code}, undefined, true, true);
  await run('const w=await cua.getWindow("Fixture");await w.fill({Name:"A",Count:"12"});await w.choose("Room","West")');
  await run('await w.setChecked("Projector",true);await w.setChecked("Projector",true);await w.fill({Count:"12"})');
  await assert.rejects(run('await w.fill({Hidden:"x"})'), /protected/);
  assert.deepEqual(sent,[["setValue","Name"],["setValue","Count"],["choose","Room"],["toggle","Projector"]]);
});
