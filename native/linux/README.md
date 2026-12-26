# Linux AT-SPI

在登录用户的图形桌面和会话 D-Bus 中运行，需启用应用的辅助功能桥。引擎用系统 Python 3 的 PyGObject 绑定访问 AT-SPI 2。模型仍然只写 JavaScript。当前实现按进程启动时间、PID 和可执行文件标识应用。仅支持语义控件操作，未实现坐标点击、截图和全局键鼠。无辅助功能总线或应用未暴露控件时不可用。

在 Debian 12 / Ubuntu 的项目根目录执行以下命令。

```sh
sudo apt-get install python3-gi gir1.2-atspi-2.0 at-spi2-core
npm ci --ignore-scripts
npm test
npm run build:native
```

下面的测试额外需要 GTK 3、Xvfb、D-Bus 和 xauth。脚本创建一个独立测试进程，只对该 PID 执行设值和按钮操作，通过变化后的窗口标题断言结果。无需连接当前用户桌面。

```sh
sudo apt-get install gir1.2-gtk-3.0 libatk-adaptor dbus-x11 xvfb xauth
GTK_MODULES=gail:atk-bridge NO_AT_BRIDGE=0 dbus-run-session -- xvfb-run -a /usr/bin/python3 native/linux/smoke.py
```

真机验收要分别记录桌面环境、显示协议、GUI 工具包和可用的 AT-SPI 接口。Xvfb 测试不覆盖 Wayland、Flatpak 或桌面门户权限。
