# macOS 单窗口助手

需 Xcode Command Line Tools（macOS 14 或更新 SDK）与 Node.js 22.12+。从项目根目录运行：

```sh
npm ci --ignore-scripts
npm test
npm run build:native
node native/macos/smoke.mjs
node native/macos/e2e.mjs
```

编译器使用 `xcrun swiftc -swift-version 5 -O`。若 CLT 含两份正文相同的 SwiftBridging 定义，仅在本次编译中用临时 VFS overlay 隐藏旧定义，不改动系统文件。只读 smoke 默认只测试应用枚举协议，不输出应用名单。

e2e 在临时目录编译单窗口 AppKit 应用，按可执行路径和 PID 选择。先通过 serve 和 MCP 拒绝请求，再由本地测试宿主直接向助手验证自己的窗口，退出时清理。默认允许因权限或缺少可信窗口而跳过操作，检查输出中的 SKIP。验收时选用下列严格模式：

```sh
node native/macos/e2e.mjs --require-ax
node native/macos/e2e.mjs --capture
node native/macos/e2e.mjs --expect-screen-denied
```

第一条验证安全输入框排除、过期快照、AXValue、AXPress 后的标题及关闭窗口。第二条另验单窗口 PNG 尺寸、改变窗口大小及最小化拒绝。第三条用于系统已撤销录屏许可的情形。授权主体是实际启动助手的宿主或系统列出的助手，在系统设置「隐私与安全性」中的「辅助功能」及「屏幕与系统音频录制」管理，更改后重新启动。助手仅检查现有权限，不自动申请。宿主的应用级同意仍需另外获得。

macOS 14+ 使用 ScreenCaptureKit 的 desktopIndependentWindow 过滤器。仅处理一个可核实 AX 窗口且只有一个可见的普通可共享窗口的进程，匹配 PID、进程启动标识、非空完整标题与边框坐标，复查窗口 ID、尺寸及像素比例。PNG 含窗口标题栏，无阴影和光标。最多 1200 万像素及 750 万字节 PNG。无法核实则拒绝，无桌面回退，滚动及键盘输入仍为 unsupported。

使用 `inspect(await win.screenshot())` 返回图片，按原图像素调用 `await win.click([x,y])`。截图最多有效 60 秒，仅用一次。复核窗口、局部图像和辅助功能命中对象后优先 AXPress。没有该动作时，已获会话授权的桌面宿主可以将目标窗口置前。仅在前台、窗口身份和命中位置复核通过后，向目标 PID 投递带窗口号的事件。蓝框与「停止」始终保留。未传递会话授权的宿主仍需在提示条单次确认，8 秒无响应即停止。不移动系统鼠标。停止后需重置会话。仅投递不代表成功，务必重新观察。

自绘界面可使用 `let win = await cua.getWindow("应用名"); inspect(await win.readScreen())`。Vision 在本机识别单窗口画面，返回文字及原图像素中心。核对目标后执行 `await win.clickText("标签"); inspect(await win.readScreen())`。仅忽略空白，匹配缺失或重复均不会点击。截图和文字观察共享同一份帧校验。

## 签名

测试编译使用工具链默认本地签名。具备开发者签名身份的构建机可在打包前固定助手标识并验证，使用钥匙串中已有的 Developer ID Application 身份：

```sh
codesign --force --options runtime --timestamp --identifier io.github.umeiko.umeko-cua.macos --sign "${SIGNING_IDENTITY:?}" bin/umeko-cua-macos
codesign --verify --strict --verbose=2 bin/umeko-cua-macos
```

## 真机记录

macOS 26.5.1 (25F80)，Apple Silicon arm64，Swift 6.2.4，Node 22.22.1，Codex 宿主经 Node 启动助手。原生构建、枚举、serve/MCP 拒绝、测试应用重启和旧进程标识拒绝通过。AXIsProcessTrusted 成功，未改动授权。该机测试应用返回的 AXWindows 项角色为 AXApplication，无法核实窗口，助手已过滤该项以避免遍历应用菜单。窗口树、AXValue、AXPress、过期快照、安全输入框、窗口关闭、录屏、遮挡、多屏、缩放、分辨率变化、最小化、系统撤权及 Developer ID 签名尚未验收。

后续在 Apple Silicon 上通过了 `node native/macos/e2e.mjs --capture` 的单窗口测试，包括设值、按钮调用、安全输入框排除、过期快照、窗口缩放、最小化拒绝、关闭及进程重启。另通过 Umeko 的 Pi 桥接在专用测试窗口中核对了输入、响应和截图。多屏、系统撤权及 Developer ID 签名仍需单独验证。
