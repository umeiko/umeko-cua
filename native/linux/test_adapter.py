"""AT-SPI simulations only. Does not access a desktop, registry or user data."""
import io
import json
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch


atspi = SimpleNamespace(
    Role=SimpleNamespace(PASSWORD_TEXT="password"),
    StateType=SimpleNamespace(ENABLED="enabled", READ_ONLY="readonly", EDITABLE="editable"),
)
with patch.dict(sys.modules, {
    "gi": Mock(),
    "gi.repository": SimpleNamespace(Atspi=atspi, GLib=SimpleNamespace(Error=RuntimeError)),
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

    def test_no_capture_or_synthetic_input(self):
        for method in ("screenshot", "click", "scroll", "pressKey", "typeText"):
            self.fails("unsupported", method, self.target)


if __name__ == "__main__":
    unittest.main()
