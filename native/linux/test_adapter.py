"""AT-SPI simulations only. Does not access a desktop, registry or user data."""
import io
import json
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch


atspi = SimpleNamespace(
    Role=SimpleNamespace(PASSWORD_TEXT="password", WINDOW="window", FRAME="frame",
                         ALERT="alert", DIALOG="dialog"),
    StateType=SimpleNamespace(ENABLED="enabled", READ_ONLY="readonly", EDITABLE="editable",
                              FOCUSED="focused", DEFUNCT="defunct", SINGLE_LINE="single_line",
                              MULTI_LINE="multi_line"),
    Cache=SimpleNamespace(STATES=1),
    CoordType=SimpleNamespace(SCREEN=0),
    Text=Mock(),
    set_timeout=Mock(),
)
context = Mock()
context.default.return_value.iteration.return_value = False
with patch.dict(sys.modules, {
    "gi": Mock(),
    "gi.repository": SimpleNamespace(Atspi=atspi, GLib=SimpleNamespace(Error=RuntimeError,
                                                                      MainContext=context)),
}):
    import umeko_cua as adapter


class AdapterTest(unittest.TestCase):
    def setUp(self):
        self.desktop = adapter.Desktop()
        self.app, self.window, self.node = Mock(), Mock(), Mock()
        for obj, child in [(self.app, self.window), (self.window, self.node), (self.node, None)]:
            obj.get_child_count.return_value = int(child is not None)
            obj.get_child_at_index.return_value = child
            obj.get_process_id.return_value = 42
            obj.get_name.return_value = "fixture"
            obj.get_state_set.return_value.contains.return_value = False
        self.window.get_role.return_value = atspi.Role.WINDOW
        self.node.get_parent.return_value = self.window
        self.node.get_interfaces.return_value = ["EditableText"]
        self.desktop.apps = lambda: [("fixture", self.app)]
        self.desktop.windows["w"] = ("fixture", self.window)
        self.target = dict(appId="fixture", windowId="w")

    def prepare(self):
        tree = self.desktop.handle("tree", self.target)
        return dict(**self.target, snapshotId=tree["snapshotId"], elementId="1", value="test")

    def fails(self, code, method, params):
        with self.assertRaises(adapter.Failure) as exc:
            self.desktop.handle(method, params)
        self.assertEqual(exc.exception.code, code)

    def test_unavailable(self):
        request = json.dumps(dict(id=3, method="listApps", params={}))
        for init in (0, 2):
            with patch.object(atspi, "init", return_value=init, create=True), \
                 patch.object(atspi, "get_desktop", return_value=None, create=True), \
                 patch("sys.stdin", io.StringIO(request)), patch("sys.stdout", io.StringIO()) as out:
                adapter.main()
                self.assertEqual(json.loads(out.getvalue())["error"]["code"], "unavailable")

    def test_missing_bindings_and_native_failure(self):
        request = json.dumps(dict(id=3, method="listApps", params={}))
        for library, expected in ((None, "unavailable"), (atspi, "native_error")):
            with patch.object(adapter, "Atspi", library), \
                 patch.object(atspi, "init", return_value=0, create=True), \
                 patch.object(atspi, "get_desktop", side_effect=RuntimeError(), create=True), \
                 patch("sys.stdin", io.StringIO(request)), patch("sys.stdout", io.StringIO()) as out:
                adapter.main()
                self.assertEqual(json.loads(out.getvalue())["error"]["code"], expected)

    def test_recheck_editability_after_snapshot(self):
        for flags in [{"enabled"}, {"editable"}, {"enabled", "editable", "readonly"}]:
            action = self.prepare()
            self.node.get_state_set.return_value.contains.side_effect = flags.__contains__
            self.fails("unsupported", "setValue", action)
            self.fails("stale_snapshot", "setValue", action)
        self.node.set_text_contents.assert_not_called()

    def test_permission_to_edit(self):
        self.node.get_state_set.return_value.contains.side_effect = {"enabled", "editable"}.__contains__
        self.assertTrue(self.desktop.handle("setValue", self.prepare())["dispatched"])
        self.node.set_text_contents.assert_called_once_with("test")

    def test_password_subtree_and_reparenting(self):
        action = self.prepare()
        protected = Mock()
        protected.get_process_id.return_value = 42
        protected.get_role.return_value = atspi.Role.PASSWORD_TEXT
        protected.get_parent.return_value = self.window
        self.node.get_parent.return_value = protected
        self.fails("stale_element", "setValue", action)
        self.node.set_text_contents.assert_not_called()
        self.window.get_child_at_index.return_value = protected
        self.assertEqual(len(self.desktop.handle("tree", self.target)["elements"]), 1)
        protected.get_name.assert_not_called()
        protected.get_child_count.assert_not_called()

    def test_window_and_app_exit(self):
        action = self.prepare()
        self.app.get_child_count.return_value = 0
        self.fails("stale_window", "setValue", action)
        self.desktop.apps = lambda: []
        self.fails("stale_app", "setValue", action)
        self.node.set_text_contents.assert_not_called()

    def test_multiple_bridges_for_one_process(self):
        theme, extra = Mock(), Mock()
        theme.get_name.return_value = "theme"
        theme.get_process_id.return_value = extra.get_process_id.return_value = 42
        theme.get_child_count.return_value = 0
        self.desktop.apps = lambda: [("fixture", theme), ("fixture", self.app)]
        self.assertEqual(len(self.desktop.handle("listApps", {})), 1)
        app = dict(appId="fixture")
        first = self.desktop.handle("getWindows", app)
        self.assertEqual(len(first), 1)
        self.desktop.handle("tree", dict(**app, windowId=first[0]["id"]))
        extra.get_name.return_value = "extra"
        extra.get_role.return_value = atspi.Role.DIALOG
        theme.get_child_count.return_value = 1
        theme.get_child_at_index.return_value = extra
        result = self.desktop.handle("getWindows", app)
        self.assertEqual([row["title"] for row in result], ["extra", "fixture"])
        self.fails("stale_window", "tree", dict(**app, windowId=first[0]["id"]))

    def test_expired_snapshot_and_changed_element(self):
        old = self.prepare()
        current = self.prepare()
        self.fails("stale_snapshot", "setValue", old)
        self.node.get_name.return_value = "different control"
        self.fails("stale_element", "invoke", current)
        current = self.prepare()
        self.node.get_process_id.return_value = 43
        self.fails("stale_element", "invoke", current)
        self.node.do_action.assert_not_called()

    def test_empty_and_cross_process_children_are_bounded(self):
        self.window.get_child_count.return_value = 10**8
        self.window.get_child_at_index.return_value = None
        with patch.object(adapter, "MAX_NODES", 8):
            result = self.desktop.handle("tree", self.target)
        self.assertTrue(result["truncated"])
        self.assertEqual(self.window.get_child_at_index.call_count, 7)
        self.window.get_child_at_index.return_value = self.node
        self.window.get_child_count.return_value = 1
        self.node.get_process_id.return_value = 43
        self.assertEqual(len(self.desktop.handle("tree", self.target)["elements"]), 1)
        self.node.get_name.assert_not_called()

    def test_truncated_tree_refuses_typing(self):
        self.window.get_child_count.return_value = adapter.MAX_CHILDREN + 1
        self.configure_field()
        self.fails("unsupported", "typeText", dict(**self.target, text="ab"))
        self.node.insert_text.assert_not_called()
        self.window.get_child_count.side_effect = RuntimeError()
        self.assertTrue(self.desktop.handle("tree", self.target)["truncated"])

    def configure_field(self):
        flags = {"focused", "enabled", "editable", "single_line"}
        self.node.get_state_set.return_value.contains.side_effect = flags.__contains__
        self.node.get_interfaces.return_value = ["EditableText", "Text"]
        self.node.get_application.return_value.get_toolkit_name.return_value = "gtk"
        self.node.get_n_selections.return_value = 0
        self.node.get_caret_offset.return_value = 1
        self.node.get_character_count.return_value = 4
        return flags

    def test_unicode_insert_uses_byte_length_and_character_position(self):
        old = self.prepare()
        self.configure_field()
        self.node.get_character_count.side_effect = [4, 4, 6]
        params = dict(**self.target, text="字🙂")
        self.assertTrue(self.desktop.handle("typeText", params)["dispatched"])
        self.node.insert_text.assert_called_once_with(1, "字🙂", 7)
        self.node.set_caret_offset.assert_called_once_with(3)
        self.fails("stale_snapshot", "setValue", old)

    def test_qt_insert_uses_utf16_units(self):
        self.configure_field()
        self.node.get_application.return_value.get_toolkit_name.return_value = "Qt"
        self.node.get_character_count.side_effect = [4, 4, 7]
        self.desktop.handle("typeText", dict(**self.target, text="字🙂"))
        self.node.insert_text.assert_called_once_with(1, "字🙂", 3)
        self.node.set_caret_offset.assert_called_once_with(4)

    def test_fresh_focus_required_before_dispatch(self):
        flags = self.configure_field()

        def lose_focus():
            flags.discard("focused")
            return 4

        self.node.get_character_count.side_effect = lose_focus
        self.fails("unsupported", "typeText", dict(**self.target, text="x"))
        self.node.insert_text.assert_not_called()
        self.node.clear_cache_single.assert_called()

    def test_replace_selection_in_one_operation(self):
        self.configure_field()
        self.node.get_n_selections.return_value = 1
        self.node.get_character_count.side_effect = [4, 4, 3]
        atspi.Text.get_selection.return_value = SimpleNamespace(start_offset=1, end_offset=3)
        atspi.Text.get_text.side_effect = ["x", "y", "x12y"]
        self.desktop.handle("typeText", dict(**self.target, text="字"))
        self.node.set_text_contents.assert_called_once_with("x字y")
        self.node.set_caret_offset.assert_called_once_with(2)
        self.node.delete_text.assert_not_called()

    def test_moved_caret_never_retargets_input(self):
        self.configure_field()
        self.node.get_caret_offset.side_effect = [1, 2]
        self.fails("stale_element", "typeText", dict(**self.target, text="字"))
        self.node.insert_text.assert_not_called()

    def test_incomplete_or_changed_selection_does_not_overwrite_text(self):
        self.configure_field()
        self.node.get_n_selections.return_value = 1
        atspi.Text.get_selection.return_value = SimpleNamespace(start_offset=1, end_offset=3)
        for parts, error in [(["", ""], "unsupported"), (["x", "y", "z12y"], "stale_element")]:
            atspi.Text.get_text.side_effect = parts
            self.fails(error, "typeText", dict(**self.target, text="q"))
        self.node.set_text_contents.assert_not_called()

    def test_type_text_fails_closed(self):
        params = dict(**self.target, text="private")
        flags = self.configure_field()
        for reject in ("readonly", "defunct"):
            flags.add(reject)
            self.fails("unsupported", "typeText", params)
            flags.remove(reject)
        flags.remove("focused")
        self.fails("unsupported", "typeText", params)
        flags.add("focused")
        self.node.get_n_selections.return_value = 2
        self.fails("unsupported", "typeText", params)
        self.node.get_role.return_value = atspi.Role.PASSWORD_TEXT
        self.fails("unsupported", "typeText", params)
        for text in ("a\x00b", "\ud800", "🙂" * (adapter.MAX_TEXT // 2 + 1)):
            self.fails("invalid_params", "typeText", dict(**self.target, text=text))
        self.node.set_text_contents.assert_not_called()
        self.node.insert_text.assert_not_called()

    def test_input_failure_is_not_retried(self):
        self.configure_field()
        self.node.insert_text.return_value = False
        self.fails("action_failed", "typeText", dict(**self.target, text="x"))
        self.node.insert_text.assert_called_once()
        self.node.set_text_contents.assert_not_called()

    def test_window_scoped_observations(self):
        app = dict(appId="fixture")
        action = self.prepare()
        extra = Mock()
        extra.get_process_id.return_value = 42
        extra.get_child_count.return_value = 0
        extra.get_role.return_value = atspi.Role.DIALOG
        extra.get_name.return_value = "B"
        self.desktop.observe("other", extra)
        self.node.get_state_set.return_value.contains.side_effect = {"enabled", "editable"}.__contains__
        self.desktop.handle("setValue", action)
        self.assertIn("other", self.desktop.snapshots)
        with patch.object(adapter, "MAX_SNAPSHOTS", 2):
            self.desktop.observe("new", extra)
            self.desktop.observe("newer", extra)
            self.assertEqual(list(self.desktop.snapshots), ["new", "newer"])
        self.desktop.frames["w"] = ("token", "fixture", adapter.XWindow())
        self.desktop.handle("getWindows", app)
        self.assertFalse(self.desktop.frames)
        self.assertFalse(self.desktop.snapshots)

    @patch.dict("os.environ", {"XDG_SESSION_TYPE": "x11", "DISPLAY": ":fixture", "WAYLAND_DISPLAY": ""})
    @patch.object(adapter, "x11_library")
    def test_window_mapping_and_input_guards(self, library):
        lib = library.return_value
        params = dict(**self.target, x=2, y=1, frameId="f")
        self.window.get_extents.return_value = SimpleNamespace(x=1, y=2, width=100, height=60)
        self.window.get_application.return_value.get_toolkit_name.return_value = "gtk"

        def capture():
            self.desktop.frames["w"] = ("f", "fixture", adapter.XWindow(12, 100, 60))

        self.fails("stale_frame", "click", params)
        capture()
        self.fails("invalid_params", "scroll", dict(**params, delta=0))
        capture()
        self.fails("stale_frame", "click", dict(params, frameId="old"))
        capture()
        self.window.get_name.return_value = "new title"
        self.fails("stale_frame", "click", params)
        self.window.get_name.return_value = "fixture"
        duplicate = Mock()
        duplicate.get_role.return_value = atspi.Role.WINDOW
        duplicate.get_name.return_value = "fixture"
        self.app.get_child_count.return_value = 2
        self.app.get_child_at_index.side_effect = [self.window, self.window, duplicate]
        self.fails("unsupported", "screenshot", self.target)
        lib.cua_x11.assert_not_called()
        self.app.get_child_count.return_value = 1
        self.app.get_child_at_index.side_effect = None
        capture()
        lib.cua_x11.return_value = 6
        self.fails("stale_frame", "click", params)
        self.fails("stale_frame", "click", params)
        lib.cua_x11.assert_called_once()
        self.assertFalse(self.desktop.frames)

    @patch.dict("os.environ", {"XDG_SESSION_TYPE": "x11", "DISPLAY": ":fixture", "WAYLAND_DISPLAY": ""})
    @patch.object(adapter, "x11_library")
    def test_key_loses_focus_before_dispatch(self, library):
        self.window.get_extents.return_value = SimpleNamespace(x=1, y=2, width=100, height=60)
        flags = self.configure_field()
        self.node.get_child_count.side_effect = lambda: (flags.discard("focused") or 0)
        self.fails("no_focus", "pressKey", dict(**self.target, key="Enter"))
        self.fails("unsupported", "pressKey", dict(**self.target, key="a", modifiers=["Ctrl", "control"]))
        library.return_value.cua_x11.assert_not_called()
        self.assertEqual(adapter.key_message(dict(key="A", modifiers=["ctrl", "Shift"])), (b"a", 5))

    def test_display_requires_both_flags_and_native_x11(self):
        with patch.dict("os.environ", {"DISPLAY": ":1", "XDG_SESSION_TYPE": "x11", "WAYLAND_DISPLAY": ""}):
            self.fails("denied", "listDisplays", {"screenControl": True})
            self.fails("denied", "listDisplays", {"continuousActivity": True})
            with patch.dict("os.environ", {"WAYLAND_DISPLAY": "wayland-1"}):
                self.fails("denied", "listDisplays", {"screenControl": True, "continuousActivity": True})
            self.assertIsNone(self.desktop.indicator)

    def test_no_global_input_fallback(self):
        with patch.dict("os.environ", {"XDG_SESSION_TYPE": "wayland"}):
            for method in ("screenshot", "click", "scroll", "pressKey"):
                self.fails("unsupported", method, self.target)


if __name__ == "__main__":
    unittest.main()
