"""Linked into the isolated Linux helper at build time. No GTK import on Wayland."""

import base64
import ctypes
import math
import os
import time
from uuid import uuid4

from umeko_cua import (
    Failure,
    GLib,
    XWindow,
    X11_ERRORS,
    children,
    focused_field,
    gi,
    is_window,
    key_message,
    type_text,
    x11_library,
)


def xclient(window):
    lib = x11_library()
    result = XWindow()
    code = lib.cua_client(window.get_process_id(), (window.get_name() or "").encode(), ctypes.byref(result))
    if code:
        raise Failure(*X11_ERRORS[code])
    return result


def bounds(win):
    return (*win.get_origin()[-2:], win.get_width(), win.get_height())


def wire(width, height):
    scale = min(1, 1024 / max(width, height))
    return max(1, round(width * scale)), max(1, round(height * scale))


class Indicator:
    def __init__(self):
        try:
            import cairo

            gi.require_version("Gtk", "3.0")
            gi.require_version("Gdk", "3.0")
            gi.require_version("GdkX11", "3.0")
            gi.require_version("GdkPixbuf", "2.0")
            from gi.repository import Gdk, GdkPixbuf, GdkX11, Gtk

            self.interp = GdkPixbuf.InterpType.BILINEAR
        except (ImportError, ValueError, OSError) as exc:
            raise Failure(
                "unsupported", "Install GTK 3, python3-gi-cairo and libXtst for X11 control"
            ) from exc
        if not Gtk.init_check()[0] or not isinstance(Gdk.Display.get_default(), GdkX11.X11Display):
            raise Failure("unsupported", "A native X11 display is required")
        self.gdk, self.gtk, self.cairo = Gdk, Gtk, cairo
        self.display = Gdk.Display.get_default()
        self.root = Gdk.get_default_root_window()
        self.scale = self.root.get_scale_factor()
        self.target = self.position = self.frame = self.rect = None
        self.stopped = False
        self.pulse = self.deadline = 0
        loader = GdkPixbuf.PixbufLoader.new_with_type("png")
        loader.set_size(50, 50)
        loader.write(__loader__.get_data(os.path.join(os.path.dirname(__file__), "YanamiPortrait.png")))
        loader.close()
        self.portrait = loader.get_pixbuf()

        def panel(draw, interactive=False):
            w = Gtk.Window(type=Gtk.WindowType.POPUP)
            w.set_accept_focus(False)
            w.set_focus_on_map(False)
            w.set_keep_above(True)
            w.set_app_paintable(True)
            w.connect("draw", draw)
            w.realize()
            if not interactive:
                w.get_window().set_pass_through(True)
            return w

        def rim(_, cr):
            cr.set_source_rgb(0.24, 0.5, 1)
            cr.paint()
            return True

        self.border = [panel(rim) for _ in range(4)]
        self.cursor = panel(self.draw)
        self.cursor.set_size_request(136, 136)
        self.strip = panel(self.draw_strip, True)
        self.strip.set_size_request(236, 36)
        self.strip.add_events(Gdk.EventMask.BUTTON_PRESS_MASK)
        self.strip.connect("button-press-event", self.stop)
        self.panels = [*self.border, self.cursor, self.strip]

    def draw_strip(self, w, cr):
        cr.set_source_rgb(0.09, 0.13, 0.28)
        cr.paint()
        cr.set_source_rgb(0.21, 0.27, 0.40)
        cr.rectangle(174, 5, 54, 26)
        cr.fill()
        cr.set_source_rgb(1, 1, 1)
        cr.set_font_size(13)
        cr.move_to(16, 23)
        cr.show_text("Umeko   ·   Desktop")
        cr.move_to(185, 23)
        cr.show_text("Stop")
        return True

    def draw(self, w, context):
        # A shaped popup works on Xvfb and on desktops without a compositor.
        image = self.cairo.ImageSurface(self.cairo.FORMAT_ARGB32, 136, 136)
        cr = self.cairo.Context(image)
        remaining = self.pulse - time.monotonic()
        if remaining > 0:
            cr.set_source_rgb(0.98, 0.4, 0.62)
            cr.arc(68, 68, 27 - 65 * remaining, 0, 2 * math.pi)
            cr.set_line_width(3)
            cr.stroke()
        if self.position:
            x, y = self.position
            area = self.display.get_monitor_at_point(x, y).get_geometry()
            self.gdk.cairo_set_source_pixbuf(
                cr,
                self.portrait,
                3 if x + 65 > area.x + area.width else 82,
                3 if y + 65 > area.y + area.height else 82,
            )
            cr.paint()
        cr.move_to(68, 68)
        cr.curve_to(70, 66, 72, 66, 75, 67)
        cr.line_to(87, 71)
        cr.curve_to(92, 73, 92, 79, 87, 80)
        cr.curve_to(82, 81, 81, 82, 80, 87)
        cr.curve_to(79, 92, 73, 92, 71, 87)
        cr.line_to(67, 75)
        cr.curve_to(66, 72, 66, 70, 68, 68)
        cr.set_source_rgb(0.04, 0.06, 0.10)
        cr.fill_preserve()
        cr.set_source_rgb(1, 1, 1)
        cr.set_line_width(1.6)
        cr.stroke()
        w.get_window().shape_combine_region(self.gdk.cairo_region_create_from_surface(image), 0, 0)
        context.set_source_surface(image, 0, 0)
        context.paint()
        return True

    def stop(self, *_):
        self.stopped = True
        self.end()

    def check(self):
        if self.stopped:
            raise Failure("denied", "Stopped. Reset this session.")

    def end(self):
        for w in self.panels:
            w.hide()
        self.display.flush()
        self.position = self.target = self.rect = self.frame = None
        self.pulse = self.deadline = 0

    def front(self):
        win = self.root.get_screen().get_active_window()
        return win.get_xid() if win else 0

    def pump(self):
        context = GLib.MainContext.default()
        for _ in range(48):
            if not context.iteration(False):
                break
        if self.pulse:
            self.cursor.queue_draw()
            if self.pulse <= time.monotonic():
                self.pulse = 0
        if self.deadline and self.deadline <= time.monotonic():
            self.end()
        if self.target:
            if self.front() != self.target.get_xid() or not self.target.is_visible():
                self.end()
            elif self.rect != bounds(self.target):
                self.layout(bounds(self.target), None)
        self.display.flush()

    def move(self, x, y):
        self.position = round(x), round(y)
        self.cursor.move(self.position[0] - 68, self.position[1] - 68)
        self.cursor.queue_draw()

    def layout(self, rect, point):
        x, y, w, h = rect
        if self.rect and self.position and self.target:
            self.move(self.position[0] + x - self.rect[0], self.position[1] + y - self.rect[1])
        self.rect = rect
        if not self.position or not (x <= self.position[0] < x + w and y <= self.position[1] < y + h):
            self.move(x + min(32, w // 2), y + min(58, h // 2))
        for panel, (a, b, c, d) in zip(
            self.border, [(x, y, w, 3), (x, y + h - 3, w, 3), (x, y, 3, h), (x + w - 3, y, 3, h)]
        ):
            panel.move(a, b)
            panel.resize(c, d)
        area = self.display.get_monitor_at_point(x + w // 2, y + h // 2).get_workarea()
        left = max(area.x, min(area.x + area.width - 236, x + (w - 236) // 2))
        top = max(area.y + 4, y - 40)
        if point and left - 8 <= point[0] <= left + 244 and top - 8 <= point[1] <= top + 44:
            top = area.y + area.height - 40
        self.strip.move(left, top)
        for panel in self.panels:
            if not panel.get_visible():
                panel.show()

    def show(self, rect, point=None, target=None):
        self.pump()
        self.check()
        if target and target.get_xid() != self.front():
            self.end()
            return
        self.target = target
        self.deadline = time.monotonic() + 60
        self.layout(rect, point)
        self.pump()
        if not point:
            return
        x, y = self.position
        dx, dy = point[0] - x, point[1] - y
        distance = math.hypot(dx, dy)
        start = time.monotonic()
        pos = v = total = steps = 0

        def clamp(n, limit):
            return min(limit, max(-limit, n))

        # Fixed 240 Hz substeps match the macOS PID independent of frame rate.
        animate = self.gtk.Settings.get_default().get_property("gtk-enable-animations")
        while animate and (abs(distance - pos) >= 2.8 or abs(v) >= 18) and time.monotonic() - start < 2.5:
            n = int((time.monotonic() - start) * 240)
            while steps < n:
                error = distance - pos
                total = clamp(total + error / 240, 60) * math.exp(-3 / 240)
                v = clamp(v + clamp(280 * error + 60 * total - 20 * v, 30000) / 240, 1800)
                pos += v / 240
                steps += 1
            self.move(x + dx * pos / distance, y + dy * pos / distance)
            self.pump()
            self.check()
            if self.rect != rect:
                raise Failure("stale_frame", "Window moved during pointer travel")
            time.sleep(1 / 60)
        self.move(*point)
        self.pump()
        self.check()

    def observe_window(self, window, method, p):
        from gi.repository import GdkX11

        try:
            client = xclient(window)
        except Failure:
            self.end()
            if method == "focus":
                raise
            return
        win = GdkX11.X11Window.foreign_new_for_display(self.display, client.xid)
        if not win:
            raise Failure("stale_window", "Select a current window")
        if method == "focus":
            if p.get("screenControl") is not True:
                raise Failure("denied", "Desktop consent required")
            win.focus(self.gdk.CURRENT_TIME)
            self.display.sync()
            self.pump()
            if self.front() != client.xid:
                raise Failure("no_focus", "Window manager did not grant focus")
        point = None
        if method in ("click", "scroll"):
            point = ((client.ax + p["x"]) // self.scale, (client.ay + p["y"]) // self.scale)
        self.show(bounds(win), point, win)

    def monitors(self):
        primary = self.display.get_primary_monitor() or self.display.get_monitor(0)
        for i in range(self.display.get_n_monitors()):
            m = self.display.get_monitor(i)
            r = m.get_geometry()
            width, height = wire(r.width * self.scale, r.height * self.scale)
            yield (
                dict(
                    id=str(i),
                    name=m.get_model() or "Display " + str(i + 1),
                    primary=m == primary,
                    width=width,
                    height=height,
                ),
                (r.x, r.y, r.width, r.height),
            )

    def capture(self, rect):
        # The X11 root includes override-redirect windows. Unmap only for
        # the synchronous readback, retaining the animation and target.
        x, y, width, height = rect

        def overlaps(panel):
            a, b, w, h = bounds(panel.get_window())
            return x < a + w and a < x + width and y < b + h and b < y + height

        visible = [w for w in self.panels if w.get_visible() and overlaps(w)]
        try:
            for panel in visible:
                panel.hide()
            self.display.sync()
            # Non-composited window managers must repaint newly exposed pixels.
            if visible:
                time.sleep(0.045)
            pixels = self.gdk.pixbuf_get_from_window(self.root, *rect)
            if not pixels:
                raise Failure("capture_failed", "Unable to read X11 display")
            return pixels
        finally:
            for panel in visible:
                panel.show()
            self.display.flush()

    def stack(self):
        return [
            (w.get_xid(), bounds(w))
            for w in (self.root.get_screen().get_window_stack() or [])
            if w.is_visible() and not w.is_destroyed()
        ]

    def focused(self, desktop, active):
        # Resolve through XRes, never a client-supplied PID or an app name alone.
        for _, app in desktop.apps():
            for w in children(app):
                if not is_window(w.get_role()):
                    continue
                try:
                    client = xclient(w)
                except Failure:
                    continue
                if client.xid == active:
                    return w, focused_field(w, editable=False)
        raise Failure("no_focus", "Focus a public control first")

    def request(self, method, p, desktop):
        if p.get("screenControl") is not True or p.get("continuousActivity") is not True:
            raise Failure("denied", "Desktop consent required")
        if method == "listDisplays":
            return [info for info, _ in self.monitors()]
        selected = next((pair for pair in self.monitors() if pair[0]["id"] == p["displayId"]), None)
        if not selected:
            raise Failure("stale_display", "Select a connected display")
        info, rect = selected
        lib = x11_library()
        lib.cua_focus.restype = ctypes.c_ulong
        old, self.frame = self.frame, None
        stale = Failure("stale_frame", "Display changed. Inspect a fresh screenshot.")
        if method == "displayScreenshot":
            if rect[2] * rect[3] * self.scale**2 > 36000000:
                raise Failure("capture_too_large", "Display exceeds 36 megapixels")
            active, focus = self.front(), lib.cua_focus()
            stack = self.stack()
            pixels = self.capture(rect)
            if (self.front(), lib.cua_focus(), self.stack()) != (active, focus, stack):
                raise stale
            preview = pixels.scale_simple(info["width"], info["height"], self.interp)
            ok, data = preview.save_to_bufferv("png", [], [])
            if not ok:
                raise Failure("capture_failed", "PNG conversion failed")
            self.show(rect)
            token = uuid4().hex
            self.frame = token, info, rect, active, focus, stack, pixels, time.monotonic()
            return dict(
                displayId=info["id"],
                width=info["width"],
                height=info["height"],
                frameId=token,
                mimeType="image/png",
                data=base64.b64encode(data).decode("ascii"),
            )
        if not old or old[:3] != (p["frameId"], info, rect):
            raise Failure("stale_frame", "Missing current screen token")
        _, _, _, active, focus, stack, pixels, created = old

        def validate():
            self.pump()
            self.check()
            if (
                time.monotonic() - created >= 60
                or self.front() != active
                or lib.cua_focus() != focus
                or selected not in list(self.monitors())
            ):
                raise Failure("stale_frame", "Focus or monitor changed before dispatch")

        validate()
        desktop.frames.clear()
        desktop.snapshots.clear()
        key = None
        mask = delta = x = y = expected = 0
        if method in ("displayClick", "displayScroll"):
            if not (0 <= p["x"] < info["width"] and 0 <= p["y"] < info["height"]):
                raise Failure("invalid_params", "Outside displayed image")
            x = rect[0] + int((p["x"] + 0.5) * rect[2] / info["width"])
            y = rect[1] + int((p["y"] + 0.5) * rect[3] / info["height"])
            self.show(rect, (x, y))

            def hit(items):
                return next(
                    (
                        (wid, b)
                        for wid, b in reversed(items)
                        if b[0] <= x < b[0] + b[2] and b[1] <= y < b[1] + b[3]
                    ),
                    None,
                )

            surface = hit(stack)
            if not surface:
                raise Failure("stale_frame", "Choose a point inside a visible application window")
            if hit(self.stack()) != surface:
                raise Failure("stale_frame", "Target moved or is covered")
            expected = surface[0]
            a, b = max(rect[0], x - 8), max(rect[1], y - 8)
            w, h = min(17, rect[0] + rect[2] - a), min(17, rect[1] + rect[3] - b)
            before = pixels.new_subpixbuf(
                (a - rect[0]) * self.scale, (b - rect[1]) * self.scale, w * self.scale, h * self.scale
            )
            after = self.capture((a, b, w, h))
            previous, current = before.get_pixels(), after.get_pixels()
            for i in range(h * self.scale):
                length = w * self.scale * before.get_n_channels()
                start, end = i * before.get_rowstride(), i * after.get_rowstride()
                if previous[start : start + length] != current[end : end + length]:
                    raise Failure("stale_frame", "Pixels changed at the chosen point")
            x, y = x * self.scale, y * self.scale
            delta = p["delta"] if method == "displayScroll" else 0
        elif method in ("displayPressKey", "displayTypeText"):
            surface = next((b for wid, b in stack if wid == active), None)
            if not surface or self.display.get_monitor_at_point(
                surface[0] + surface[2] // 2, surface[1] + surface[3] // 2
            ) != self.display.get_monitor(int(info["id"])):
                raise Failure("no_focus", "Focus a control on the selected display")
            window, node = self.focused(desktop, active)
            validate()
            if focused_field(window, editable=False) != node:
                raise stale
            if method == "displayTypeText":
                type_text(window, p["text"])
                return {"dispatched": True}
            key, mask = key_message(p)
        else:
            raise Failure("unsupported", "Unknown display operation")
        validate()
        # XTranslateCoordinates uses bounding shapes, including the pointer
        # artwork, even though the panel has an empty input shape. Exclude
        # that one popup from the final synchronous X server hit test.
        if key is None:
            self.cursor.hide()
            self.display.sync()
        try:
            code = lib.cua_desktop_event(
                ctypes.c_ulong(active),
                ctypes.c_ulong(focus),
                ctypes.c_ulong(expected),
                x,
                y,
                delta,
                key,
                mask,
            )
        finally:
            if key is None and not self.stopped:
                self.cursor.show()
        if code:
            raise Failure(*X11_ERRORS[code])
        if key is None:
            self.pulse = time.monotonic() + 0.27
        return {"dispatched": True}
