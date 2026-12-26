// Package the compiled host + local installed production graph, without contacting a registry.
import {
  cpSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  copyFileSync,
  statSync,
  existsSync,
} from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const root = fileURLToPath(new URL("../", import.meta.url));
const target = resolve(
  process.argv[2] ?? "out/umeko-cua-" + process.platform + "-" + process.arch,
);
const native = {
  win32: "umeko-cua-windows.exe",
  darwin: "umeko-cua-macos",
  linux: "umeko-cua-linux.py",
}[process.platform];
const x11 = process.platform === "linux" ? "bin/umeko-cua-x11.so" : null;
if (
  !native ||
  !existsSync(join(root, "dist", "cli.js")) ||
  !existsSync(join(root, "bin", native)) ||
  (x11 && !existsSync(join(root, x11)))
)
  throw new Error("Run npm run build and npm run build:native first.");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
mkdirSync(dirname(target), { recursive: true });
mkdirSync(target); // Don't mix files from an older engine into a new one.
for (const file of ["LICENSE", "README.md", "package.json", "skills", "dist"]) {
  cpSync(join(root, file), join(target, file), { recursive: true });
}
mkdirSync(join(target, "bin"));
copyFileSync(join(root, "bin", native), join(target, "bin", native));
const libraries = [];
for (const [path, pkg] of Object.entries(lock.packages)) {
  if (!path || pkg.dev) continue;
  if (
    !/^node_modules\/[a-zA-Z0-9_@./-]+$/.test(path) ||
    path.split("/").includes("..")
  )
    throw Error("Unexpected dependency path");
  const src = join(root, path);
  if (!existsSync(src) && pkg.optional) continue;
  const meta = JSON.parse(readFileSync(join(src, "package.json"), "utf8"));
  if (meta.version !== pkg.version)
    throw Error("Run npm ci; installation mismatch: " + path);
  cpSync(src, join(target, path), {
    recursive: true,
    filter: (entry) => entry !== join(src, "node_modules"),
  });
  libraries.push({
    name: meta.name,
    version: meta.version,
    license: meta.license || pkg.license,
  });
}
const helper = join(target, "bin", native);
const info = {
  name: manifest.name,
  version: manifest.version,
  protocol: 1,
  platform: process.platform,
  arch: process.arch,
  entry: "dist/cli.js",
  helper: "bin/" + native,
  helperBytes: statSync(helper).size,
  helperSha256: createHash("sha256").update(readFileSync(helper)).digest("hex"),
  libraries,
};
if (x11) {
  for (const file of ["native/linux/README.md", "docs/protocol.md"]) {
    mkdirSync(dirname(join(target, file)), { recursive: true });
    copyFileSync(join(root, file), join(target, file));
  }
  const notice = "licenses/libXRes.txt";
  mkdirSync(join(target, "licenses"));
  copyFileSync(join(root, "native/linux/libXRes.txt"), join(target, notice));
  copyFileSync(join(root, x11), join(target, x11));
  const binary = readFileSync(join(target, x11));
  info.x11 = x11;
  info.x11Bytes = binary.length;
  info.x11Sha256 = createHash("sha256").update(binary).digest("hex");
  info.x11License = notice;
}
writeFileSync(
  join(target, "capability.json"),
  JSON.stringify(info, null, 2) + "\n",
);
console.log(
  "Assembled",
  target,
  "with",
  libraries.length,
  "runtime dependencies",
);
