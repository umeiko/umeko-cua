"""Run the built serve CLI against one disposable fixture in an isolated session."""
import json
import subprocess
import sys
import time
from pathlib import Path


def gtk_fixture():
    import gi
    gi.require_version("Gtk", "3.0")
    from gi.repository import GLib, Gtk

    GLib.set_prgname("umeko-cua-fixture")
    window = Gtk.Window(title="Umeko CUA fixture")
    box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
    entry = Gtk.Entry()
    entry.get_accessible().set_name("Fixture input")
    locked = Gtk.Entry()
    locked.set_editable(False)
    locked.get_accessible().set_name("Locked input")
    button = Gtk.Button(label="Confirm CUA")
    button.connect("clicked", lambda _: window.set_title("Saved " + entry.get_text() + locked.get_text()))
    for widget in (entry, locked, button):
        box.add(widget)
    window.add(box)
    window.show_all()
    Gtk.main()


def qt_fixture():
    import os

    # Keep the disposable Qt process independent of the user's input method.
    # Some external IM plugins initialize D-Bus before Qt's AT-SPI bridge.
    os.environ["QT_IM_MODULE"] = "compose"
    from PyQt5.QtWidgets import QApplication, QLineEdit, QPushButton, QVBoxLayout, QDialog

    app = QApplication(["umeko-cua-fixture"])
    window = QDialog()
    window.setWindowTitle("Umeko CUA fixture")
    box = QVBoxLayout(window)
    entry = QLineEdit()
    entry.setAccessibleName("Fixture input")
    locked = QLineEdit()
    locked.setReadOnly(True)
    locked.setAccessibleName("Locked input")
    button = QPushButton("Confirm CUA")
    button.clicked.connect(lambda: window.setWindowTitle("Saved " + entry.text() + locked.text()))
    for widget in (entry, locked, button):
        box.addWidget(widget)
    window.show()
    app.exec_()


def stop(proc):
    if proc.poll() is None:
        proc.terminate()
    try:
        proc.wait(3)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()


def smoke(engine, child):
    counter = 0
    approvals = []
    aid = None

    def run(code, *, allow=True, error=None):
        nonlocal counter
        counter += 1

        def send(message):
            print(json.dumps(message), file=engine.stdin, flush=True)

        send(dict(id=counter, method="run", params=dict(code=code)))
        while True:
            response = json.loads(engine.stdout.readline())
            if response.get("method") != "approval":
                break
            params = response["params"]
            if not aid or params["appId"] != aid or child.poll() is not None:
                raise AssertionError("Unexpected application approval request")
            approvals.append(allow)
            send(dict(method="approvalResult", params=dict(requestId=params["requestId"], allowed=allow)))
        assert response["id"] == counter
        if error:
            assert response.get("error", {}).get("code") == error, response.get("error", {}).get("code")
            return
        assert "error" not in response, response.get("error", {}).get("code")
        return response["result"]["content"][0]["text"]

    for _ in range(60):
        if child.poll() is not None:
            raise AssertionError("Fixture exited before registration")
        aid = run(f'inspect((await cua.listApps()).find(a=>a.id.includes("@{child.pid}:"))?.id ?? "")')
        if aid:
            break
        time.sleep(0.1)
    else:
        raise AssertionError("No fixture on accessibility bus")
    lookup = f'await cua.getApp({json.dumps(aid)})'
    run(f'await ({lookup}).getWindows()', allow=False, error="denied")
    run(f'const app = {lookup}')
    for _ in range(30):
        if run('inspect((await app.getWindows()).some(w=>w.title==="Umeko CUA fixture"))') == "true":
            break
        time.sleep(0.1)
    else:
        raise AssertionError("Fixture window missing")
    run('const win=(await app.getWindows()).find(w=>w.title==="Umeko CUA fixture")')
    run('await (await win.find({name:"Locked input"})).setValue("blocked")', error="unsupported")
    run('const old=await win.find({name:"Fixture input"}); await win.tree()')
    run('await old.setValue("expired")', error="stale_snapshot")
    run('await (await win.find({name:"Fixture input"})).setValue("Umeko中文")')
    run('await (await win.find({name:"Confirm CUA"})).invoke()')
    for _ in range(30):
        if run('inspect((await app.getWindows()).some(w=>w.title==="Saved Umeko中文"))') == "true":
            break
        time.sleep(0.1)
    else:
        raise AssertionError("Fixture did not reflect the requested actions")
    stop(child)
    run('await app.getWindows()', error="stale_app")
    assert approvals == [False, True]
    print("PASS", "Qt" if "--qt" in sys.argv else "GTK",
          "serve consent, read-only rejection, stale snapshot, setValue, invoke, title, exit")


if __name__ == "__main__":
    if "--fixture" in sys.argv:
        (qt_fixture if "--qt" in sys.argv else gtk_fixture)()
    else:
        cli = Path(__file__).resolve().parents[2] / "dist" / "cli.js"
        server = subprocess.Popen(["node", str(cli), "serve"], text=True, encoding="utf-8",
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        try:
            fixture = subprocess.Popen([sys.executable, __file__, "--fixture", *sys.argv[1:]])
            try:
                smoke(server, fixture)
            finally:
                stop(fixture)
        finally:
            server.stdin.close()
            try:
                server.wait(3)
            except subprocess.TimeoutExpired:
                stop(server)
