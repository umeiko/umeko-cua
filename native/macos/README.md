# macOS Accessibility

在 Mac 上安装 Xcode Command Line Tools 和 Node.js 24，然后从工程根目录执行以下命令。

```sh
npm ci --ignore-scripts
npm test
npm run build:native
node native/macos/smoke.mjs
```

首次命令只检查应用枚举协议。要验证窗口读取，请在系统设置的「隐私与安全性 → 辅助功能」中允许实际运行的测试宿主或助手，然后重新启动。准备一个单窗口、无敏感数据的测试应用，传入精确名称。

```sh
node native/macos/smoke.mjs "Fixture"
```

第二条会读取两次控件树并验证快照正常轮换，不发送键鼠输入。撤销辅助功能授权后再运行，预期收到 `permission_required`。已接入 AXPress 和 AXValue 路径，仍需原生 Mac 上测试应用验证。应用名称来自系统本地化属性，角色直接采用 AX 角色名。当前返回 `unsupported` 的操作包括截图、坐标点击、滚动、键盘输入。后续可按 [交接清单](../../docs/handoff.md) 接入 ScreenCaptureKit。
