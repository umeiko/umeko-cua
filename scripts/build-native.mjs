import { mkdirSync } from "node:fs";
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
  case "linux": {
    run("/usr/bin/python3", [
      "-I",
      "-c",
      "import gi; gi.require_version('Atspi','2.0'); from gi.repository import Atspi",
    ]);
    const flags = execFileSync(
      "pkg-config",
      ["--cflags", "--libs", "x11", "xcomposite", "xfixes", "libpng"],
      { encoding: "utf8" },
    )
      .trim()
      .split(/\s+/);
    run(process.env.CXX || "c++", [
      "-std=c++17",
      "-shared",
      "-fPIC",
      "-O2",
      "-Wl,-z,defs",
      "native/linux/capture.cpp",
      "native/linux/x11.cpp",
      ...flags,
      // Some X11 desktops lack libXRes.so. Link just the XRes client
      // statically and ship its copyright notice in the Linux bundle.
      "-Wl,-Bstatic",
      "-lXRes",
      "-Wl,-Bdynamic",
      "-lXext",
      "-lX11",
      "-o",
      join(out, "umeko-cua-x11.so"),
    ]);
    // A single, checksummed Python zip application. -I keeps user paths
    // out of sys.path. Do not install modules in the target's environment.
    run("/usr/bin/python3", [
      "-I",
      "-c",
      `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as archive:
    archive.writestr("__main__.py", "from umeko_cua import main\\nmain()\\n")
    for name in ("umeko_cua.py", "screen.py"):
        archive.write("native/linux/" + name, name)
    archive.write("native/macos/YanamiPortrait.png", "YanamiPortrait.png")
`,
      join(out, "umeko-cua-linux.py"),
    ]);
    break;
  }
  default:
    throw Error("No native helper on this OS");
}
