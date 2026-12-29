import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { matchApp } from "./app-match.js";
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
  // Enumerated displays and their reusable Windows transforms for this turn.
  private displayFrames = new Map<string, string | undefined>();
  private screenFrame?: { displayId: string; token: string };
  private current?: AbortController;
  private launchResult?: { opened: boolean | null };
  private clickReceipt?: Record<string, unknown>;
  private launchRequested = false;
  private pendingChoices = new Set<string>();

  // Keep a negative receipt visible even if the cell prints only a derived
  // value (e.g. Boolean(result) is true for a suggestions object).
  private observations(outputs: unknown[]) {
    const result = this.launchResult;
    const receipts = [
      this.clickReceipt,
      !outputs.length || !result?.opened ? result : undefined,
    ];
    for (const item of receipts) {
      if (!item) continue;
      const receipt = JSON.stringify(item);
      if (
        !outputs.some(
          (o) =>
            typeof o === "object" &&
            o &&
            !("data" in o) &&
            JSON.stringify(o) === receipt,
        )
      )
        outputs.push(item);
    }
    return outputs;
  }

  // A click can be followed by a screenshot or the caller may discard
  // the JS return value. Keep just the last receipt, without image bytes.
  private rememberClick(result: unknown) {
    if (this.platform !== "win32") return;
    const r = result as Record<string, unknown>;
    this.clickReceipt =
      r.snapped === true || typeof r.verification === "string" ? r : undefined;
  }

  // A dialog can disappear between a successful dispatch and the next
  // observation in the same cell. Preserve the original failure code and the
  // last dispatch evidence so a failed read never implies a failed click.
  private annotateFailure(error: unknown) {
    const receipt = this.clickReceipt;
    if (receipt?.dispatched !== true || !(error instanceof Error)) return;
    const status =
      typeof receipt.verification === "string"
        ? receipt.verification
        : "unknown";
    error.message =
      "Earlier click dispatched (verification: " +
      status +
      "). Inspect current state before retrying. Later operation failed: " +
      error.message;
  }

  private async installedApp(name: string, signal: AbortSignal) {
    const backend = (this.backend ??= this.createBackend());
    const catalog = z
      .array(App)
      .max(4096)
      .parse(
        await backend.request(
          "displayAppCatalog",
          { screenControl: true, continuousActivity: true },
          signal,
        ),
      );
    signal.throwIfAborted();
    const result = matchApp(name, catalog);
    // A model may try to "inspect" every suggestion with openApp. Keep the
    // choices read-only for this turn. The next user turn can select one.
    if (result.status === "ambiguous" || result.status === "suggestions") {
      for (const label of result.candidates) {
        if (this.pendingChoices.size < 64) this.pendingChoices.add(label);
      }
    }
    return result;
  }
  private apps = new Map<string, Application>();
  private grants = new Map<string, true | "session">();
  private windows = new Map<
    string,
    Map<
      string,
      {
        snapshot?: string;
        numbered?: string;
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
    this.clickReceipt = undefined;
    this.launchResult = undefined;
    this.launchRequested = false;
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
          this.observations(outputs),
          this.platform === "darwin" || this.screenControl,
        ),
      };
    } catch (error) {
      if (error instanceof CuaTimeoutError) {
        controller.abort(error);
        throw new CuaError("timeout", error.message);
      }
      this.annotateFailure(error);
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
    // Only the host can opt a Windows app into foreground desktop input.
    if (
      this.platform === "win32" &&
      this.screenControl &&
      [
        "readScreen",
        "clickElement",
        "click",
        "scroll",
        "typeText",
        "pressKey",
      ].includes(method)
    )
      params.screenControl = true;
    if (
      this.platform !== "win32" &&
      (method === "clickElement" ||
        (method === "readScreen" &&
          (params.region || params.scale !== undefined)))
    )
      throw new CuaError("unsupported", "This operation requires Windows.");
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
    if (method === "openApp") {
      if (this.platform !== "win32" || !this.screenControl)
        throw new CuaError(
          "denied",
          "Opening apps requires local Windows desktop consent.",
        );
      if (this.launchRequested)
        throw new CuaError(
          "busy",
          "A launch was already requested in this cell. Check its receipt.",
        );
      this.launchRequested = true;
      const choice = await this.installedApp(params.name as string, signal);
      if (!choice.match) return (this.launchResult = choice);
      if (this.pendingChoices.has(choice.match.name)) {
        const pending = {
          status: "awaiting_choice",
          opened: false,
          hint: "No input sent. Wait for the user to choose the application.",
        };
        return (this.launchResult = pending);
      }
      this.screenFrame = undefined;
      for (const app of this.windows.values())
        for (const seen of app.values()) seen.snapshot = seen.frame = undefined;
      const result = await this.backend!.request(
        "displayOpenApp",
        {
          screenControl: true,
          continuousActivity: true,
          name: choice.match.name,
          id: choice.match.id,
        },
        signal,
      );
      signal.throwIfAborted();
      const launch = z
        .object({
          status: z.string().max(64),
          opened: z.boolean().nullable(),
          name: z.string().max(128).optional(),
          hint: z.string().max(512).optional(),
          app: z.string().max(1024).optional(),
          appId: z.string().max(4096).optional(),
          windowId: z.string().max(4096).optional(),
        })
        .parse(result);
      const { appId, windowId, ...summary } = launch;
      if (launch.opened && (!appId || !windowId || !launch.app))
        throw new CuaError(
          "uncertain",
          "Check the foreground window before continuing.",
        );
      this.launchResult = summary;
      return launch;
    }
    if (method === "listDisplays" || method.startsWith("display")) {
      if (!this.screenControl)
        throw new CuaError(
          "denied",
          "Full display access requires explicit local desktop consent.",
        );
      params.screenControl = true;
      if (method === "listDisplays") {
        const previous = this.displayFrames;
        this.displayFrames = new Map();
        const items = Displays.parse(await call());
        for (const { id } of items) this.displayFrames.set(id, previous.get(id));
        return items;
      }
      const displayId = params.displayId as string;
      if (!this.displayFrames.has(displayId))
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
        if (this.platform === "win32")
          this.displayFrames.set(displayId, info.frameId);
        else this.screenFrame = { displayId, token: info.frameId };
        return result;
      }
      if (this.platform === "win32") {
        // Saved JS handles survive endActivity. Once the native mapping is
        // gone, the same handle accepts physical pixels immediately.
        if (params.frameId !== this.displayFrames.get(displayId))
          delete params.frameId;
      } else if (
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
      if (method === "displayClick") this.rememberClick(result);
      return result;
    }
    if (method === "runningApp" && this.platform === "win32") {
      const apps = (await this.dispatch("listApps", {})) as Application[];
      const query = params.name as string;
      const exact = apps.find((app) => app.id === query);
      if (exact) return exact;
      const choice = matchApp(query, apps);
      if (choice.match) return choice.match;
      // A running LibreOffice component may be in the background. Bind only
      // the enumerated suite host, then scope results after getWindows consent.
      const suite =
        /^(?:libre\s*office\s*)?(writer|calc|impress|draw|base|math)?$/i.exec(
          query.trim(),
        );
      if (suite?.[0] && choice.status !== "ambiguous") {
        const hosts = apps.filter((a) =>
          /[\\/]LibreOffice[\\/]program[\\/]soffice\.bin$/i.test(a.id),
        );
        if (hosts.length === 1)
          return { ...hosts[0], officeComponent: suite[1]?.toLowerCase() };
      }
      let near = choice.candidates?.length
        ? " Running candidates: " + choice.candidates.join(", ") + "."
        : "";
      if (this.screenControl) {
        const installed = await this.installedApp(query, signal);
        // Shared hosts (e.g. soffice.bin) are not product names. Accept an
        // alias only with a verified foreground identity and a listed owner.
        if (installed.match) {
          const active = z
            .object({
              opened: z.boolean(),
              appId: z.string().optional(),
              windowId: z.string().optional(),
            })
            .parse(
              await this.backend!.request(
                "displayActiveApp",
                {
                  screenControl: true,
                  continuousActivity: true,
                  ...installed.match,
                },
                signal,
              ),
            );
          signal.throwIfAborted();
          const owner = active.appId && this.apps.get(active.appId);
          if (active.opened && owner && active.windowId)
            return {
              ...owner,
              name: installed.match.name,
              windowId: active.windowId,
            };
        }
        const names = installed.match
          ? [installed.match.name]
          : installed.candidates;
        if (names.length)
          near = " Installed candidates: " + names.join(", ") + ".";
      }
      throw new CuaError(
        "unknown_app",
        "No unique running app. No input sent." +
          near +
          (this.screenControl ? " Use cua.openApp(name) to launch." : ""),
      );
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
        this.platform === "darwin" ||
        this.platform === "mac-ax" ||
        this.platform === "win32"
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
      const numbered = method === "readScreen" && this.platform === "win32";
      const key = tree ? "snapshot" : "frame";
      observation[key] = undefined;
      if (!tree) observation.numbered = undefined;
      if (numbered) observation.snapshot = undefined;
      const result = await call();
      const token = (result as Record<string, unknown> | null)?.[key + "Id"];
      if (typeof token !== "string" || !token || token.length > 4096)
        throw new CuaError("invalid_result", "Missing observation identifier");
      if (numbered) {
        // The annotated image and its UIA controls come from one observation.
        // Commit neither capability if the helper supplied an incomplete pair.
        const snap = (result as Record<string, unknown>).snapshotId;
        if (typeof snap !== "string" || !snap || snap.length > 4096)
          throw new CuaError(
            "invalid_result",
            "Missing control snapshot identifier",
          );
        observation.snapshot = observation.numbered = snap;
      }
      observation[key] = token;
      return result;
    }
    // A tree refresh leaves numbered controls available for one click.
    // Direct Windows coordinates are independent of the UIA observation.
    const paired =
      method === "clickElement" &&
      observation.frame &&
      params.snapshotId === observation.numbered;
    if (
      params.snapshotId &&
      params.snapshotId !== observation.snapshot &&
      !paired
    )
      throw new CuaError(
        "stale_snapshot",
        "Read the window tree again. Each input invalidates element IDs. Re-find by name and verify prior changes before continuing.",
      );
    if (
      this.platform !== "win32" &&
      (method === "click" || method === "scroll") &&
      (!params.frameId || params.frameId !== observation.frame)
    )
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
    if (method === "click" || method === "clickElement" || method === "invoke")
      this.rememberClick(result);
    return result;
  }

  async endActivity() {
    if (this.current || !this.continuousActivity) return;
    this.continuousActivity = false;
    this.pendingChoices.clear();
    this.screenFrame = undefined;
    if (this.platform === "win32")
      for (const id of this.displayFrames.keys())
        this.displayFrames.set(id, undefined);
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
    this.displayFrames.clear();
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
    this.pendingChoices.clear();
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
