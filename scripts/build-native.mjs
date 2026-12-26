import { mkdirSync, copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
const base = fileURLToPath(new URL("../", import.meta.url));
const out = join(base, "bin");
mkdirSync(out, { recursive: true });
const run = (file, args) =>
  execFileSync(file, args, { cwd: base, stdio: "inherit", windowsHide: true });
switch (process.platform) {
  case "win32":
    if (process.arch !== "x64")
      throw Error("Windows currently requires x64 Node");
    run("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      "native/windows/build.ps1",
      "-OutputDirectory",
      out,
    ]);
    break;
  case "darwin":
    (await import("../native/macos/compile.mjs")).compile(
      join(base, "native/macos/main.swift"),
      join(out, "umeko-cua-macos"),
    );
    break;
  case "linux":
    run("/usr/bin/python3", [
      "-I",
      "-c",
      "import gi; gi.require_version('Atspi','2.0'); from gi.repository import Atspi",
    ]);
    copyFileSync(
      join(base, "native/linux/umeko_cua.py"),
      join(out, "umeko-cua-linux.py"),
    );
    break;
  default:
    throw Error("No native helper on this OS");
}
