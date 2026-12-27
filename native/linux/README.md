# Linux 桌面助手

宿主通过 `serve` 或 MCP 为本次会话请求用户确认。批准对象是应用的全部窗口。助手根据可执行文件、PID 和进程启动时间检查身份，合并同进程的多个 AT-SPI 根。应用重启后需重新选择并授权。没有辅助功能总线时返回 `unavailable`，没有辅助功能桥的应用可能无法列出。

## 协议 v1 能力

| 操作 | X11 | Wayland |
|---|---|---|
| `listApps`、`getWindows`、`tree`、`invoke`、`setValue` | AT-SPI | AT-SPI |
| `typeText` | 聚焦的可编辑控件 | 同左，需应用暴露相应文本接口 |
| `screenshot` | XComposite 单窗口客户区 PNG | `unsupported` |
| `click`、`scroll` | 向已验证的客户窗口发送定向消息。Qt 拒绝滚轮 | `unsupported` |
| `pressKey` | 仅聚焦控件和 X11 焦点都属于目标时发送 | `unsupported` |
| `cua.getDisplay()` | 本机桌面授权后可整屏截图、点击、滚动、输入文本及组合键 | `unsupported` |

- 首选控件操作。每棵树最多访问 1000 个节点，深度不超过 24，每层每个控件至多取 256 个子节点。单个会话只保留最近 8 个窗口的控件快照。检查控件所属进程、窗口、角色和名称，跳过密码控件及其子树。截图仍可能包含敏感内容。
- `setValue` 覆盖整个可编辑字段。`typeText` 在光标处插入，支持可核对的单行选区替换。只读、多选、富文本选区或无法验证焦点时拒绝。分别处理 GTK 的 UTF-8 字节数和 Qt 5 的 UTF-16 长度，不读写系统剪贴板。
- 截图前复查 AT-SPI 窗口、XRes 1.2 提供的本地进程身份、标题唯一性和屏幕矩形。允许客户区或带窗口装饰的矩形及常见缩放，映射不唯一时拒绝。上限为 16,777,216 像素及 8 MiB PNG。有独立窗口缓冲区时可截取被覆盖的客户区。无法证明无遮挡时返回 `window_obscured`，不会截取整屏。
- 坐标取自当前窗口最近一次截图的物理像素，左上角为原点。单纯平移后重新计算位置，尺寸或目标变化时重新截图。任一输入都会使该窗口的树和帧失效。`scroll` 的正值向上，每 120 单位一格，非零余量进一格。
- 单窗口使用 XSendEvent 定向投递，不移动真实鼠标、不调用全局键鼠、不请求激活。非 GTK 窗口须已聚焦才能点击。[Qt 5 XCB 的鼠标处理](https://github.com/qt/qtbase/blob/5.15/src/plugins/platforms/xcb/qxcbwindow.cpp#L1796-L1836)在 XI 2.1 下忽略传统滚轮消息，并可能在点击时请求激活。因此 Qt 滚轮保守返回 `unsupported`。`pressKey` 接受字母、数字、方向键（如 `ArrowLeft`）、Enter、Tab、Escape、Space、Backspace、Delete、Insert、Home、End、PageUp、PageDown，支持 Ctrl、Shift、Alt 消息标志。应用可能忽略消息。`dispatched` 只表示已派发，下一步应读取界面核实，不能自动重放。
- [Wayland ScreenCast 门户](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.ScreenCast.html)的流标识和可选 mapping_id 不能单独证明所选来源对应授权的 AT-SPI 窗口。当前不打开 PipeWire 流，也不借 XWayland 回退。后续需要可核验的绑定、授权撤销及断流测试。

## 桌面整屏模式

在本机 Desktop 会话中授予整屏访问后，使用 `cua.listDisplays()` 查询显示器。每次操作前先查看 `screen.screenshot()`，按返回图像的坐标点击或滚动。此模式使用 XTest 移动系统鼠标及发送按键，通过 AT-SPI 在聚焦的可编辑控件中输入 Unicode。浮条可随时停止操作。单窗口指令不会自动升级为整屏操作，MCP 无此接口。

## 构建和独立打包

在 Debian 或 Ubuntu 上使用 Node.js 22.12 以上和系统 Python 3。下列命令在仓库根目录执行。构建目录所在文件系统需支持 npm 的符号链接。

```sh
sudo apt-get install python3-gi python3-gi-cairo gir1.2-gtk-3.0 libxtst6 gir1.2-atspi-2.0 at-spi2-core g++ pkg-config \
    libx11-dev libxext-dev libxcomposite-dev libxfixes-dev libxres-dev libpng-dev
npm ci --ignore-scripts
npm test
npm run build:native
npm run bundle -- out/check
node scripts/check-bundle.mjs out/check
python3 scripts/archive.py out/check out/packages
(cd out/packages && sha256sum -c *.sha256)
```

平台包独立于 Umeko Desktop，包含 JS 入口、生产依赖、Python 适配器、X11 动态库及静态链接的 XRes 客户端声明。清单分别记录助手和动态库的大小与 SHA-256。包仍需宿主 Node、`/usr/bin/python3`、PyGObject、AT-SPI 2 和会话 D-Bus。X11 还需系统的 libX11、libXext、libXcomposite、libXfixes、libpng16 和 libstdc++。在目标架构及兼容发行版构建。不要从其他机器复制 GI 库。

MCP 客户端需要将显示和会话环境传给子进程。部分 SDK 默认筛掉这些变量。仅按需传入当前会话的 DISPLAY、XAUTHORITY、XDG_RUNTIME_DIR、XDG_SESSION_TYPE、DBUS_SESSION_BUS_ADDRESS、AT_SPI_BUS_ADDRESS 和 WAYLAND_DISPLAY。参见 [授权测试](../../scripts/check-consent.mjs)。

## 隔离测试与真机验收

```sh
sudo apt-get install gir1.2-gtk-3.0 libatk-adaptor python3-pyqt5 python3-pil dbus-x11 xvfb xauth openbox
/usr/bin/python3 -B native/linux/test_adapter.py
GTK_MODULES=gail:atk-bridge NO_AT_BRIDGE=0 xvfb-run -a dbus-run-session -- /usr/bin/python3 native/linux/smoke.py
QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1 xvfb-run -a dbus-run-session -- /usr/bin/python3 native/linux/smoke.py --qt
```

先启动 Xvfb，再启动 D-Bus，避免隔离服务沿用登录显示器的 AT-SPI 套接字。带窗口管理器的打包测试见 [CI](../../.github/workflows/ci.yml)。真实 X11 桌面用以下命令，仅创建和批准测试进程。测试独占临时 D-Bus 与运行时目录，保留当前 DISPLAY。不要在用户桌面全局修改辅助功能设置。

```sh
XDG_RUNTIME_DIR="$(mktemp -d)" dbus-run-session -- /usr/bin/python3 native/linux/desktop_e2e.py \
    --cli out/check/dist/cli.js --output out/gtk-review
XDG_RUNTIME_DIR="$(mktemp -d)" dbus-run-session -- /usr/bin/python3 native/linux/qt_e2e.py \
    --cli out/check/dist/cli.js --output out/qt-review
```

测试会保存本次窗口状态、截图和分步结果。每次指定新目录。GTK 可加 `--keep-open` 留下成功窗口，此时跳过进程退出断言。测试入口只批准与自建子进程完整身份一致的请求。生产确认由宿主交给用户。

## 本轮覆盖

- Debian 13 x86_64、MATE/Marco 真实 X11、隔离 D-Bus。GTK 3 与 Qt 5 测试核对了授权、只读保护、Unicode、控件调用、键盘、窗口截图及定向点击。GTK 还核对滚轮、窗口缩放后拒绝旧帧、遮挡点击、关闭及退出。Qt 核对失焦拒绝及滚轮限制。
- Xvfb 加 Marco 或 Openbox 验证隔离的 X11 行为。GTK 验证 100% 和 200%，Qt 验证 100%、150% 和 200%。无合成时遮挡截图拒绝。Weston 14 无头 Wayland 会话通过 GTK 和 Qt 控件测试及 X11 路径拒绝。Qt 5 曾在已有总线上注册失败，独立会话中先启动 Qt 可通过。
- 真实 GNOME、KDE、原生 Wayland 桌面、Flatpak、跨不同缩放的多显示器和门户授权撤回未验证。未启动完整 Umeko Desktop 界面。
