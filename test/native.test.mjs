import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { Native, readLines } from "../dist/native.js";

test("JSON lines count bytes across arbitrary fragments and reject corrupt UTF-8", () => {
  for (const invalid of [Buffer.from("中文!"), Buffer.from([0xff, 10])]) {
    const stream = new PassThrough();
    const records = [],
      errors = [];
    readLines(
      stream,
      6,
      (line) => records.push(line),
      (e) => errors.push(e),
    );
    for (const byte of Buffer.from("中文\n")) stream.write(Buffer.of(byte));
    stream.write(
      Buffer.concat([Buffer.from("A\nB\n"), invalid, Buffer.from("\nC\n")]),
    );
    assert.deepEqual(records, ["中文", "A", "B"]);
    assert.equal(errors.length, 1);
    assert.equal(stream.destroyed, true);
  }
});

function peer(t, source) {
  const native = new Native([process.execPath, "-e", source]);
  t.after(() => native.close());
  return native;
}
const readyThenHang = `
  process.stdin.once("data", data => {
    console.log(JSON.stringify({id:JSON.parse(data).id, result:true}));
    setInterval(() => {}, 1000);
  });`;

for (const code of ["aborted", "native_timeout", "closed"]) {
  test(
    code + " stops a live helper and prevents reuse",
    { timeout: 10000 },
    async (t) => {
      const native = peer(t, readyThenHang);
      const controller = new AbortController();
      const request = () => native.request("listApps", {}, controller.signal);
      assert.equal(await request(), true);
      assert.equal(getEventListeners(controller.signal, "abort").length, 0);
      const exited = once(native.child, "close");
      if (code === "native_timeout")
        t.mock.timers.enable({ apis: ["setTimeout"] });
      const pending = request();
      await assert.rejects(request(), { code: "busy" });
      if (code === "native_timeout") t.mock.timers.tick(15000);
      else if (code === "aborted") controller.abort();
      else native.close();
      await assert.rejects(pending, { code });
      await exited;
      assert.equal(getEventListeners(controller.signal, "abort").length, 0);
      await assert.rejects(
        native.request("listApps", {}, new AbortController().signal),
        { code: "closed" },
      );
    },
  );
}

test("invalid requests never reserve the helper or poison the next request", async (t) => {
  const native = peer(t, readyThenHang);
  const signal = new AbortController().signal;
  await assert.rejects(native.request("listApps", {}, AbortSignal.abort()), {
    name: "AbortError",
  });
  await assert.rejects(
    native.request("setValue", { value: "字".repeat(350000) }, signal),
    { code: "invalid_params" },
  );
  await assert.rejects(
    native.request("setValue", { value: 1n }, signal),
    TypeError,
  );
  assert.equal(native.child, undefined);
  assert.equal(await native.request("listApps", {}, signal), true);
});

test("ambiguous replies, unmatched ids and a partial response at EOF fail closed", async (t) => {
  for (const [line, code] of [
    [
      '{"id":1,"result":true,"error":{"code":"oops","message":"x"}}\n',
      "helper_failed",
    ],
    ['{"id":2,"result":true}\n', "helper_failed"],
    ['{"id":1', "helper_exited"],
  ]) {
    const native = peer(
      t,
      'process.stdin.once("data",()=>{process.stdout.end(' +
        JSON.stringify(line) +
        "); setInterval(()=>{},1000)})",
    );
    const request = () =>
      native.request("listApps", {}, new AbortController().signal);
    await assert.rejects(request(), { code });
    await assert.rejects(request(), { code: "closed" });
  }
});
