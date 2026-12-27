#!/usr/bin/env python3
"""Opt-in GTK/X11 end-to-end test via the v1 serve CLI.

Run with --cli dist/cli.js --output /path/to/new-directory [--keep-open].
Only the disposable fixture is authorized. Requires PyGObject, GTK 3 and Pillow.
"""
import argparse
import base64
import io
import json
import os
import select
import signal
import subprocess
import sys
import time
from pathlib import Path

from PIL import Image


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def wait_for(read, condition, label):
    deadline = time.monotonic() + 6
    while True:
        value = read()
        if condition(value):
            return value
        if time.monotonic() >= deadline:
            raise TimeoutError(f"Timed out waiting for {label}")
        time.sleep(0.05)


def stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=2)


class Serve:
    def __init__(self, cli, directory, fixture):
        command = ["node", str(cli)] if cli.suffix == ".js" else [str(cli)]
        self.fixture = fixture
        self.cli = cli
        # Match the entire Linux application identity before approving anything.
        proc = Path("/proc") / str(fixture.pid)
        started = (proc / "stat").read_text().rsplit(")", 1)[1].split()[19]
        self.aid = f"{os.readlink(proc / 'exe')}@{fixture.pid}:{started}"
        self.calls = []
        self.display = False
        self.approvals = []
        with (directory / "serve.log").open("wb") as log:
            self.child = subprocess.Popen(command + ["serve"], stdin=subprocess.PIPE,
                                          stdout=subprocess.PIPE, stderr=log, bufsize=0,
                                          start_new_session=True)

    def close(self):
        self.child.stdin.close()
        try:
            self.child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            # Only the private session started above, including a blocked native helper.
            os.killpg(self.child.pid, signal.SIGKILL)
            self.child.wait(timeout=2)
        self.child.stdout.close()

    def send(self, message):
        self.child.stdin.write((json.dumps(message) + "\n").encode())

    def receive(self, deadline):
        data = bytearray()
        while not data.endswith(b"\n"):
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([self.child.stdout], [], [], remaining)[0]:
                raise TimeoutError("No serve response")
            chunk = os.read(self.child.stdout.fileno(), 65536)
            check(chunk, "Unexpected EOF from serve")
            data.extend(chunk)
            check(len(data) <= 12 * 1024 * 1024, "Oversized serve response")
        return json.loads(data)

    def run(self, label, code, *, approve=None, errors=(None,)):
        request_id = len(self.calls) + 1
        start = time.monotonic()
        self.send(dict(id=request_id, method="run", screenControl=self.display,
                       continuousActivity=self.display, params=dict(code=code, timeoutMs=12000)))
        response = self.receive(start + 15)
        if response.get("method") == "approval":
            params = response["params"]
            check(approve is not None and params["appId"] == self.aid and self.fixture.poll() is None,
                  "Unexpected consent request")
            self.approvals.append(approve)
            self.send(dict(method="approvalResult",
                           params=dict(requestId=params["requestId"], allowed=approve)))
            response = self.receive(start + 15)
        check(response["id"] == request_id, "Mismatched serve response")
        code = response.get("error", {}).get("code")
        self.calls.append(dict(step=label, outcome=code or "ok",
                               ms=round((time.monotonic() - start) * 1000, 1)))
        check(code in errors, f"{label} expected {errors}, got {response.get('error')}")
        if code is None:
            return response["result"]["content"]


def screenshot(engine, handle, state, covered=False):
    errors = (None, "window_obscured", "unsupported") if covered else (None,)
    content = engine.run("covered capture" if covered else "capture",
                         f"const frame=await {handle}.screenshot();"
                         "inspect([frame.width,frame.height],frame)", errors=errors)
    if content is None:
        return
    expected = (state["width"], state["height"])
    metadata, image = content
    check(tuple(json.loads(metadata["text"])) == expected, "Capture size mismatch")
    check(image["type"] == "image" and image["mimeType"] == "image/png", "Expected a PNG")
    data = base64.b64decode(image["data"], validate=True)
    with Image.open(io.BytesIO(data)) as png:
        check(png.format == "PNG" and png.size == expected, "Invalid window PNG")
        rgb = png.convert("RGB")
        # The fixture's pale green pad must remain visible even behind its purple cover.
        x, y = state["points"]["pad"]
        r, g, b = rgb.getpixel((x // 3, y))
        check(g > r and g > b and g > 180, "Capture does not contain the target pad")
    return data


def exercise(engine, directory, title, keep_open):
    fixture = engine.fixture
    run = engine.run

    def state():
        check(fixture.poll() is None, "GTK fixture exited unexpectedly")
        path = directory / "target.json"
        return json.loads(path.read_bytes()) if path.exists() else {}

    def wait(label, condition):
        return wait_for(state, condition, label)

    wait("fixture startup", lambda s: s.get("pid") == fixture.pid)
    aid = json.dumps(engine.aid)
    query = f"inspect((await cua.listApps()).some(a=>a.id==={aid}))"
    wait_for(lambda: run("discovery", query), lambda reply: reply[0]["text"] == "true",
             "AT-SPI registration")
    # Verify the independent Desktop and MCP sessions also honor rejection.
    subprocess.run(["node", "--input-type=module", "-e",
                    'import {checkConsent} from "./scripts/check-consent.mjs";'
                    'await checkConsent(process.argv[1],process.argv[2])',
                    engine.aid, str(engine.cli)], cwd=Path(__file__).resolve().parents[2],
                   check=True, timeout=30)
    run("lookup", f"const app=await cua.getApp({aid})")
    run("decline", "await app.getWindows()", approve=False, errors=("denied",))
    run("consent", f"const win=(await app.getWindows()).find(w=>w.title==={json.dumps(title)})",
        approve=True)
    check(engine.approvals == [False, True], "Unexpected consent sequence")
    run("tree", 'const old=await win.find({name:"Fixture input"});await win.tree()')
    run("superseded element", 'await old.setValue("blocked")', errors=("stale_snapshot",))
    run("setValue", 'await (await win.find({name:"Fixture input"})).setValue("Umeko")')
    wait("accessible value update", lambda s: s["text"] == "Umeko")
    run("pressKey", 'await win.pressKey("End")')
    wait("End key", lambda s: s["last_key"] == "End")
    run("typeText", 'await win.typeText(" · Linux 桌面!")')
    wait("Unicode insertion", lambda s: s["text"] == "Umeko · Linux 桌面!")
    run("BackSpace", 'await win.pressKey("BackSpace")')
    wait("BackSpace", lambda s: s["text"] == "Umeko · Linux 桌面")
    run("invoke", 'await (await win.find({name:"Fixture button"})).invoke()')
    initial = wait("accessible button action", lambda s: s["clicks"] == 1)

    screenshot(engine, "win", initial)
    run("out of bounds", f'await win.click([{initial["width"]},1])', errors=("invalid_params",))
    screenshot(engine, "win", initial)
    fixture.send_signal(signal.SIGUSR1)
    resized = wait("fixture resize", lambda s: s["width"] != initial["width"])
    run("resized frame", f'await win.click({initial["points"]["button"]})', errors=("stale_frame",))
    screenshot(engine, "win", resized)
    pad = resized["points"]["pad"]
    run("scroll", f"await win.scroll({pad},120)")
    wait("wheel up", lambda s: s["wheel"] == 1)
    run("consumed frame", f"await win.scroll({pad},120)", errors=("stale_frame",))
    screenshot(engine, "win", resized)
    click = f'await win.click({resized["points"]["button"]})'
    run("visible click", click)
    wait("visible button click", lambda s: s["clicks"] == 2)

    # Capture before adding the second window. No pointer motion or activation.
    screenshot(engine, "win", resized)
    fixture.send_signal(signal.SIGUSR2)
    covered = wait("second window over button", lambda s: s["covered"])
    run("covered click", click)
    clicked = wait("window-local click", lambda s: s["clicks"] == 3)
    check(clicked["intercepted"] == 0 and clicked["active"] == covered["active"],
          "Covered click hit the wrong window or changed activation")
    run("two windows", "const pair=await app.getWindows();"
        f"const target=pair.find(w=>w.title==={json.dumps(title)});"
        f"const cover=pair.find(w=>w.title==={json.dumps(title + ' cover')});await cover.tree()")
    # Re-enumeration retires the old handle without revoking the app grant.
    run("retired handle", "await win.tree()", errors=("stale_window",))
    screenshot(engine, "target", clicked, covered=True)
    fixture.send_signal(signal.SIGUSR2)
    final = wait("cover removal", lambda s: not s["covered"])
    time.sleep(0.15)  # Allow GTK to repaint the exposed client area.
    run("closed window", "await cover.tree()", errors=("stale_window",))
    (directory / "target.png").write_bytes(screenshot(engine, "target", final))
    if os.getenv("UMEKO_TEST_XVFB_DISPLAY") == "1":
        # A new guest with an explicit host grant, on an isolated Xvfb only.
        engine.display = True
        engine.send(dict(id=999,method="reset",params={}))
        check(engine.receive(time.monotonic()+3).get("id")==999,"reset failed")
        run("focus fixture", f"const app=await cua.getApp({json.dumps(engine.aid)});"
            "const active=await app.getWindow(); await active.focus()",approve=True)
        result = run("monitor", "const d=await cua.getDisplay(); inspect(d.screenshotSize)")
        size = json.loads(result[0]["text"])
        def point(name):
            return [int((origin+offset)*size[axis]/extent) for origin,offset,axis,extent in
                    zip(final["origin"],final["points"][name],("width","height"),final["display"])]
        capture = run("screen capture","inspect(await d.screenshot())")
        check(len(capture)==2 and capture[1]["type"]=="image","Missing display PNG")
        run("screen click", f'await d.click({point("entry")})')
        run("duplicate", f'await d.click({point("entry")})',errors=("stale_frame",))
        run("screen key", 'await d.screenshot(); await d.pressKey("End")')
        wait("screen key delivery",lambda s:s["last_key"]=="End")
        run("screen text", 'await d.screenshot(); await d.typeText("测试")')
        wait("screen Unicode delivery",lambda s:s["text"].endswith("测试"))
        run("screen scroll", f'await d.screenshot(); await d.scroll({point("pad")},120)')
        wait("screen scroll delivery",lambda s:s["wheel"]==2)
        run("screen action",f'await d.screenshot(); await d.click({point("button")})')
        result = wait("screen click delivery", lambda s: s["clicks"] == 4)
        check(result.get("button-press-event", 0) and result.get("button-release-event", 0),
              "Expected a balanced physical click")
        engine.send(dict(method="endActivity"))
        run("teardown","inspect(await cua.listDisplays())")
        print("PASS X11 granted display click, scroll, focus, key, Unicode, single-use frames and teardown")
    if not keep_open:
        stop(fixture)
        run("application exit", "await app.getWindows()", errors=("stale_app",))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--keep-open", action="store_true", help="Keep the successful target for review")
    args = parser.parse_args()
    if not os.environ.get("DISPLAY") or os.environ.get("XDG_SESSION_TYPE") == "wayland":
        parser.error("An X11 session is required")
    directory = args.output.resolve()
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if any(directory.iterdir()):
        parser.error("Use a new or empty output directory")
    title = f"Umeko CUA · GTK 3 · {os.getpid()}"
    env = dict(os.environ, XDG_CONFIG_HOME=str(directory / "config"),
               XDG_CACHE_HOME=str(directory / "cache"), GSETTINGS_BACKEND="memory",
               NO_AT_BRIDGE="0")
    with (directory / "fixture.log").open("wb") as log:
        fixture = subprocess.Popen(
            [sys.executable, str(Path(__file__).with_name("linux_fixture.py")),
             "--state", str(directory / "target.json"), "--title", title],
            stdin=subprocess.DEVNULL, stdout=log, stderr=log,
            env=env, start_new_session=True)
    passed = False
    engine = None
    try:
        engine = Serve(args.cli.resolve(strict=True), directory, fixture)
        try:
            exercise(engine, directory, title, args.keep_open)
        finally:
            engine.close()
        passed = True
    finally:
        if not (passed and args.keep_open):
            stop(fixture)
        report = dict(passed=passed, calls=engine.calls if engine else [])
        (directory / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    print(f"PASS serve → GTK 3. Preview saved to {directory / 'target.png'}")


def terminate(signum, _):
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, terminate)
    main()
