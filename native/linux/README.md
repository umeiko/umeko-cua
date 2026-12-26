# Linux AT-SPI

在普通登录用户的图形桌面和会话 D-Bus 中运行。应用需启用辅助功能桥。宿主首次调用 `getWindows` 时向用户展示应用和授权范围，确认后才能访问该应用的窗口。助手用可执行文件、PID 和进程启动时间核对身份。初始化失败或没有 AT-SPI 桌面返回 `unavailable`。只有个别应用没有暴露控件时，该应用可能不出现在列表中或控件树为空。

仅提供语义控件操作。写入前重新检查控件所属窗口、密码控件祖先和可编辑状态。缺少 `EditableText`、未启用、只读或没有明确可编辑状态时拒绝写入。操作后需重新读取控件树或窗口标题核对结果。

## 构建和打包

在 Debian 12 或 Ubuntu 24.04 的项目根目录执行以下命令。安装系统包后以普通用户执行构建和测试。

```sh
sudo apt-get install python3-gi gir1.2-atspi-2.0 at-spi2-core
npm ci --ignore-scripts
npm test
npm run build:native
npm run bundle -- out/check
```

Linux 包应保留 `bin/umeko-cua-linux.py` 和 JS 入口，使用目标发行版的 `/usr/bin/python3 -I -u`、PyGObject 和 AT-SPI 运行库。由系统包管理器安装上述运行依赖，避免跨架构复制 GI 动态库。以下图形测试的依赖无需随应用打包。

## 独立会话测试

先运行纯模拟测试。GTK 3 和 Qt 5 各自使用一次性 Xvfb 显示和 D-Bus 会话。脚本通过 `node dist/cli.js serve` 访问构建后的助手，仅对自建子进程的应用标识先拒绝再批准，检查只读拒写、旧快照、中文设值、按钮调用、标题回读和退出后原标识失效。

```sh
/usr/bin/python3 -B native/linux/test_adapter.py
sudo apt-get install gir1.2-gtk-3.0 libatk-adaptor python3-pyqt5 dbus-x11 xvfb xauth
GTK_MODULES=gail:atk-bridge NO_AT_BRIDGE=0 dbus-run-session -- xvfb-run -a /usr/bin/python3 native/linux/smoke.py
QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1 dbus-run-session -- xvfb-run -a /usr/bin/python3 native/linux/smoke.py --qt
```

本轮本地检查在 Darwin arm64、Python 3.9.6 完成。6 项模拟测试通过，另用模拟原生后端验证了构建后的 serve 入口与测试驱动。隔离图形会话结果见 Linux CI。Xvfb 只覆盖虚拟 X11 显示。真实 GNOME 和 KDE 的 X11、Wayland、无障碍开关、Flatpak 与授权撤回仍需独立验收，记录发行版、架构、显示协议、工具包和 AT-SPI 接口。不要在用户桌面强制启用辅助功能桥。

## 截图与输入的权限边界

[ScreenCast 门户协议](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.ScreenCast.html)允许创建会话、限定单窗口来源并在 Start 阶段让用户选择。返回的来源类型、可选 mapping_id 和 PipeWire 流标识无法单独证明该流属于已授权的 AT-SPI 窗口。标题和尺寸也可能相同。因此当前助手在打开流前停止，截图和坐标输入均返回 `unsupported`。

后续需要合成器提供可核验的窗口绑定，确认一致后才能通过 OpenPipeWireRemote 连接所选流。取消选择、会话关闭、目标退出或绑定失效时应断开流并丢弃旧帧。输入权限另行验证，不能由截图授权推导。禁止全屏采集和全局键鼠回退。
