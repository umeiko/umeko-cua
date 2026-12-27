import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Some in-place Command Line Tools updates leave two SwiftBridging
// declarations. Hide only the redundant legacy declaration from this build.
export function compile(source, output) {
  const compiler = execFileSync("xcrun", ["--find", "swiftc"], {
    encoding: "utf8",
  }).trim();
  const include = join(dirname(compiler), "../include/swift");
  const legacy = join(include, "module.modulemap");
  const current = join(include, "bridging.modulemap");
  const body = (path) =>
    readFileSync(path, "utf8")
      .replace(/\/\/.*$/gm, "")
      .trim();
  const temp = mkdtempSync(join(tmpdir(), "umeko-swift-"));
  try {
    const args = ["-swift-version", "5", "-O"];
    if (
      existsSync(legacy) &&
      existsSync(current) &&
      body(current).startsWith("module SwiftBridging {") &&
      body(legacy) === body(current)
    ) {
      const overlay = join(temp, "overlay.json");
      const empty = join(temp, "empty.modulemap");
      writeFileSync(empty, "");
      writeFileSync(
        overlay,
        JSON.stringify({
          version: 0,
          "case-sensitive": false,
          roots: [{ type: "file", name: legacy, "external-contents": empty }],
        }),
      );
      args.push(
        "-vfsoverlay",
        overlay,
        "-Xcc",
        "-ivfsoverlay",
        "-Xcc",
        overlay,
      );
    }
    const files = [source];
    if (source.endsWith("main.swift")) {
      const cursor = join(temp, "Cursor.swift");
      const asset = (name) =>
        readFileSync(join(dirname(source), name), "base64");
      writeFileSync(
        cursor,
        `import AppKit
let cursorArt = CursorArt(
    arrow: Data(base64Encoded: "${asset("YanamiCursor.svg")}")!,
    portrait: Data(base64Encoded: "${asset("YanamiPortrait.png")}")!
)
`,
      );
      files.push(
        join(dirname(source), "Indicator.swift"),
        join(dirname(source), "Keyboard.swift"),
        join(dirname(source), "ScreenLabels.swift"),
        join(dirname(source), "ScreenControl.swift"),
        cursor,
      );
    }
    execFileSync("xcrun", ["swiftc", ...args, ...files, "-o", output], {
      stdio: "inherit",
    });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
