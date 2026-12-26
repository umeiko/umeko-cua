"""One non-activating Qt window for the local Windows UIA compatibility test."""
import ctypes
import json
import os
import sys
from ctypes import wintypes

from PyQt6.QtCore import Qt, QTimer
from PyQt6.QtWidgets import (
    QApplication, QCheckBox, QLineEdit, QListWidget, QPushButton, QVBoxLayout, QWidget,
)


def main(token):
    app = QApplication([])
    window = QWidget()
    window.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
    window.setWindowFlag(Qt.WindowType.WindowDoesNotAcceptFocus)
    window.setWindowTitle(token)
    layout = QVBoxLayout(window)
    editor = QLineEdit()
    editor.setAccessibleName("Qt editor")
    layout.addWidget(editor)
    button = QPushButton("Qt apply")
    button.setAccessibleName("Qt apply")
    layout.addWidget(button)
    button.clicked.connect(
        lambda: window.setWindowTitle(token + " applied " + editor.text())
    )

    option = QCheckBox("Qt option")
    items = QListWidget()
    items.addItems(["First item", "Second item"])
    layout.addWidget(option)
    layout.addWidget(items)

    user = ctypes.WinDLL("user32", use_last_error=True)
    user.GetWindowThreadProcessId.argtypes = [
        wintypes.HWND, ctypes.POINTER(wintypes.DWORD)
    ]
    user.GetForegroundWindow.restype = wintypes.HWND

    def report():
        hwnd = int(window.winId())
        owner = wintypes.DWORD()
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if (owner.value != os.getpid() or not window.isVisible()
                or user.GetForegroundWindow() == hwnd or window.isActiveWindow()):
            app.exit(2)
            return
        print(json.dumps(dict(pid=owner.value, hwnd=hwnd, exe=sys.executable,
                              title=window.windowTitle())), flush=True)

    window.show()
    QTimer.singleShot(200, report)
    QTimer.singleShot(45000, app.quit)
    return app.exec()


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
