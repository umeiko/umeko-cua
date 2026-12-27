import { sdkPlatform } from "./runtime/index.js";
import { randomUUID } from "node:crypto";
import { readLines } from "./native.js";
import { Session, type Grant } from "./session.js";
import { Consent, CuaError, reason } from "./protocol.js";

export function serve() {
  const send = (message: unknown) =>
    process.stdout.write(JSON.stringify(message) + "\n");
  const waiting = new Map<string, (allow: Grant) => void>();
  const session = new Session(
    (app, signal) =>
      new Promise<Grant>((resolve) => {
        const requestId = randomUUID();
        const abort = () => finish(false);
        function finish(allow: Grant) {
          waiting.delete(requestId);
          signal.removeEventListener("abort", abort);
          resolve(allow);
        }
        waiting.set(requestId, finish);
        signal.addEventListener("abort", abort, { once: true });
        send({
          method: "approval",
          params: {
            requestId,
            appId: app.id,
            name: app.name,
            supportsSessionControl: true,
          },
        });
      }),
  );
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    session.cancel();
    try {
      session.reset();
    } catch {
      /* current run resets itself */
    }
    process.stdin.destroy();
  };
  let ending: Promise<void> | undefined;
  const receive = async (line: string) => {
    let id: unknown = null;
    let supportsEndActivity: true | undefined;
    try {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        throw new CuaError("invalid_message", "Expected a JSON object");
      }
      if (msg?.method === "approvalResult") {
        const parsed = Consent.safeParse(msg.params);
        if (parsed.success)
          waiting.get(parsed.data.requestId)?.(
            parsed.data.allowed && parsed.data.sessionControl
              ? "session"
              : parsed.data.allowed,
          );
        return;
      }
      // A host notification, never a JS or MCP operation. Serialize teardown
      // with the next cell without discarding its variables or app grants.
      if (msg?.method === "endActivity" && msg.id === undefined) {
        ending ??= session
          .endActivity()
          .catch(stop)
          .finally(() => {
            ending = undefined;
          });
        return;
      }
      if (!Number.isSafeInteger(msg?.id))
        throw new CuaError("invalid_id", "Expected an integer id");
      id = msg.id;
      if (msg.method !== "run" && msg.method !== "reset")
        throw new CuaError("unknown_method", "Use run or reset");
      if (ending) await ending;
      if (stopped) return;
      if (
        ["darwin", "mac-ax", "win32", "x11"].includes(sdkPlatform()) &&
        msg.method === "run" &&
        msg.continuousActivity === true
      )
        supportsEndActivity = true;
      const result =
        msg.method === "reset"
          ? session.reset()
          : await session.run(
              msg.params,
              undefined,
              supportsEndActivity && msg.continuousActivity === true,
              msg.screenControl === true,
            );
      if (Buffer.byteLength(JSON.stringify(result)) > 11 * 1024 * 1024)
        throw new CuaError(
          "output_limit",
          "Observation too large for Desktop. Inspect fewer values or use the accessibility tree.",
        );
      if (!stopped) send({ id, result, supportsEndActivity });
    } catch (error) {
      if (!stopped) send({ id, error: reason(error), supportsEndActivity });
    }
  };
  process.stdin.once("end", stop);
  process.stdout.once("error", stop);
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  readLines(process.stdin, 1024 * 1024, (line) => void receive(line), stop);
}
