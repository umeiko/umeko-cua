// Exercise both public entry points without enumerating user applications.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = resolve(process.argv[2]);
const manifest = JSON.parse(readFileSync(resolve(root, "capability.json")));
assert.equal(manifest.protocol, 1);
assert.equal(manifest.platform, process.platform);
assert.equal(manifest.arch, process.arch);
const helper = readFileSync(resolve(root, manifest.helper));
assert.equal(helper.length, manifest.helperBytes);
assert.equal(
  createHash("sha256").update(helper).digest("hex"),
  manifest.helperSha256,
);
if (process.platform === "linux") {
  assert.equal(manifest.x11, "bin/umeko-cua-x11.so");
  const path = resolve(root, manifest.x11);
  const binary = readFileSync(path);
  assert.equal(binary.length, manifest.x11Bytes);
  assert.equal(
    createHash("sha256").update(binary).digest("hex"),
    manifest.x11Sha256,
  );
  assert.equal(manifest.x11License, "licenses/libXRes.txt");
  assert.deepEqual(
    readFileSync(resolve(root, manifest.x11License)),
    readFileSync(new URL("../native/linux/libXRes.txt", import.meta.url)),
  );
  // Load the installed bridge without connecting to an X server.
  execFileSync("/usr/bin/python3", [
    "-I",
    "-c",
    "import ctypes, sys; lib = ctypes.CDLL(sys.argv[1]); lib.cua_x11; lib.free_png",
    path,
  ]);
}
const entry = resolve(root, manifest.entry);
const desktop = spawn(process.execPath, [entry, "serve"], {
  cwd: root,
  stdio: ["pipe", "pipe", "inherit"],
  signal: AbortSignal.timeout(15000),
});
const lines = createInterface({ input: desktop.stdout })[
  Symbol.asyncIterator
]();
async function call(id, code) {
  desktop.stdin.write(
    JSON.stringify({
      id,
      method: code ? "run" : "reset",
      params: code ? { code } : {},
    }) + "\n",
  );
  const reply = JSON.parse((await lines.next()).value);
  assert.equal(reply.id, id);
  return reply.result.content[0].text;
}
try {
  assert.equal(await call(1, "const probe = 21; inspect(probe*2)"), "42");
  assert.match(await call(2), /reset/);
  assert.equal(await call(3, "inspect(typeof probe)"), "undefined");
} finally {
  desktop.stdin.end();
}
const client = new Client({ name: "bundle-check", version: "1" });
try {
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [entry, "mcp"],
      cwd: root,
    }),
  );
  const reply = await client.callTool({
    name: "cua_run_code",
    arguments: { code: "inspect(typeof cua.getApp)" },
  });
  assert.equal(reply.content[0].text, "function");
} finally {
  await client.close();
}
console.log("PASS local capability, Desktop serve and MCP stdio");
