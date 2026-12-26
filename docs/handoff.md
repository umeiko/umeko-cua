# 并行开发交接

## 本轮验证记录

- Debian 13 x86_64 的真实 MATE/X11 桌面通过 GTK 3、Qt 5 隔离测试窗口验收脚本。另在 Xvfb 及无头 Weston 会话验证。Linux 能力、测试与依赖见 [Linux 记录](../native/linux/README.md)。
- macOS 26.5.1 arm64 真机的构建、进程身份和授权测试通过。系统返回的测试窗口角色异常，已拒绝访问。详见 [Mac 记录](../native/macos/README.md)。
- [Windows Server 2022 x64 CI](https://github.com/umeiko/umeko-cua/actions/runs/51933375325/job/160567265509) 在一次性 WinForms 和 WPF 应用通过了 UIA、遮挡截图、定向消息、只读拒写、超时退出和重新授权检查。未覆盖项见 [Windows 记录](../native/windows/README.md)。
- [Ubuntu 24.04 x64 CI](https://github.com/umeiko/umeko-cua/actions/runs/51933375325/job/160567265081) 通过 6 项模拟测试和隔离 Xvfb 会话的 GTK 3、Qt 5 授权及操作回读。详见 [Linux 记录](../native/linux/README.md)。
- 两个 CI 作业均运行了下述安装、测试、构建命令和离线包入口检查。未启动完整 Umeko Desktop 界面，未发布版本包。

## 后续验收清单

当前预览以 [协议 v1](protocol.md) 为共同边界。在每个平台先跑 `npm ci --ignore-scripts`、`npm test`、`npm run build:native`。原生助手只经管道接受可信宿主的请求。JS API 和原生能力应保持一致，尚未实现的方法要明确返回错误。若要修改协议，先同步更新共享校验与契约测试。

## 任务 A · macOS

负责 `native/macos/`。优先在 Apple Silicon 上编译并执行 [只读测试](../native/macos/README.md)。再写一个临时 AppKit 测试窗口，自动验证 AXValue、AXPress 后的 UI 结果，覆盖重启进程、关闭窗口、旧快照、拒绝授权和安全输入框。记录系统版本与授权主体。

后续按窗口接入 ScreenCaptureKit，校验目标窗口身份与 Retina 坐标。测试遮挡、多显示器、分辨率变化、窗口最小化和屏幕录制授权撤销。补充可签名的稳定应用标识与签名流程。禁止在采集失败时截整块桌面。

## 任务 B · Linux

负责 `native/linux/`。先跑 [独立会话测试](../native/linux/README.md)。Debian 12 的 GTK 3 窗口已验证 tree、setValue、invoke 和标题回读。继续在真实 GNOME / KDE 下验证 Wayland 与 X11 的权限与 Qt 客户端，覆盖应用退出、无障碍未开启和输入框不可编辑等情况。

X11 已加入单窗口截图和定向输入。Wayland 保留 AT-SPI 控件路径。优先评估 XDG Desktop Portal 的用户选择、授权撤回及 PipeWire 采集流程。需要证明用户所选窗口与请求目标一致，无法确认时停止。记录系统依赖打包方案。

## 任务 C · Windows 和共享层

Windows 测试使用临时 WinForms 程序，避免操作用户窗口。

```powershell
.\native\windows\tests\test.ps1 -OutputDirectory .\out\native-tests
node scripts/windows-e2e.mjs
```

当前截图使用 PrintWindow，UIA 控件调用优先。已知部分应用会忽略被遮挡时的 PostMessage。下一步验证 Chrome、Qt、WPF、不同 DPI 显示器间拖动，以及窗口无响应时的退出清理。评估 Graphics Capture 替代路径。不要引入隐式前台键鼠回退。

共享层跟进原生进程的取消与资源上限、状态变化后的结果核对、MCP 授权交互、可重现打包和 Desktop 本地能力目录。发布时按平台出独立不可覆盖的版本包，并从真实发布资产生成 SHA-256。首版未发布，不要在能力目录中放推测的下载地址。

## 交付证据

每个平台的交接记录至少包含系统与架构、编译命令、实际通过的操作、用户授权路径、失败或未覆盖的场景。区分模拟后端、隔离的图形会话和真机验收。提交前确认没有业务窗口截图、执行日志、客户路径、密钥或编译产物。
