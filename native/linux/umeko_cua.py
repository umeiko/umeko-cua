"""Window-scoped AT-SPI and separately granted X11 display adapter. Run inside a local graphical D-Bus session."""
import base64
import ctypes
import functools
import json
import os
import select
import sys
import time
from uuid import uuid4

try:
    import gi

    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi, GLib
    BusError = GLib.Error
except (ImportError, ValueError, OSError):
    # Still answer requests if this machine lacks the optional system bindings.
    Atspi = None
    BusError = RuntimeError

MAX_NODES = 1000
MAX_CHILDREN = 256
MAX_DEPTH = 24
MAX_TEXT = 65536
MAX_SNAPSHOTS = 8
MAX_REQUEST = 1024 * 1024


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


def is_window(role):
    return role in (Atspi.Role.WINDOW, Atspi.Role.DIALOG, Atspi.Role.FRAME, Atspi.Role.ALERT)


def attached(node, window):
    pid = window.get_process_id()
    for _ in range(MAX_DEPTH + 1):
        if node is None or node.get_process_id() != pid:
            break
        role = node.get_role()
        if role == Atspi.Role.PASSWORD_TEXT:
            break
        if node == window:
            return True
        if is_window(role):
            break
        node = node.get_parent()
    return False


def walk(window, visit):
    """Bound attempted reads, including duplicate, protected and missing children."""
    seen = set()
    pid = window.get_process_id()
    deadline = time.monotonic() + 5
    remaining = MAX_NODES - 1  # The root consumes one visit.
    truncated = False

    def descend(node, parent, depth):
        nonlocal remaining, truncated
        if node in seen:
            return
        seen.add(node)
        try:
            if node.get_process_id() != pid:
                return
            role = node.get_role()
            if role == Atspi.Role.PASSWORD_TEXT or (depth and is_window(role)):
                return
            parent_id = visit(node, parent)
            count = node.get_child_count()
            if count < 0 or count > MAX_CHILDREN or (depth == MAX_DEPTH and count):
                truncated = True
            if depth < MAX_DEPTH:
                for index in range(min(count, MAX_CHILDREN)):
                    if remaining <= 0 or time.monotonic() >= deadline:
                        truncated = True
                        break
                    remaining -= 1
                    child = node.get_child_at_index(index)
                    if child is not None:
                        descend(child, parent_id, depth + 1)
                    else:
                        truncated = True
        except BusError:
            truncated = True

    descend(window, None, 0)
    return truncated


def live_states(node):
    # Qt 5 does not reliably emit state-change events for the old focus owner.
    # Older AT-SPI versions only expose the recursive cache invalidator.
    if hasattr(node, "clear_cache_single"):
        node.clear_cache_single()
    else:
        node.clear_cache()
    return node.get_state_set()


def require_editable(node, *, focused=False):
    states = live_states(node)
    flags = Atspi.StateType
    if (not states or not states.contains(flags.EDITABLE) or states.contains(flags.READ_ONLY)
            or not states.contains(flags.ENABLED) or states.contains(flags.DEFUNCT)
            or 'EditableText' not in node.get_interfaces()
            or (focused and (not states.contains(flags.FOCUSED) or 'Text' not in node.get_interfaces()))):
        raise Failure("unsupported", "The element does not accept editable text")


def focused_field(window, *, editable=True):
    candidates = []

    def collect(node, _):
        states = live_states(node)
        if states and states.contains(Atspi.StateType.FOCUSED):
            candidates.append(node)

    if walk(window, collect) or len(candidates) != 1:
        raise Failure("unsupported" if editable else "no_focus",
                      "Cannot identify a unique focused control")
    node = candidates[0]
    if not attached(node, window):
        raise Failure("stale_element", "The focused field no longer belongs to the window")
    if editable:
        require_editable(node, focused=True)
    return node


def check_text(text):
    if not isinstance(text, str) or "\x00" in text or len(text) > MAX_TEXT:
        raise Failure("invalid_params", "Invalid text")
    try:
        units = len(text.encode("utf-16-le")) // 2
    except UnicodeError as exc:
        raise Failure("invalid_params", "Invalid Unicode text") from exc
    if units > MAX_TEXT:
        raise Failure("invalid_params", "Text exceeds the protocol limit")
    return units


def selection_range(node):
    # PyGObject's node.get_selection() resolves to Accessible.get_selection,
    # so explicitly request the Text interface here.
    selection = Atspi.Text.get_selection(node, 0)
    if not selection:
        raise Failure("unsupported", "Cannot read the text selection")
    return sorted((selection.start_offset, selection.end_offset))


def type_text(window, text):
    units = check_text(text)
    node = focused_field(window)
    if not text:
        return
    count = node.get_character_count()
    caret = node.get_caret_offset()
    selections = node.get_n_selections()
    app = node.get_application()
    toolkit = app.get_toolkit_name() if app else None
    if not toolkit:
        raise Failure("unsupported", "Unknown text field toolkit")
    qt = toolkit == "Qt"
    if not 0 <= caret <= count or selections not in (0, 1):
        raise Failure("unsupported", "Cannot determine the text insertion point")
    start = end = caret
    if selections:
        # Replace in one call. Deleting first would lose the selection if
        # insertion failed. Do not rewrite rich text or an unbounded document.
        states = live_states(node)
        single_line = states.contains(Atspi.StateType.SINGLE_LINE) or (
            qt and not states.contains(Atspi.StateType.MULTI_LINE))
        if not single_line or count > MAX_TEXT:
            raise Failure("unsupported", "Cannot safely replace this selection")
        start, end = selection_range(node)
        if not 0 <= start < end <= count:
            raise Failure("unsupported", "Invalid text selection")
        prefix = Atspi.Text.get_text(node, 0, start) if start else ""
        suffix = Atspi.Text.get_text(node, end, count) if end < count else ""
        def units_in(value):
            return len(value.encode("utf-16-le")) // 2 if qt else len(value)

        if (prefix is None or suffix is None or units_in(prefix) != start
                or units_in(suffix) != count - end):
            raise Failure("unsupported", "Cannot read the text around the selection")
        current = Atspi.Text.get_text(node, 0, count)
        if (current is None or units_in(current) != count or not current.startswith(prefix)
                or not current.endswith(suffix)):
            raise Failure("stale_element", "The text around the selection changed")
        replacement = prefix + text + suffix
        check_text(replacement)
    if (not attached(node, window) or node.get_character_count() != count
            or node.get_caret_offset() != caret or node.get_n_selections() != selections
            or (selections and selection_range(node) != [start, end])):
        raise Failure("stale_element", "The focused field changed before insertion")
    require_editable(node, focused=True)
    if selections:
        ok = node.set_text_contents(replacement)
    else:
        # GTK consumes UTF-8 bytes, whereas Qt 5 uses the supplied length
        # to resize a QString. Passing a byte count can append garbage.
        length = units if qt else len(text.encode("utf-8"))
        ok = node.insert_text(caret, text, length)
    if not ok:
        raise Failure("action_failed", "Text insertion was not dispatched")
    # Caret offsets use the toolkit's character units too.
    inserted = node.get_character_count() - count + end - start
    if inserted not in (len(text), units):
        raise Failure("uncertain", "The control may have modified the text. Observe before retrying")
    if (not attached(node, window) or not live_states(node).contains(Atspi.StateType.FOCUSED)
            or not node.set_caret_offset(start + inserted)):
        raise Failure("uncertain", "Text was dispatched but the caret could not be moved")


class XWindow(ctypes.Structure):
    _fields_ = [("xid", ctypes.c_ulong), ("width", ctypes.c_int), ("height", ctypes.c_int),
                ("ax", ctypes.c_int), ("ay", ctypes.c_int),
                ("aw", ctypes.c_int), ("ah", ctypes.c_int)]


X11_ERRORS = {
    1: ("unsupported", "Cannot verify a unique mapped X11 client for this window"),
    2: ("stale_window", "Window disappeared or changed during capture"),
    3: ("window_obscured", "This desktop needs the entire client area visible for capture"),
    4: ("capture_too_large", "Client area or PNG exceeds the capture limit"),
    5: ("native_error", "X11 operation failed. Observe before retrying"),
    6: ("stale_frame", "Window changed. Capture a fresh frame"),
    7: ("invalid_params", "Invalid client position or wheel delta"),
    8: ("no_focus", "The focus is outside this window"),
    9: ("dispatch_failed", "The X server did not accept the window message"),
}


@functools.lru_cache(maxsize=1)
def x11_library():
    try:
        helper = getattr(__loader__, "archive", __file__)
        lib = ctypes.CDLL(os.path.join(os.path.dirname(os.path.realpath(helper)), "umeko-cua-x11.so"))
        lib.cua_x11.argtypes = [
            ctypes.c_int, ctypes.c_char_p, ctypes.POINTER(XWindow), ctypes.c_char_p,
            ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
            ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_size_t),
        ]
        lib.cua_x11.restype = ctypes.c_int
        lib.free_png.argtypes = [ctypes.c_void_p]
        lib.free_png.restype = None
        return lib
    except (OSError, AttributeError):
        raise Failure("unsupported", "X11 helper or runtime libraries unavailable")


def key_message(params):
    names = {
        "backspace": "BackSpace", "tab": "Tab", "enter": "Return", "escape": "Escape",
        "space": "space", "pageup": "Page_Up", "pagedown": "Page_Down", "end": "End",
        "home": "Home", "arrowleft": "Left", "arrowup": "Up", "arrowright": "Right",
        "arrowdown": "Down", "insert": "Insert", "delete": "Delete",
    }
    key = params["key"].lower()
    name = names.get(key)
    if len(key) == 1 and key.isascii() and key.isalnum():
        name = key
    if not name:
        raise Failure("unsupported", "Unsupported key for directed input")
    state = 0
    for mod in params.get("modifiers", []):
        mask = {"shift": 1, "control": 4, "ctrl": 4, "alt": 8}.get(mod.lower())
        if not mask or state & mask:
            raise Failure("unsupported", "Unknown or repeated modifier")
        state |= mask
    return name.encode("ascii"), state


def x11_request(method, window, params, frames, apps):
    wid = params["windowId"]
    last = frames.pop(wid, None)
    if not x11_session():
        raise Failure("unsupported", "Window capture and directed events require a native X11 session")
    lib = x11_library()
    frame = XWindow()
    key = None
    x = y = delta = 0
    capture = method == "screenshot"
    require_focus = False
    focused = None
    if method == "pressKey":
        key, x = key_message(params)
        focused = focused_field(window, editable=False)
    title = window.get_name()
    if not title or "\x00" in title:
        raise Failure("unsupported", "Window has no verifiable title")
    # A client title is only a discriminator inside an already verified PID.
    # Both the live accessibility roots and the X server must agree uniquely.
    found = False
    for app in apps:
        if not 0 <= app.get_child_count() <= MAX_CHILDREN:
            raise Failure("unsupported", "Cannot verify all top-level windows")
        for other in children(app):
            if other == window:
                found = True
            elif is_window(other.get_role()) and other.get_name() == title:
                raise Failure("unsupported", "Multiple accessible windows have this title")
    if not found or window.get_name() != title:
        raise Failure("stale_window", "The accessible window changed")
    pid = window.get_process_id()
    if method in ("click", "scroll"):
        if not last or last[:2] != (params["frameId"], title):
            raise Failure("stale_frame", "Capture a new window frame")
        frame = last[2]
        x, y = params["x"], params["y"]
        if not all(type(v) is int and 0 <= v <= 65535 for v in (x, y)):
            raise Failure("invalid_params", "Invalid client position")
        if method == "scroll":
            delta = params["delta"]
            if type(delta) is not int or not delta or abs(delta) > 12000:
                raise Failure("invalid_params", "Expected a nonzero wheel delta in [-12000, 12000]")
        # Qt's xcb plugin can activate an unfocused window on click and
        # ignores core wheel messages under XI 2.1. Never switch to XTEST.
        toolkit = window.get_application().get_toolkit_name()
        require_focus = toolkit != "gtk"
        if toolkit == "Qt" and method == "scroll":
            raise Failure("unsupported", "Cannot deliver a directed wheel event reliably to Qt")
    box = window.get_extents(Atspi.CoordType.SCREEN)
    if not box or box.width <= 0 or box.height <= 0:
        raise Failure("unsupported", "No verifiable accessible screen bounds")
    frame.ax, frame.ay, frame.aw, frame.ah = box.x, box.y, box.width, box.height
    if focused is not None:
        states = live_states(focused)
        if (not states or not states.contains(Atspi.StateType.FOCUSED)
                or not states.contains(Atspi.StateType.ENABLED)
                or states.contains(Atspi.StateType.DEFUNCT) or not attached(focused, window)):
            raise Failure("no_focus", "Control lost focus before dispatch")
    data, length = ctypes.c_void_p(), ctypes.c_size_t()
    try:
        code = lib.cua_x11(pid, title.encode(), ctypes.byref(frame), key, x, y, delta, require_focus,
                           ctypes.byref(data) if capture else None, ctypes.byref(length))
        if code:
            raise Failure(*X11_ERRORS.get(code, X11_ERRORS[5]))
        if not capture:
            return {"dispatched": True}
        token = uuid4().hex
        result = dict(frameId=token, width=frame.width, height=frame.height, mimeType="image/png",
                      data=base64.b64encode(ctypes.string_at(data, length.value)).decode("ascii"))
        # Keep only the current frame identity and dimensions, never its pixels.
        frames[wid] = (token, title, frame)
        return result
    finally:
        if data.value:
            lib.free_png(data)


def x11_session():
    return bool(os.getenv("DISPLAY") and not os.getenv("WAYLAND_DISPLAY")
                and os.getenv("XDG_SESSION_TYPE", "").lower() != "wayland")


def new_indicator():
    # Imported only for interactive X11 desktop sessions.
    from screen import Indicator
    return Indicator()


class Desktop:
    def __init__(self):
        self.windows = {}
        self.frames = {}
        self.snapshots = {}
        self.indicator = None

    @staticmethod
    def apps():
        # Drain registry changes between requests without running a nested loop.
        context = GLib.MainContext.default()
        for _ in range(64):
            if not context.iteration(False):
                break
        desktop = Atspi.get_desktop(0)
        if desktop is None:
            raise Failure("unavailable", "AT-SPI desktop not available in this session")
        for app in children(desktop):
            try:
                if app.get_process_id() == os.getpid():
                    continue
                aid = identity(app)
            except (BusError, OSError, Failure, IndexError):
                continue
            yield aid, app

    def observe(self, window_id, root):
        self.snapshots.pop(window_id, None)
        elements, refs = [], {}

        def describe(node, parent_id):
            eid = str(len(elements))
            name = (node.get_name() or "")[:512]
            role = node.get_role_name()
            elements.append({"id": eid, "role": role, "name": name, "parentId": parent_id})
            refs[eid] = (node, role, name)
            return eid

        truncated = walk(root, describe)
        token = uuid4().hex
        if len(self.snapshots) >= MAX_SNAPSHOTS:
            del self.snapshots[next(iter(self.snapshots))]
        self.snapshots[window_id] = (token, refs)
        return {"snapshotId": token, "elements": elements, "truncated": truncated}

    def handle(self, method, params):
        if method == "endActivity":
            if self.indicator:
                self.indicator.end()
            return {"ended": True, "stopped": bool(self.indicator and self.indicator.stopped)}
        if self.indicator:
            self.indicator.pump()
            self.indicator.check()
        continuous = params.get("continuousActivity") is True and x11_session()
        if method == "listDisplays" or method.startswith("display"):
            if not continuous or params.get("screenControl") is not True:
                raise Failure("denied", "Display control requires X11 and desktop consent")
            if not self.indicator:
                self.indicator = new_indicator()
            return self.indicator.request(method, params, self)
        if method == "focus" and (not continuous or params.get("screenControl") is not True):
            raise Failure("denied", "Focus requires desktop consent")
        if method == "listApps":
            names = {}
            for aid, app in self.apps():
                try:
                    names[aid] = (app.get_name() or names.get(aid) or aid)[:512]
                except BusError:
                    continue  # The application exited during discovery.
            return [{"id": aid, "name": name} for aid, name in names.items()]
        if method not in ("getWindows", "focus", "tree", "invoke", "setValue", "typeText",
                          "screenshot", "click", "scroll", "pressKey"):
            raise Failure("unsupported", "Unknown desktop operation")
        aid = params["appId"]
        if method == "getWindows":
            self.windows = {k: v for k, v in self.windows.items() if v[0] != aid}
            self.frames = {k: v for k, v in self.frames.items() if k in self.windows}
            self.snapshots = {k: v for k, v in self.snapshots.items() if k in self.windows}
        # Qt's GTK platform theme may register a second, empty AT-SPI root
        # under the same executable, PID and start time. Check all such roots.
        apps = [app for key, app in self.apps() if key == aid]
        if not apps:
            raise Failure("stale_app", "Select a running application again")
        # Query live children, names and roles. libatspi needs state caching
        # during registry callbacks to avoid re-entering DBus dispatch.
        for app in apps:
            app.set_cache_mask(Atspi.Cache.STATES)
        candidates = (child for app in apps for child in children(app)
                      if child.get_process_id() == app.get_process_id())
        if method == "getWindows":
            result = []
            windows = {}
            seen = set()
            for window in candidates:
                if window in seen or not is_window(window.get_role()):
                    continue
                seen.add(window)
                wid = uuid4().hex
                windows[wid] = (aid, window)
                result.append({"id": wid, "title": (window.get_name() or "")[:1024]})
                if len(result) == 4096:
                    break
            self.windows.update(windows)
            return result
        wid = params["windowId"]
        owner, window = self.windows.get(wid, (None, None))
        if owner != aid or window not in candidates or not is_window(window.get_role()):
            raise Failure("stale_window", "Select a window of this application again")
        if continuous and not self.indicator:
            try:
                self.indicator = new_indicator()
            except Failure:
                # Preserve the original AT-SPI and window-only transport on
                # minimal installations. Never silently grant desktop input.
                if method == "focus":
                    raise
                continuous = False
        if continuous:
            if method not in ("tree", "screenshot"):
                self.indicator.frame = None
            self.indicator.observe_window(window, method, params)
            self.indicator.check()
            if method == "focus":
                self.frames.pop(wid, None)
                self.snapshots.pop(wid, None)
                return {"dispatched": True}
        if method == "tree":
            return self.observe(wid, window)
        if method in ("screenshot", "click", "scroll", "pressKey"):
            if method != "screenshot":
                self.snapshots.pop(wid, None)
            result = x11_request(method, window, params, self.frames, apps)
            if continuous:
                if method == "screenshot":
                    result["active"] = self.indicator.target is not None
                elif method in ("click", "scroll"):
                    self.indicator.pulse = time.monotonic() + .27
            return result
        self.frames.pop(wid, None)
        if method == "typeText":
            self.snapshots.pop(wid, None)
            type_text(window, params["text"])
            return {"dispatched": True}
        snapshot = self.snapshots.get(wid)
        if not snapshot or snapshot[0] != params["snapshotId"]:
            raise Failure("stale_snapshot", "Read a fresh tree first")
        ref = self.snapshots.pop(wid)[1].get(params["elementId"])
        if not ref:
            raise Failure("stale_element", "Unknown element")
        node, role, name = ref
        if (not attached(node, window) or node.get_role_name() != role
                or (node.get_name() or "")[:512] != name):
            raise Failure("stale_element", "Element changed or no longer belongs to this window")
        if method == "setValue":
            check_text(params["value"])
            require_editable(node)
            if not node.set_text_contents(params["value"]):
                raise Failure("action_failed", "The text change was not dispatched")
        else:
            states = live_states(node)
            if (not states or not states.contains(Atspi.StateType.ENABLED)
                    or states.contains(Atspi.StateType.DEFUNCT)
                    or 'Action' not in node.get_interfaces() or node.get_n_actions() <= 0):
                raise Failure("unsupported", "The element has no default action")
            if not node.do_action(0):
                raise Failure("action_failed", "The default action was not dispatched")
        return {"dispatched": True}


def main():
    try:
        desktop = Desktop() if Atspi and Atspi.init() == 0 else None
        if desktop:
            Atspi.set_timeout(500, 1000)
    except (BusError, RuntimeError):
        desktop = None
    stream = getattr(sys.stdin, "buffer", sys.stdin)
    while True:
        # Serve Stop, focus changes and idle teardown between model cells.
        if desktop and desktop.indicator and desktop.indicator.deadline:
            desktop.indicator.pump()
            if not select.select([stream], [], [], .04)[0]:
                continue
        line = stream.readline(MAX_REQUEST + 1)
        if not line:
            break
        rid = None
        try:
            if len(line) > MAX_REQUEST:
                # The host never sends oversized records. Close instead of
                # interpreting the remainder as another request.
                return
            request = json.loads(line)
            if type(request["id"]) is not int or not isinstance(request["params"], dict):
                raise ValueError
            rid = request["id"]
            if desktop is None:
                raise Failure("unavailable", "AT-SPI initialization failed in this session")
            reply = {"id": rid, "result": desktop.handle(request["method"], request["params"])}
        except Failure as exc:
            reply = {"id": rid, "error": {"code": exc.code, "message": str(exc)}}
        except (ValueError, TypeError, KeyError, AttributeError, IndexError, OverflowError, RecursionError):
            reply = {"id": rid, "error": {"code": "invalid_params", "message": "Invalid native request"}}
        except (BusError, OSError, RuntimeError):
            reply = {"id": rid, "error": {"code": "native_error", "message": "AT-SPI call failed, refresh the window"}}
        print(json.dumps(reply, ensure_ascii=True), flush=True)


if __name__ == "__main__":
    main()
