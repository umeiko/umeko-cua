// Deny the exact disposable application's first request through both CLI transports.
// No window is enumerated. The caller owns the process and supplies its full id.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export async function checkConsent(appId, entry = resolve("dist/cli.js")) {
  const code =
    "await (await cua.getApp(" + JSON.stringify(appId) + ")).getWindows()";
  const child = spawn(process.execPath, [entry, "serve"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
  const read = async () => JSON.parse((await lines.next()).value);
  const watchdog = setTimeout(() => child.kill(), 15000);
  try {
    send({ id: 1, method: "run", params: { code } });
    const prompt = await read();
    assert.equal(prompt.method, "approval");
    assert.equal(prompt.params.appId, appId);
    const requestId = prompt.params.requestId;
    send({ method: "approvalResult", params: { requestId, allowed: false } });
    const reply = await read();
    assert.equal(reply.id, 1);
    assert.equal(reply.error.code, "denied");
  } finally {
    const closed =
      child.exitCode === null && child.signalCode === null
        ? once(child, "exit")
        : undefined;
    child.stdin.end();
    await closed;
    clearTimeout(watchdog);
  }
  const client = new Client(
    { name: "consent-check", version: "1" },
    { capabilities: { elicitation: { form: {} } } },
  );
  // The SDK strips display and D-Bus variables by default. Keep this client
  // in the fixture's session without forwarding unrelated credentials.
  const env = {};
  if (process.platform === "linux") {
    for (const name of [
      "DISPLAY",
      "XAUTHORITY",
      "XDG_RUNTIME_DIR",
      "XDG_SESSION_TYPE",
      "DBUS_SESSION_BUS_ADDRESS",
      "AT_SPI_BUS_ADDRESS",
      "WAYLAND_DISPLAY",
    ]) {
      if (process.env[name]) env[name] = process.env[name];
    }
  }
  let prompts = 0;
  client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
    prompts++;
    assert.ok(params.message.includes(JSON.stringify(appId)));
    assert.equal(params.requestedSchema.properties.allow.default, false);
    return { action: "decline" };
  });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [entry, "mcp"],
        env,
      }),
    );
    const result = await client.callTool({
      name: "cua_run_code",
      arguments: { code },
    });
    assert.equal(prompts, 1);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /^denied:/);
  } finally {
    await client.close();
  }
  console.log("PASS Desktop and MCP stdio explicit denial for fixture");
}
