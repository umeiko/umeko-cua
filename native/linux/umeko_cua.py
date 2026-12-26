"""Window-scoped AT-SPI adapter. Run inside a local graphical D-Bus session."""
import json
import os
import sys
from uuid import uuid4

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi, GLib

MAX_NODES = 1000
MAX_CHILDREN = 256


class Failure(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def children(node):
    for index in range(min(MAX_CHILDREN, node.get_child_count())):
        child = node.get_child_at_index(index)
        if child is not None:
            yield child


def identity(app):
    pid = app.get_process_id()
    if pid <= 0:
        raise Failure("stale_app", "Invalid application PID")
    # PID alone is reusable. Bind this grant to the executable and start time.
    with open(f"/proc/{pid}/stat", encoding="utf-8", errors="replace") as stream:
        started = stream.read().rsplit(")", 1)[1].split()[19]
    return f"{os.readlink(f'/proc/{pid}/exe')}@{pid}:{started}"


def attached(node, window):
    for _ in range(50):
        if node is None or node.get_role() == Atspi.Role.PASSWORD_TEXT:
            break
        if node == window:
            return True
        node = node.get_parent()
    return False


class Desktop:
    def __init__(self):
        self.windows = {}
        self.snapshot = None

    @staticmethod
    def apps():
        desktop = Atspi.get_desktop(0)
        if desktop is None:
            raise Failure("unavailable", "AT-SPI desktop not available in this session")
        for app in children(desktop):
            try:
                aid = identity(app)
            except (GLib.Error, OSError, Failure, IndexError):
                continue
            yield aid, app

    def observe(self, window_id, root):
        self.snapshot = None
        elements, refs, pending = [], {}, [(root, None, 0)]
        truncated = False
        visited = set()
        while pending and len(elements) < MAX_NODES:
            node, parent_id, depth = pending.pop()
            if node in visited:
                continue
            visited.add(node)
            try:
                password = node.get_role() == Atspi.Role.PASSWORD_TEXT
                if password:
                    continue
                eid = str(len(elements))
                elements.append({"id": eid, "role": node.get_role_name(),
                                 "name": (node.get_name() or "")[:512], "parentId": parent_id})
                refs[eid] = node
                if depth < 24:
                    truncated |= node.get_child_count() > MAX_CHILDREN
                    for child in reversed(list(children(node))):
                        pending.append((child, eid, depth+1))
                elif node.get_child_count():
                    truncated = True
            except GLib.Error:
                truncated = True
        token = uuid4().hex
        self.snapshot = (window_id, token, refs)
        return {"snapshotId": token, "elements": elements, "truncated": truncated or bool(pending)}

    def handle(self, method, params):
        if method == "listApps":
            return [{"id": aid, "name": (app.get_name() or aid)[:512]} for aid, app in self.apps()]
        if method not in ("getWindows", "tree", "invoke", "setValue"):
            raise Failure("unsupported", "Linux currently supports only AT-SPI observations and semantic actions")
        aid = params["appId"]
        app = next((app for key, app in self.apps() if key == aid), None)
        if not app:
            raise Failure("stale_app", "Select a running application again")
        if method == "getWindows":
            self.windows = {k: v for k, v in self.windows.items() if v[0] != aid}
            result = []
            for window in children(app):
                if window.get_role() not in (Atspi.Role.WINDOW, Atspi.Role.DIALOG, Atspi.Role.FRAME, Atspi.Role.ALERT):
                    continue
                wid = uuid4().hex
                self.windows[wid] = (aid, window)
                result.append({"id": wid, "title": (window.get_name() or "")[:1024]})
            return result
        wid = params["windowId"]
        owner, window = self.windows.get(wid, (None, None))
        if owner != aid or window not in children(app):
            raise Failure("stale_window", "Select a window of this application again")
        if method == "tree":
            return self.observe(wid, window)
        if not self.snapshot or self.snapshot[:2] != (wid, params["snapshotId"]):
            raise Failure("stale_snapshot", "Read a fresh tree first")
        node = self.snapshot[2].get(params["elementId"])
        self.snapshot = None
        if (not node or node.get_process_id() != app.get_process_id() or
                node.get_role() == Atspi.Role.PASSWORD_TEXT or not attached(node, window)):
            raise Failure("stale_element", "Element no longer belongs to this window")
        if method == "setValue":
            states = node.get_state_set()
            if (not states or not states.contains(Atspi.StateType.EDITABLE)
                    or states.contains(Atspi.StateType.READ_ONLY)
                    or not states.contains(Atspi.StateType.ENABLED)
                    or 'EditableText' not in node.get_interfaces()):
                raise Failure("unsupported", "The element does not accept editable text")
            if not node.set_text_contents(params["value"]):
                raise Failure("action_failed", "The text change was not dispatched")
        else:
            action = node if 'Action' in node.get_interfaces() else None
            if action is None or not action.get_n_actions():
                raise Failure("unsupported", "The element has no default action")
            if not action.do_action(0):
                raise Failure("action_failed", "The default action was not dispatched")
        return {"dispatched": True}


def main():
    try:
        desktop = Desktop() if Atspi.init() == 0 else None
    except (GLib.Error, RuntimeError):
        desktop = None
    for line in sys.stdin:
        rid = None
        try:
            request = json.loads(line)
            rid = request["id"]
            if desktop is None:
                raise Failure("unavailable", "AT-SPI initialization failed in this session")
            reply = {"id": rid, "result": desktop.handle(request["method"], request["params"])}
        except Failure as exc:
            reply = {"id": rid, "error": {"code": exc.code, "message": str(exc)}}
        except (ValueError, TypeError, KeyError, AttributeError, IndexError):
            reply = {"id": rid, "error": {"code": "invalid_params", "message": "Invalid native request"}}
        except (GLib.Error, OSError, RuntimeError):
            reply = {"id": rid, "error": {"code": "native_error", "message": "AT-SPI call failed, refresh the window"}}
        print(json.dumps(reply, ensure_ascii=True), flush=True)


if __name__ == "__main__":
    main()
