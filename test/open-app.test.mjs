import { test } from "node:test";
import assert from "node:assert/strict";
import { Session } from "../dist/session.js";
import { validate } from "../dist/protocol.js";

function setup(
  t,
  platform = "win32",
  answer = {
    status: "opened",
    opened: true,
    app: "soffice",
    name: "LibreOffice Writer",
    appId: "owner",
    windowId: "writer-window",
  },
) {
  const calls = [];
  const session = new Session(
    async () => "session",
    () => ({
      async request(method, p) {
        calls.push([method, p]);
        if (method === "displayAppCatalog")
          return [
            { id: "writer", name: "LibreOffice Writer" },
            { id: "calc", name: "LibreOffice Calc" },
          ];
        if (method === "displayOpenApp" || method === "displayActiveApp")
          return answer;
        if (method === "endActivity") return {};
        if (method === "getWindows")
          return [
            { id: "wrong", title: "Unrelated" },
            { id: "writer-window", title: "Untitled - Writer" },
          ];
        if (method === "listApps") return [{ id: "owner", name: "soffice" }];
        if (method === "listDisplays")
          return [
            { id: "d", name: "d", primary: true, width: 100, height: 100 },
          ];
        if (method === "displayScreenshot")
          return { displayId: "d", frameId: "before" };
        if (method === "displayClick") return { dispatched: true };
        throw Error("unexpected " + method);
      },
      close() {},
    }),
    platform,
  );
  t.after(() => session.reset());
  return {
    calls,
    session,
    run: (code, grant = true) => session.run({ code }, undefined, true, grant),
  };
}
test("visible app launch is a local Windows grant, with no guest access to the installed list", async (t) => {
  for (const platform of ["win32", "darwin", "x11"]) {
    const { calls, run } = setup(t, platform);
    assert.equal(
      (await run("inspect(typeof cua.openApp)", platform !== "win32"))
        .content[0].text,
      "undefined",
    );
    assert.equal(calls.length, 0);
  }
  for (const method of [
    "displayAppCatalog",
    "displayOpenApp",
    "displayActiveApp",
  ])
    assert.throws(() => validate(method, {}));
  assert.throws(() =>
    validate("openApp", { name: "writer", id: "fake", screenControl: true }),
  );
});
test("short app name launches once, binds the actual window and keeps the display mapping", async (t) => {
  const { run, calls } = setup(t);
  await run("let s=await cua.getDisplay(); await s.screenshot()");
  const result = await run('let opened=await cua.openApp("writer")');
  assert.deepEqual(JSON.parse(result.content[0].text), {
    status: "opened",
    opened: true,
    name: "LibreOffice Writer",
    app: "soffice",
  });
  assert.deepEqual(calls.at(-1), [
    "displayOpenApp",
    {
      screenControl: true,
      continuousActivity: true,
      name: "LibreOffice Writer",
      id: "writer",
    },
  ]);
  await run("await s.click([25,2])");
  assert.equal(calls.at(-1)[0], "displayClick");
  assert.equal(calls.at(-1)[1].frameId, "before");
  assert.equal(
    (await run("inspect((await opened.getWindow()).title)")).content[0].text,
    "Untitled - Writer",
  );
  assert.equal(calls.filter(([m]) => m === "displayOpenApp").length, 1);
  await assert.rejects(run('await cua.openApp("writer")', false), {
    code: "denied",
  });
});
test("weak and ambiguous names return candidates without dispatch", async (t) => {
  const { run, calls } = setup(t);
  for (const [name, status] of [
    ["office", "ambiguous"],
    ["wrtier", "suggestions"],
    ["not-a-real-program", "not_found"],
  ]) {
    const out = await run('inspect(await cua.openApp({name:"' + name + '"}))');
    assert.equal(JSON.parse(out.content[0].text).status, status);
  }
  assert.equal(calls.length, 3);
  assert.ok(calls.every(([method]) => method === "displayAppCatalog"));
});
test("unconfirmed launch is reported, never replayed", async (t) => {
  const { run, calls } = setup(t, "win32", {
    status: "unconfirmed",
    opened: null,
    hint: "Verify",
  });
  const r = await run('await cua.openApp("writer")');
  assert.equal(JSON.parse(r.content[0].text).opened, null);
  assert.equal(calls.length, 2);
});

test("a derived guest string cannot hide a negative launch receipt", async (t) => {
  const { run, calls } = setup(t);
  const r = await run(
    'let a=await cua.openApp("wrtier");inspect(a ? "opened" : "missing")',
  );
  assert.equal(r.content.length, 2);
  const receipt = JSON.parse(r.content.at(-1).text);
  assert.equal(receipt.opened, false);
  assert.deepEqual(receipt.candidates, ["LibreOffice Writer"]);
  assert.equal(calls.length, 1);
  assert.equal((await run("inspect(42)")).content.length, 1);
});
test("running lookup suggests installed names without launching or revealing paths", async (t) => {
  const { run, calls } = setup(t);
  await assert.rejects(
    run('await cua.getApp("office")'),
    /Installed candidates: LibreOffice Calc, LibreOffice Writer/,
  );
  assert.deepEqual(
    calls.map(([name]) => name),
    ["listApps", "displayAppCatalog"],
  );
  await assert.rejects(
    run('await cua.getApp("wrtier")', false),
    (e) => !e.message.includes("Writer"),
  );
  assert.equal(
    calls.filter(([name]) => name === "displayAppCatalog").length,
    1,
  );
});

test("probing a candidate never opens it until the next turn", async (t) => {
  const { run, calls, session } = setup(t);
  await run('await cua.openApp("office")');
  const reply = await run('await cua.openApp("writer")');
  assert.equal(JSON.parse(reply.content[0].text).status, "awaiting_choice");
  assert.equal(calls.filter(([m]) => m === "displayOpenApp").length, 0);
  await session.endActivity();
  assert.equal(
    JSON.parse((await run('await cua.openApp("writer")')).content[0].text)
      .opened,
    true,
  );
});

test("running aliases bind a verified foreground window without opening anything", async (t) => {
  const { run, calls } = setup(t);
  const r = await run(
    'let app=await cua.getApp("writer"); inspect((await app.getWindow()).title)',
  );
  assert.equal(r.content[0].text, "Untitled - Writer");
  assert.deepEqual(
    calls.map(([m]) => m),
    ["listApps", "displayAppCatalog", "displayActiveApp", "getWindows"],
  );
});
test("a registered shortcut cannot bind an unlisted process", async (t) => {
  const { run } = setup(t, "win32", {
    opened: true,
    appId: "unlisted",
    windowId: "writer-window",
  });
  await assert.rejects(
    run('await cua.getApp("writer")'),
    /No unique running app/,
  );
});

test("a running suite scopes live documents by component without foreground or launch", async (t) => {
  const calls = [];
  const id = "C:\\Program Files\\LibreOffice\\program\\soffice.bin";
  const session = new Session(
    async () => "session",
    () => ({
      async request(method) {
        calls.push(method);
        if (method === "listApps") return [{ id, name: "soffice" }];
        if (method === "getWindows")
          return [
            { id: "1", title: "A.ods — LibreOffice Calc" },
            { id: "2", title: "B.odt — LibreOffice Writer" },
            { id: "3", title: "" },
          ];
        throw Error("Unexpected display access");
      },
      close() {},
    }),
    "win32",
  );
  t.after(() => session.reset());
  const run = (code) => session.run({ code }, undefined, true, true);
  await assert.rejects(run("await cua.getWindows()"), /listApps/);
  assert.equal(
    (await run('inspect((await cua.getWindows("LibreOffice")).length)'))
      .content[0].text,
    "3",
  );
  assert.equal(
    (await run('inspect((await cua.getWindow("LibreOffice Writer")).id)'))
      .content[0].text,
    "2",
  );
  assert.equal(
    (await run('inspect((await cua.getWindow("calc")).id)')).content[0].text,
    "1",
  );
  await assert.rejects(run('await cua.getWindow("Impress")'), /No matching/);
  assert.equal(calls.length, 8);
});
