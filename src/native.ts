import { isUtf8 } from "node:buffer";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";
import { CuaError } from "./protocol.js";

export interface Backend {
  request(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown>;
  close(): void;
}

export function helperCommand(platform = process.platform) {
  const local = (name: string) =>
    fileURLToPath(new URL("../bin/" + name, import.meta.url));
  switch (platform) {
    case "win32":
      return [local("umeko-cua-windows.exe")];
    case "darwin":
      return [local("umeko-cua-macos")];
    case "linux":
      return ["/usr/bin/python3", "-I", "-u", local("umeko-cua-linux.py")];
    default:
      throw new CuaError(
        "unsupported_platform",
        "No desktop backend for " + platform,
      );
  }
}

// A misbehaving peer must not grow an unterminated JSON record without bound.
export function readLines(
  stream: Readable,
  limit: number,
  accept: (line: string) => void,
  fail: (e: Error) => void,
) {
  // Keep a single growing buffer. A list of one-byte slices can otherwise
  // consume far more memory than the nominal byte limit.
  let record = Buffer.alloc(0);
  let bytes = 0;
  stream.on("data", (chunk: Buffer) => {
    while (chunk.length && !stream.destroyed) {
      const split = chunk.indexOf(10);
      const part = split < 0 ? chunk : chunk.subarray(0, split);
      const size = bytes + part.length;
      if (size > limit) {
        stream.destroy();
        return fail(new Error("Line too long"));
      }
      if (size > record.length) {
        const capacity = Math.min(
          limit,
          Math.max(4096, size, record.length * 2),
        );
        const next = Buffer.allocUnsafe(capacity);
        record.copy(next, 0, 0, bytes);
        record = next;
      }
      part.copy(record, bytes);
      bytes = size;
      if (split < 0) return;
      if (!isUtf8(record.subarray(0, bytes))) {
        stream.destroy();
        return fail(new Error("Invalid UTF-8"));
      }
      const line = record.toString("utf8", 0, bytes);
      if (record.length > 65536) record = Buffer.alloc(0);
      bytes = 0;
      chunk = chunk.subarray(split + 1);
      if (line.trim()) accept(line);
    }
  });
  stream.on("error", fail);
}

export class Native implements Backend {
  private child?: ChildProcessByStdio<Writable, Readable, null>;
  private sequence = 0;
  private closed = false;
  private pending?: {
    id: number;
    settle: (error: Error | null, value?: unknown) => void;
  };
  constructor(private command = helperCommand()) {}
  private start() {
    const [exe, ...args] = this.command;
    if (!existsSync(exe))
      throw new CuaError(
        "missing_helper",
        "Build the native helper first with npm run build:native",
      );
    const child = (this.child = spawn(exe, args, {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    }));
    const fail = (e: Error) =>
      this.close(new CuaError("helper_failed", e.message));
    child.once("error", fail);
    child.stdin.on("error", fail);
    child.stdout.once("end", () =>
      this.close(
        new CuaError(
          "helper_exited",
          "Native helper exited. Reset this session.",
        ),
      ),
    );
    readLines(
      child.stdout,
      16 * 1024 * 1024,
      (line) => {
        try {
          const message = JSON.parse(line);
          const current = this.pending;
          if (!current || message.id !== current.id)
            throw new Error("Unexpected helper reply");
          if (Object.hasOwn(message, "error")) {
            if (
              Object.hasOwn(message, "result") ||
              typeof message.error?.code !== "string" ||
              typeof message.error?.message !== "string"
            )
              throw new Error("Invalid native error");
            current.settle(
              new CuaError(message.error.code, message.error.message),
            );
          } else if (Object.hasOwn(message, "result"))
            current.settle(null, message.result);
          else throw new Error("Missing native result");
        } catch {
          fail(new Error("Malformed native response"));
        }
      },
      fail,
    );
    return child;
  }
  async request(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    if (this.closed)
      throw new CuaError("closed", "Reset the session before retrying");
    if (this.pending)
      throw new CuaError("busy", "Await the previous native operation");
    // Serialize before acquiring a process or installing cancellation state.
    const id = ++this.sequence;
    const line = JSON.stringify({ id, method, params }) + "\n";
    if (Buffer.byteLength(line) > 1024 * 1024)
      throw new CuaError("invalid_params", "Native request exceeds 1 MiB");
    signal.throwIfAborted();
    const child = this.child ?? this.start();
    return new Promise<unknown>((resolve, reject) => {
      const cancel = () =>
        this.close(
          new CuaError(
            "aborted",
            "Operation cancelled. Observe again before retrying.",
          ),
        );
      const timer = setTimeout(
        () =>
          this.close(
            new CuaError(
              "native_timeout",
              "Native operation timed out. Do not replay input.",
            ),
          ),
        15000,
      );
      this.pending = {
        id,
        settle: (error, value) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", cancel);
          this.pending = undefined;
          if (error) reject(error);
          else resolve(value);
        },
      };
      signal.addEventListener("abort", cancel, { once: true });
      child.stdin.write(line);
    });
  }
  close(error: Error = new CuaError("closed", "Helper closed")) {
    if (this.closed) return;
    this.closed = true;
    this.pending?.settle(error);
    const child = this.child;
    this.child = undefined;
    if (child) {
      child.stdin.destroy();
      child.stdout.destroy();
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
    }
  }
}
