"""Opt-in Qt 5 / X11 desktop probe using one disposable QDialog."""
import argparse
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

from desktop_e2e import Serve, check, screenshot, stop, terminate, wait_for


def fixture(directory):
    from PyQt5.QtCore import QTimer, Qt
    from PyQt5.QtWidgets import QApplication, QDialog, QLabel, QLineEdit, QPushButton, QVBoxLayout

    app = QApplication(["umeko-cua-qt"])
    window = QDialog()
    window.setWindowTitle("Umeko CUA Qt 5")
    window.resize(480, 280)
    layout = QVBoxLayout(window)
    entry, locked = QLineEdit(), QLineEdit("Read only")
    entry.setAccessibleName("Editor")
    locked.setAccessibleName("Locked")
    locked.setReadOnly(True)
    button = QPushButton("Confirm")
    state = dict(clicks=0, wheel=0, intercepted=0)

    class Pad(QLabel):
        def wheelEvent(self, event):
            state["wheel"] += event.angleDelta().y()
            event.accept()

    pad = Pad("Scroll here")
    pad.setAlignment(Qt.AlignCenter)
    pad.setStyleSheet("background: #e3f3ef")
    for widget in (entry, locked, button, pad):
        layout.addWidget(widget)
    button.clicked.connect(lambda: state.update(clicks=state["clicks"] + 1))
    cover = QDialog(window, Qt.Dialog | Qt.FramelessWindowHint)
    cover.setWindowTitle("Qt cover")
    guard = QPushButton("Guard", cover)
    guard.clicked.connect(lambda: state.update(intercepted=state["intercepted"] + 1))
    guard.setStyleSheet("background: purple")

    def obscure(*_):
        cover.setGeometry(window.geometry())
        guard.resize(cover.size())
        cover.show()

    def point(widget):
        p = widget.geometry().center()
        return [round(n * window.devicePixelRatioF()) for n in (p.x(), p.y())]

    last = None

    def publish():
        nonlocal last
        scale = window.devicePixelRatioF()
        state.update(width=round(window.width() * scale), height=round(window.height() * scale),
                     points=dict(button=point(button), pad=point(pad)), text=entry.text(),
                     locked=locked.text(), locked_focus=locked.hasFocus(),
                     active=window.isActiveWindow(), covered=cover.isVisible()
                     and cover.geometry().contains(window.mapToGlobal(button.geometry().center())))
        if state == last:
            return
        last = state.copy()
        path = directory / "target.tmp"
        path.write_text(json.dumps(state))
        path.replace(directory / "target.json")

    signal.signal(signal.SIGUSR2, obscure)
    timer = QTimer()
    timer.timeout.connect(publish)
    timer.start(40)
    window.show()
    entry.setFocus()
    app.exec_()


def exercise(engine, directory):
    run = engine.run

    def state():
        check(engine.fixture.poll() is None, "Qt fixture exited")
        path = directory / "target.json"
        return json.loads(path.read_bytes()) if path.exists() else {}

    def wait(label, **expected):
        return wait_for(state, lambda s: expected.items() <= s.items(), label)

    wait("startup", active=True)
    aid = json.dumps(engine.aid)
    query = f"inspect((await cua.listApps()).some(a=>a.id==={aid}))"
    wait_for(lambda: run("discover", query), lambda s: s[0]["text"] == "true", "Qt registration")
    run("consent", f"const app=await cua.getApp({aid});const win=await app.getWindow()", approve=True)
    check(engine.approvals == [True], "Expected a single consent request for the fixture")
    run("read-only", 'await (await win.find({name:"Locked"})).setValue("blocked")',
        errors=("unsupported",))
    run("setValue", 'await (await win.find({name:"Editor"})).setValue("Qt!")')
    wait("value", text="Qt!", locked="Read only")
    run("keyboard", 'await win.pressKey("End");await win.pressKey("Backspace")')
    wait("Backspace", text="Qt")
    run("typeText", 'await win.typeText(" 桌面😀")')
    wait("Unicode", text="Qt 桌面😀")
    run("Tab", 'await win.pressKey("Tab")')
    wait("read-only focus", locked_focus=True)
    run("typeText read-only", 'await win.typeText("blocked")', errors=("unsupported",))
    run("invoke", 'await (await win.find({name:"Confirm"})).invoke()')
    visible = wait("invoke", clicks=1)
    (directory / "qt.png").write_bytes(screenshot(engine, "win", visible))
    click = f'await win.click({visible["points"]["button"]})'
    run("click", click)
    wait("visible click", clicks=2)
    # Qt's XCB backend ignores core wheel buttons with XI 2.1+. Do not report
    # delivery based on XSendEvent alone, or change how the client uses XI2.
    run("capture", "await win.screenshot()")
    run("scroll", f'await win.scroll({visible["points"]["pad"]},120)',
        errors=("unsupported",))
    run("capture", "await win.screenshot()")
    engine.fixture.send_signal(signal.SIGUSR2)
    wait("cover", covered=True, active=False)
    run("covered click", click, errors=("no_focus",))
    run("lost focus", 'await win.pressKey("a")', errors=("no_focus",))
    screenshot(engine, "win", visible, covered=True)
    time.sleep(0.1)  # Let the fixture publish any unexpected events.
    wait("unchanged targets", active=False, covered=True, text="Qt 桌面😀", locked="Read only",
         clicks=2, intercepted=0, wheel=0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if not os.environ.get("DISPLAY") or os.environ.get("XDG_SESSION_TYPE") == "wayland":
        parser.error("An X11 session is required")
    directory = args.output.resolve()
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if any(directory.iterdir()):
        parser.error("Use a new or empty output directory")
    env = dict(os.environ, QT_IM_MODULE="compose", QT_LINUX_ACCESSIBILITY_ALWAYS_ON="1",
               XDG_CONFIG_HOME=str(directory / "config"), XDG_CACHE_HOME=str(directory / "cache"))
    with (directory / "fixture.log").open("wb") as log:
        child = subprocess.Popen([sys.executable, "-B", __file__, "--fixture", str(directory)],
                                 stdout=log, stderr=log, env=env)
    try:
        engine = Serve(args.cli.resolve(strict=True), directory, child)
        try:
            exercise(engine, directory)
        finally:
            engine.close()
            (directory / "report.json").write_text(json.dumps(engine.calls, indent=2))
    finally:
        stop(child)
    print("PASS Qt 5 capture, Unicode, controls and click. Read-only writes, scroll and unfocused input rejected.")


if __name__ == "__main__":
    if "--fixture" in sys.argv:
        fixture(Path(sys.argv[2]))
    else:
        signal.signal(signal.SIGTERM, terminate)
        main()
