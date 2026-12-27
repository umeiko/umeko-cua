import { release } from "node:os";
import { setImmediate as yieldToHost } from "node:timers/promises";
import {
  newQuickJSWASMModule,
  newVariant,
  RELEASE_SYNC,
  Scope,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type SuccessOrFail,
} from "quickjs-emscripten";
import { compileCell } from "./cell.js";
import { installSdk } from "./sdk.js";

type Params = Record<string, unknown>;
type Dispatch = (method: string, params: Params) => Promise<unknown>;
type Options = { timeoutMs?: number; signal?: AbortSignal };
type Request = {
  method: string;
  params: Params;
  promise: QuickJSDeferredPromise;
};
const replyLimit = 16 * 1024 * 1024;
const wasmBytes = 128 * 1024 * 1024;
const wasmPages = wasmBytes / 65536;

export class CuaTimeoutError extends Error {
  constructor() {
    super("CUA run timed out");
  }
}

class Run {
  readonly queue: Request[] = [];
  readonly output: unknown[] = [];
  readonly errors = new Map<QuickJSHandle, Error>();
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly deadline: number;
  private readonly timer: NodeJS.Timeout;
  private readonly cancelled = () =>
    this.controller.abort(
      this.options.signal?.reason ?? new Error("CUA run cancelled"),
    );
  private readonly timedOut = () =>
    this.controller.abort(new CuaTimeoutError());
  private bytes = 0;
  private requests = 0;

  constructor(private options: Options) {
    const timeout = options.timeoutMs ?? 30_000;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 120_000) {
      throw new RangeError("timeoutMs must be an integer from 1 to 120000");
    }
    this.deadline = performance.now() + timeout;
    this.timer = setTimeout(this.timedOut, timeout);
    if (options.signal?.aborted) this.cancelled();
    else
      options.signal?.addEventListener("abort", this.cancelled, { once: true });
  }

  stop(message: string) {
    this.controller.abort(new Error(message));
  }

  interrupted() {
    if (performance.now() >= this.deadline) this.timedOut();
    return this.signal.aborted;
  }

  check() {
    if (this.interrupted()) throw this.signal.reason;
  }

  async wait<T>(task: () => Promise<T>): Promise<T> {
    this.check();
    let onAbort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(this.signal.reason);
      this.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([cancelled, task()]);
    } finally {
      this.signal.removeEventListener("abort", onAbort);
    }
  }

  enqueue(vm: QuickJSContext, method: string, json: string) {
    this.check();
    if (++this.requests > 128 || Buffer.byteLength(json) > 128 * 1024) {
      this.stop("CUA request limit exceeded");
      this.check();
    }
    const params = JSON.parse(json);
    const promise = vm.newPromise();
    this.queue.push({ method, params, promise });
    return promise.handle.dup();
  }

  inspect(json: string) {
    this.check();
    this.bytes += Buffer.byteLength(json);
    if (this.bytes > replyLimit) throw new Error("inspect output too large");
    const values = JSON.parse(json);
    if (!Array.isArray(values) || values.length + this.output.length > 512) {
      throw new Error("Expected at most 512 inspected values");
    }
    this.output.push(...values);
  }

  dispose() {
    clearTimeout(this.timer);
    this.options.signal?.removeEventListener("abort", this.cancelled);
    for (const item of this.queue) item.promise.dispose();
    for (const error of this.errors.keys()) error.dispose();
  }
}

// Avoid dumping arbitrary objects or proxies from the VM into Node.
function take<T>(
  vm: QuickJSContext,
  result: SuccessOrFail<T, QuickJSHandle>,
): T {
  if (result.error) {
    const message = result.error.consume((error) => vm.getString(error));
    throw new Error(message.slice(0, 4096) || "QuickJS exception");
  }
  return result.value;
}

// Expose only methods the current backend can implement. Native checks
// (including focus, permissions and per-window capabilities) still apply.
export function sdkPlatform(
  platform = process.platform,
  env = process.env,
  os = release(),
) {
  if (platform === "darwin" && Number.parseInt(os, 10) < 23) return "mac-ax";
  if (
    platform === "linux" &&
    env.DISPLAY &&
    !env.WAYLAND_DISPLAY &&
    env.XDG_SESSION_TYPE?.toLowerCase() !== "wayland"
  )
    return "x11";
  return platform;
}

export class CuaRuntime {
  private vm?: QuickJSContext;
  private publish?: QuickJSHandle;
  private active?: Run;
  private disposed = false;

  constructor(
    private readonly dispatch: Dispatch,
    private readonly platform = sdkPlatform(),
    private readonly displays = false,
  ) {}

  private async initialize(run: Run) {
    if (this.vm) return this.vm;
    // Bound the entire heap, including buffers and bridge copies. Memory growth
    // during executePendingJobs also detaches the library's context pointer view.
    const engine = await run.wait(() =>
      newQuickJSWASMModule(
        newVariant(RELEASE_SYNC, {
          wasmMemory: new WebAssembly.Memory({
            initial: wasmPages,
            maximum: wasmPages,
          }),
        }),
      ),
    );
    run.check();
    const vm = (this.vm = engine.newContext());
    vm.runtime.setMemoryLimit(wasmBytes);
    vm.runtime.setMaxStackSize(512 * 1024);
    vm.runtime.setInterruptHandler(() => this.active?.interrupted() ?? true);
    // No module loader, file system, timers, network or Node globals.
    this.publish = Scope.withScope((scope) => {
      const request = scope.manage(
        vm.newFunction("request", (method, json) =>
          this.active!.enqueue(vm, vm.getString(method), vm.getString(json)),
        ),
      );
      const emit = scope.manage(
        vm.newFunction("emit", (json) =>
          this.active!.inspect(vm.getString(json)),
        ),
      );
      const install = scope.manage(
        take(vm, vm.evalCode(installSdk, "sdk.js", { type: "global" })),
      );
      const platform = scope.manage(vm.newString(this.platform));
      return take(
        vm,
        vm.callFunction(
          install,
          vm.undefined,
          request,
          emit,
          platform,
          this.displays ? vm.true : vm.false,
        ),
      );
    });
    return vm;
  }

  // Only the pump resolves QuickJS promises. A late native reply after abort
  // cannot touch a disposed VM or start another action.
  private async respond(vm: QuickJSContext, run: Run, item: Request) {
    let json: string;
    try {
      const result = await run.wait(() =>
        this.dispatch(item.method, item.params),
      );
      json = JSON.stringify(result ?? null);
      if (Buffer.byteLength(json) > replyLimit)
        throw new Error("CUA response too large");
    } catch (error) {
      run.check();
      const cause = error instanceof Error ? error : new Error(String(error));
      const value = vm.newError(cause.message.slice(0, 4096));
      run.errors.set(value, cause);
      item.promise.reject(value);
      return;
    }
    run.check();
    const value = vm.newString(json);
    try {
      item.promise.resolve(value);
    } finally {
      value.dispose();
    }
  }

  private async pump(vm: QuickJSContext, run: Run, task: QuickJSHandle) {
    for (;;) {
      run.check();
      if (vm.runtime.hasPendingJob()) {
        take(vm, vm.runtime.executePendingJobs(128));
        if (vm.runtime.hasPendingJob()) await yieldToHost();
        continue;
      }
      const state = vm.getPromiseState(task);
      if (state.type !== "pending") {
        // Preserve trusted host error codes only for the very same rejection.
        if (state.type === "rejected") {
          for (const [value, cause] of run.errors) {
            if (vm.sameValue(state.error, value)) {
              state.error.dispose();
              throw cause;
            }
          }
        }
        take(vm, state).dispose();
        if (run.queue.length)
          throw new Error("Await all CUA actions before returning");
        return;
      }
      const item = run.queue[0];
      if (!item) {
        // No timers or other event sources exist inside this context.
        return await run.wait(() => new Promise<never>(() => {}));
      }
      await this.respond(vm, run, item);
      run.queue.shift();
      item.promise.dispose();
    }
  }

  async run(code: string, options: Options = {}): Promise<unknown[]> {
    if (this.disposed) throw new Error("CUA runtime disposed");
    if (this.active) throw new Error("CUA runtime already running");
    const run = (this.active = new Run(options));
    try {
      run.check();
      const source = compileCell(code);
      const vm = await this.initialize(run);
      run.check();
      const fn = take(vm, vm.evalCode(source, "cell.js", { type: "global" }));
      const task = take(
        vm,
        fn.consume((handle) =>
          vm.callFunction(handle, vm.undefined, this.publish!),
        ),
      );
      try {
        await this.pump(vm, run, task);
      } finally {
        task.dispose();
      }
      run.check();
      return run.output;
    } catch (error) {
      run.check();
      throw error;
    } finally {
      run.dispose();
      this.active = undefined;
      if (
        run.signal.aborted ||
        run.queue.length ||
        !this.publish ||
        this.vm?.runtime.hasPendingJob()
      )
        this.reset();
    }
  }

  private reset() {
    this.publish?.dispose();
    this.publish = undefined;
    this.vm?.dispose();
    this.vm = undefined;
  }

  dispose(): void {
    this.disposed = true;
    if (this.active) this.active.stop("CUA runtime disposed");
    else this.reset();
  }
}
