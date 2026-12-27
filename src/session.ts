import { z } from "zod";
import { CuaRuntime, CuaTimeoutError } from "./runtime/index.js";
import { Native, type Backend } from "./native.js";
import {
  App,
  CuaError,
  Run,
  Windows,
  content,
  validate,
  type Application,
} from "./protocol.js";

// Only the host approval channel may grant scoped process clicks. The ordinary
// per-app grant (including MCP elicitation) retains the native one-shot prompt.
export type Grant = boolean | "session";
export type Ask = (app: Application, signal: AbortSignal) => Promise<Grant>;

// No authority comes from the JS guest. Grant only an enumerated application identity
// and restrict every subsequent request to windows issued for that identity.
export class Session {
  private backend?: Backend;
  private runtime?: CuaRuntime;
  private current?: AbortController;
  private apps = new Map<string, Application>();
  private grants = new Map<string, true | "session">();
  private windows = new Map<
    string,
    Map<
      string,
      {
        snapshot?: string;
        frame?: string;
      }
    >
  >();
  constructor(
    private ask: Ask,
    private createBackend: () => Backend = () => new Native(),
  ) {}

  async run(input: unknown, parent?: AbortSignal) {
    const parsed = Run.safeParse(input);
    if (!parsed.success)
      throw new CuaError(
        "invalid_params",
        "Expected nonempty code and optional timeoutMs (1..120000)",
      );
    if (this.current)
      throw new CuaError("busy", "One operation at a time per session");
    const controller = (this.current = new AbortController());
    const timeoutMs = parsed.data.timeoutMs ?? 30000;
    const signal = controller.signal;
    const timer = setTimeout(
      () => controller.abort(new CuaError("timeout", "Operation timed out")),
      timeoutMs,
    );
    const abort = () =>
      controller.abort(new CuaError("cancelled", "Operation cancelled"));
    parent?.addEventListener("abort", abort, { once: true });
    try {
      if (parent?.aborted) abort();
      signal.throwIfAborted();
      this.runtime ??= new CuaRuntime((method, params) =>
        this.dispatch(method, params),
      );
      const outputs = await this.runtime.run(parsed.data.code, {
        timeoutMs,
        signal,
      });
      signal.throwIfAborted();
      return { content: content(outputs) };
    } catch (error) {
      if (error instanceof CuaTimeoutError) {
        controller.abort(error);
        throw new CuaError("timeout", error.message);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener("abort", abort);
      const cancelled = signal.aborted;
      controller.abort();
      this.current = undefined;
      if (cancelled) this.reset();
    }
  }

  private async dispatch(method: string, args: Record<string, unknown>) {
    const signal = this.current?.signal;
    if (!signal) throw new CuaError("closed", "No active operation");
    signal.throwIfAborted();
    const params = validate(method, args);
    const call = async () => {
      signal.throwIfAborted();
      const result = await (this.backend ??= this.createBackend()).request(
        method,
        params,
        signal,
      );
      signal.throwIfAborted();
      return result;
    };
    if (method === "listApps") {
      const apps = z
        .array(App)
        .max(4096)
        .parse(await call());
      this.apps = new Map(apps.map((app) => [app.id, app]));
      return apps;
    }
    const id = params.appId as string;
    if (method === "getWindows") {
      const app = this.apps.get(id);
      if (!app)
        throw new CuaError(
          "unknown_app",
          "Choose an exact app from listApps()",
        );
      if (!this.grants.has(id)) {
        const allowed = await this.ask({ ...app }, signal);
        signal.throwIfAborted();
        if (allowed !== true && allowed !== "session")
          throw new CuaError(
            "denied",
            "Application access denied. Stop using this application.",
          );
        this.grants.set(id, allowed);
      }
      // Retire existing handles even when refreshing the enumeration fails.
      this.windows.delete(id);
      const windows = Windows.parse(await call());
      this.windows.set(id, new Map(windows.map((item) => [item.id, {}])));
      return windows;
    }
    const observation = this.windows.get(id)?.get(params.windowId as string);
    if (!this.grants.has(id))
      throw new CuaError("denied", "Select an authorized window first");
    if (!observation)
      throw new CuaError(
        "stale_window",
        "Select a current window with app.getWindow()",
      );
    if (
      method === "tree" ||
      method === "screenshot" ||
      method === "readScreen"
    ) {
      const tree = method === "tree";
      const key = tree ? "snapshot" : "frame";
      observation[key] = undefined;
      const result = await call();
      const token = (result as Record<string, unknown> | null)?.[key + "Id"];
      if (typeof token !== "string" || !token || token.length > 4096)
        throw new CuaError("invalid_result", "Missing observation identifier");
      observation[key] = token;
      return result;
    }
    if (params.snapshotId && params.snapshotId !== observation.snapshot)
      throw new CuaError("stale_snapshot", "Read the window tree again");
    if (params.frameId && params.frameId !== observation.frame)
      throw new CuaError("stale_frame", "Capture a new window frame");
    // This field is not accepted by validate() from guest code.
    if (method === "click" && this.grants.get(id) === "session")
      params.sessionControl = true;
    // Input may reach the app even when the helper reports an error.
    observation.snapshot = observation.frame = undefined;
    const result = await call();
    if ((result as { dispatched?: unknown } | null)?.dispatched !== true)
      throw new CuaError("uncertain", "Check the window before retrying input");
    return result;
  }

  cancel() {
    this.current?.abort(new CuaError("cancelled", "Operation cancelled"));
  }
  reset() {
    if (this.current)
      throw new CuaError(
        "busy",
        "Cancel and await the current operation before resetting",
      );
    this.runtime?.dispose();
    this.runtime = undefined;
    this.backend?.close();
    this.backend = undefined;
    this.apps.clear();
    this.grants.clear();
    this.windows.clear();
    return {
      content: [
        {
          type: "text" as const,
          text: "Session reset. Variables, windows and approvals cleared.",
        },
      ],
    };
  }
}
