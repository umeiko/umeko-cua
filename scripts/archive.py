"""Create a local, non-overwriting platform archive from a fresh bundle."""
import gzip
import hashlib
import json
from pathlib import Path
import re
import sys
import tarfile


def archive(root, output):
    info = json.loads((root / "capability.json").read_text(encoding="utf8"))
    fields = [info[k] for k in ("name", "version", "platform", "arch")]
    if not all(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.+_-]*", x) for x in fields):
        raise ValueError("Invalid package identity")
    name = "-".join(fields)
    output.mkdir(parents=True, exist_ok=True)
    if root == output or root in output.parents:
        raise ValueError("Archive directory must be outside bundle")
    target = output / (name + ".tar.gz")
    checksum = target.with_suffix(".gz.sha256")
    if checksum.exists():
        raise FileExistsError(checksum)
    # Sort by portable paths, normalize ownership, modes and timestamps.
    with target.open("xb") as raw:
        try:
            with gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as gz:
                with tarfile.open(fileobj=gz, mode="w|", format=tarfile.PAX_FORMAT) as tar:
                    for file in sorted(root.rglob("*"), key=lambda p: p.as_posix()):
                        if file.is_symlink():
                            raise ValueError("Unexpected symlink in bundle")
                        if file.is_dir():
                            continue
                        if not file.is_file():
                            raise ValueError("Unexpected bundle entry")
                        path = file.relative_to(root).as_posix()
                        entry = tarfile.TarInfo(name + "/" + path)
                        entry.size = file.stat().st_size
                        entry.mode = 0o755 if path in (info["entry"], info["helper"]) else 0o644
                        with file.open("rb") as stream:
                            tar.addfile(entry, stream)
        except BaseException:
            raw.close()
            target.unlink()
            raise
    digest = hashlib.sha256()
    with target.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    with checksum.open("x", encoding="ascii", newline="\n") as stream:
        stream.write(digest.hexdigest() + "  " + target.name + "\n")
    print(digest.hexdigest(), target.name)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("Usage: python3 scripts/archive.py BUNDLE OUTPUT_DIRECTORY")
    archive(*(Path(arg).resolve() for arg in sys.argv[1:]))
