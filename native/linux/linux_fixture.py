#!/usr/bin/env python3
"""A real GTK 3 X11 target. Only events delivered to this window update its state."""
import argparse
import json
import os
import signal
import tempfile
from pathlib import Path

os.environ["GDK_BACKEND"] = "x11"
os.environ["GTK_CSD"] = "0"

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
gi.require_version("GdkX11", "3.0")
from gi.repository import Gdk, GdkX11, GLib, Gtk  # GdkX11 provides get_xid()


CSS = b"""
window { background: #f6f8fb; color: #192c43; font: 11pt Sans; }
#brand { font: bold 10pt Sans; color: #09695d; }
#heading { font: bold 18pt Sans; }
#pad { background: #e3f3ef; color: #146558; border: 1px dashed #73b4ab;
       border-radius: 12px; font-weight: bold; }
#status { color: #4c6177; }
#cover { background: #8c3db0; color: white; }
entry { background: white; color: #192c43; padding: 7px 11px; border-radius: 8px; }
button { background: #145f58; color: white; border: 0; border-radius: 8px;
         padding: 9px 18px; font-weight: bold; text-shadow: none; }
button:hover { background: #197669; }
button:active { background: #0c4941; }
"""


class Target:
    def __init__(self, path, title):
        self.path = path
        self.pending = False
        self.state = dict(pid=os.getpid(), title=title, clicks=0, keys=0,
                          last_key="", wheel=0, intercepted=0)
        self.cover = None
        self.window = Gtk.Window(title=title)
        self.window.set_default_size(570, 360)
        Gtk.Settings.get_default().set_property("gtk-entry-select-on-focus", False)
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGUSR1, self.resize)
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGUSR2, self.toggle_cover)
        self.window.connect("destroy", Gtk.main_quit)
        self.window.connect("key-press-event", self.on_key)
        self.window.connect("notify::is-active", self.schedule)
        self.window.connect("size-allocate", self.schedule)
        css = Gtk.CssProvider()
        css.load_from_data(CSS)
        Gtk.StyleContext.add_provider_for_screen(
            self.window.get_screen(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        column = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=13)
        column.set_border_width(26)
        self.window.add(column)
        column.add(Gtk.Label(label="UMEKO   /   COMPUTER USE", name="brand", xalign=0))
        column.add(Gtk.Label(label="Desktop input check", name="heading", xalign=0))
        row = Gtk.Box(spacing=10)
        self.entry = Gtk.Entry(placeholder_text="Type here to test keyboard input")
        self.entry.get_accessible().set_name("Fixture input")
        self.entry.connect("changed", self.schedule)
        self.button = Gtk.Button(label="Click  ·  0")
        self.button.get_accessible().set_name("Fixture button")
        self.button.connect("clicked", self.on_click)
        for event in ("enter-notify-event", "button-press-event", "button-release-event"):
            self.button.connect(event, self.on_pointer, event)
        row.pack_start(self.entry, True, True, 0)
        row.add(self.button)
        column.add(row)
        self.pad = Gtk.EventBox(name="pad")
        self.pad.set_size_request(-1, 104)
        self.pad.add_events(Gdk.EventMask.SCROLL_MASK)
        self.pad.connect("scroll-event", self.on_scroll)
        self.pad.add(Gtk.Label(label="Scroll here to test window-local input"))
        column.pack_start(self.pad, True, True, 0)
        self.status = Gtk.Label(xalign=0, name="status")
        column.add(self.status)
        self.entry.grab_focus()
        self.window.show_all()
        self.schedule()

    def resize(self):
        width, height = self.window.get_size()
        self.window.resize(width + 40, height)
        return GLib.SOURCE_CONTINUE

    def toggle_cover(self):
        # A second, non-focusable window in this process covers the button.
        if self.cover:
            self.cover.destroy()
            self.cover = None
            self.schedule()
        else:
            w = self.cover = Gtk.Window(title=self.state["title"] + " cover", name="cover")
            w.set_transient_for(self.window)
            w.set_decorated(False)
            w.set_accept_focus(False)
            w.set_focus_on_map(False)
            w.set_position(Gtk.WindowPosition.CENTER_ON_PARENT)
            w.set_default_size(*self.window.get_size())
            w.add(Gtk.Label(label="Occlusion check"))
            w.add_events(Gdk.EventMask.BUTTON_PRESS_MASK)
            w.connect("button-press-event", self.on_intercept)
            w.connect("configure-event", self.schedule)
            w.connect("map-event", self.schedule)
            w.show_all()
        return GLib.SOURCE_CONTINUE

    def on_intercept(self, *_):
        self.state["intercepted"] += 1
        self.schedule()

    def schedule(self, *_):
        if not self.pending:
            self.pending = True
            GLib.idle_add(self.publish)

    def publish(self):
        self.pending = False
        s, w = self.state, self.window
        scale = w.get_scale_factor()

        def point(widget):
            x, y = widget.translate_coordinates(
                w, widget.get_allocated_width() // 2, widget.get_allocated_height() // 2)
            return [x * scale, y * scale]

        s.update(xid=w.get_window().get_xid(), origin=w.get_window().get_origin()[-2:],
                 display=[w.get_screen().get_width(), w.get_screen().get_height()], width=w.get_allocated_width() * scale,
                 height=w.get_allocated_height() * scale, active=w.is_active(),
                 text=self.entry.get_text(), points=dict(entry=point(self.entry),
                 button=point(self.button), pad=point(self.pad)), covered=False)
        if self.cover and self.cover.get_mapped():
            x, y = w.get_window().get_origin()[-2:]
            cx, cy = self.cover.get_window().get_origin()[-2:]
            width, height = self.cover.get_size()
            bx, by = s["points"]["button"]
            s["covered"] = (cx <= x + bx / scale < cx + width and
                            cy <= y + by / scale < cy + height)
        status = (f"Last key   {s['last_key'] or '—'}      "
                  f"Wheel   {s['wheel']}      Clicks   {s['clicks']}")
        if self.status.get_text() != status:
            self.status.set_text(status)
        with tempfile.NamedTemporaryFile(mode="w", dir=self.path.parent, delete=False) as f:
            json.dump(s, f)
        os.replace(f.name, self.path)

    def on_pointer(self, button, event, name):
        self.state[name] = self.state.get(name, 0) + 1
        self.schedule()

    def on_click(self, button):
        self.state["clicks"] += 1
        button.set_label(f"Click  ·  {self.state['clicks']}")
        self.schedule()

    def on_key(self, _, event):
        self.state["keys"] += 1
        self.state["last_key"] = Gdk.keyval_name(event.keyval)
        self.schedule()

    def on_scroll(self, _, event):
        if event.direction in (Gdk.ScrollDirection.UP, Gdk.ScrollDirection.DOWN):
            self.state["wheel"] += 1 if event.direction == Gdk.ScrollDirection.UP else -1
            self.schedule()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument("--title", default="Umeko CUA")
    args = parser.parse_args()
    GLib.set_prgname("umeko-cua-fixture")
    Target(args.state, args.title)
    Gtk.main()
