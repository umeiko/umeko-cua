import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { CuaRuntime, CuaTimeoutError, sdkPlatform } from "./runtime/index.js";
import { Native, type Backend } from "./native.js";
import {
  App,
  CuaError,
  Displays,
  Run,
  Windows,
  content,
  validate,
  type Application,
} from "./protocol.js";

// Only the host approval channel may grant scoped process input. The ordinary
// per-app grant (including MCP elicitation) retains the native one-shot prompt.
export type Grant = boolean | "session";
export type Ask = (app: Application, signal: AbortSignal) => Promise<Grant>;

// No authority comes from the JS guest. Grant only an enumerated application identity
// and restrict every subsequent request to windows issued for that identity.
export class Session {
  private backend?: Backend;
  private runtime?: CuaRuntime;
  private continuousActivity = false;
  private usedScreenCapture = false;
  private stopped = false;
  private screenControl = false;
  private displayIds = new Set<string>();
  private screenFrame?: { displayId: string; token: string };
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
    private readonly platform = sdkPlatform(),
  ) {}

  async run(
    input: unknown,
    parent?: AbortSignal,
    continuousActivity = false,
    screenControl = false,
  ) {
    if (this.stopped)
      throw new CuaError("denied", "Stopped. Reset this session.");
    const parsed = Run.safeParse(input);
    if (!parsed.success)
      throw new CuaError(
        "invalid_params",
        "Expected nonempty code and optional timeoutMs (1..120000)",
      );
    if (this.current)
      throw new CuaError("busy", "One operation at a time per session");
    this.continuousActivity = continuousActivity;
    // The local Desktop transport supplies both flags outside the JS input.
    this.screenControl =
      ["darwin", "win32", "x11"].includes(this.platform) &&
      continuousActivity === true &&
      screenControl === true;
    if (!this.screenControl) this.screenFrame = undefined;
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
      this.runtime ??= new CuaRuntime(
        (method, params) => this.dispatch(method, params),
        this.platform,
        this.screenControl,
      );
      const outputs = await this.runtime.run(parsed.data.code, {
        timeoutMs,
        signal,
      });
      signal.throwIfAborted();
      return {
        content: content(
          outputs,
          this.platform === "darwin" || this.screenControl,
        ),
      };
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
    if (method === "wait") {
      await delay(params.ms as number, undefined, { signal });
      return;
    }
    const call = async () => {
      signal.throwIfAborted();
      // Only the desktop transport can keep the indicator across cells.
      if (this.continuousActivity) params.continuousActivity = true;
      const result = await (this.backend ??= this.createBackend()).request(
        method,
        params,
        signal,
      );
      signal.throwIfAborted();
      return result;
    };
    if (method === "listDisplays" || method.startsWith("display")) {
      if (!this.screenControl)
        throw new CuaError(
          "denied",
          "Full display access requires explicit local desktop consent.",
        );
      params.screenControl = true;
      if (method === "listDisplays") {
        this.displayIds.clear();
        const items = Displays.parse(await call());
        for (const item of items) this.displayIds.add(item.id);
        return items;
      }
      const displayId = params.displayId as string;
      if (!this.displayIds.has(displayId))
        throw new CuaError(
          "stale_display",
          "Select a current display via cua.getDisplay().",
        );
      const previous = this.screenFrame;
      this.screenFrame = undefined;
      if (method === "displayReadScreen" || method === "displayScreenshot") {
        this.usedScreenCapture = this.platform === "darwin";
        const result = await call();
        const info = result as {
          displayId?: unknown;
          frameId?: unknown;
        } | null;
        if (
          info?.displayId !== displayId ||
          typeof info.frameId !== "string" ||
          !info.frameId ||
          info.frameId.length > 4096
        )
          throw new CuaError(
            "invalid_result",
            "Missing display observation identifier",
          );
        this.screenFrame = { displayId, token: info.frameId };
        return result;
      }
      if (
        previous?.displayId !== displayId ||
        previous.token !== params.frameId
      )
        throw new CuaError(
          "stale_frame",
          "Read the display again before acting.",
        );
      // A screen action may change any selected app's UI, even if it later fails.
      for (const app of this.windows.values())
        for (const seen of app.values()) seen.snapshot = seen.frame = undefined;
      const result = await call();
      if ((result as { dispatched?: unknown } | null)?.dispatched !== true)
        throw new CuaError(
          "uncertain",
          "Check the display before retrying input.",
        );
      return result;
    }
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
      // macOS and Windows reuse IDs only for verified live windows.
      // Retire every handle on failure, and never match by title or order.
      const previous =
        this.platform === "darwin" || this.platform === "mac-ax" || this.platform === "win32"
          ? this.windows.get(id)
          : undefined;
      this.windows.delete(id);
      const windows = Windows.parse(await call());
      this.windows.set(
        id,
        new Map(windows.map((item) => [item.id, previous?.get(item.id) ?? {}])),
      );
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
      if (!tree && this.platform === "darwin") this.usedScreenCapture = true;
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
      throw new CuaError(
        "stale_frame",
        "Pointer action not sent. Prior input may have succeeded. Each click, scroll or keyboard input invalidates the frame. Inspect a fresh win.screenshot() or win.readScreen() before the next pointer action. Do not replay earlier input.",
      );
    if (
      method === "focus" &&
      this.platform !== "darwin" &&
      this.platform !== "mac-ax"
    ) {
      if (!this.screenControl)
        throw new CuaError("denied", "Desktop consent required for focus.");
      params.screenControl = true;
    }
    // This field is not accepted by validate() from guest code.
    if (
      (this.platform === "darwin" || this.platform === "mac-ax") &&
      ["focus", "click", "scroll", "typeText", "pressKey"].includes(method) &&
      this.grants.get(id) === "session"
    )
      params.sessionControl = true;
    // Input may reach the app even when the helper reports an error.
    this.screenFrame = undefined;
    observation.snapshot = observation.frame = undefined;
    const result = await call();
    if ((result as { dispatched?: unknown } | null)?.dispatched !== true)
      throw new CuaError("uncertain", "Check the window before retrying input");
    return result;
  }

  async endActivity() {
    if (this.current || !this.continuousActivity) return;
    this.continuousActivity = false;
    this.screenFrame = undefined;
    try {
      const result = await this.backend?.request(
        "endActivity",
        {},
        AbortSignal.timeout(2000),
      );
      // Stop can arrive during the last model response, after the final input.
      if ((result as { stopped?: unknown } | undefined)?.stopped === true)
        this.stopped = true;
    } finally {
      // On macOS a live ScreenCaptureKit client can block frame delivery
      // to a second instance of this helper, even when the first is idle.
      // Release only the native process. JS state and app grants live here.
      if (this.usedScreenCapture) this.releaseBackend();
    }
  }

  private releaseBackend() {
    this.backend?.close();
    this.backend = undefined;
    this.usedScreenCapture = false;
    this.displayIds.clear();
    this.screenFrame = undefined;
    this.windows.clear();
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
    this.continuousActivity = false;
    this.stopped = false;
    this.runtime?.dispose();
    this.runtime = undefined;
    this.releaseBackend();
    this.apps.clear();
    this.grants.clear();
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
