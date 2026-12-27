# macOS 电脑操作助手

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

macOS 14+ 的单窗口路径使用 ScreenCaptureKit 的 desktopIndependentWindow 过滤器。同一进程可有多个窗口，要求目标 AX 窗口与可见的普通共享窗口双向唯一匹配。核对 PID、进程启动标识、窗口标题与边框坐标，复查窗口 ID、尺寸及像素比例。PNG 含窗口标题栏，无阴影和光标。最多 1200 万像素及 750 万字节 PNG。无法核实则拒绝，不会采集整个桌面。

先用 `await win.focus()` 将已选窗口置前，再读取界面。`win.title` 是字符串。重复选择同一进程的同一个 AX 窗口会保留最近的定位，最多同时保留两个窗口的画面。切换焦点、输入和点击会使目标窗口先前的定位失效。

使用 `inspect(await win.screenshot())` 返回图片及尺寸。Umeko Desktop 连续操作模式将最长边限制为 1024 像素，MCP 保留原始尺寸。按返回图片像素调用 `await win.click([x,y])`。截图最多有效 60 秒，仅用一次。视觉模型优先看截图。会话授权后，前台坐标点击优先使用鼠标事件。后台按钮和旧版授权可使用 AXPress。自绘控件需要时由已获授权的桌面宿主将目标窗口置前。仅在前台、窗口身份和命中位置复核通过后，向目标 PID 投递带窗口号的事件。蓝框与「停止」始终保留。未传递会话授权的宿主仍需在提示条单次确认，8 秒无响应即停止。不移动系统鼠标。停止后需重置会话。仅投递不代表成功，务必重新观察。

自绘界面可使用 `let win = await cua.getWindow("应用名"); inspect(await win.readScreen())`。Vision 在本机识别单窗口画面，返回文字及其在对应截图中的像素中心。核对目标后执行 `await win.clickText("标签"); inspect(await win.readScreen())`。仅忽略空白，匹配缺失或重复均不会点击。截图和文字观察共享同一份帧校验。

支持连续显示的桌面宿主只在已核验的前台窗口上复用蓝框、停止按钮和八奈见指针。切换前台应用、空间或转向其他应用的窗口列表时收起旧框。后台读屏只在读取期间显示停止条。读屏时指针保留上次落点，点击前沿 PID 轨迹移动，重新验证目标并成功派发后才显示点击波纹。系统开启「减弱动态效果」时直接定位。结束本轮、停止、目标失效、最小化或空闲 60 秒后收起。用过截图或读屏后，桌面会话在本轮结束时退出原生助手，释放 ScreenCaptureKit 资源。下一轮重新获取窗口，会话授权仍有效。旧宿主和 MCP 仍按单次操作收起浮层。可用 `--capture` 测试面板复用、落点保持、单窗口截图和收尾。

## 按显示器操作

macOS 14 及以上的本地 Umeko 桌面会话经用户明确授权后可以查看整屏。截图可能包含其他应用、通知和桌面内容，并可能发送给当前模型。只需查看一个应用时可直接使用窗口接口。整屏接口不对 MCP 开放。

使用 `inspect(await cua.listDisplays())` 查看显示器，再用 `let screen = await cua.getDisplay(id)` 选择一块屏幕。省略 ID 时默认选择主屏。使用 `inspect(await screen.readScreen())` 或 `inspect(await screen.screenshot())` 观察，核实目标后用 `await screen.click([x,y])` 或 `await screen.scroll([x,y], -300)`。每次输入后重新观察。系统控件、受保护输入和被遮挡的目标无法操作，详见[协议](../../docs/protocol.md)。

`node native/macos/e2e.mjs --display` 在主屏本地捕获画面并识别文字，仅操作测试窗口。测试不会保存、打印或上传屏幕内容。可与 `--capture` 一起运行。

## 滚动、输入和等待

视图裁切或只看到空网格时，先在目标面板内滚动，再读屏检查是否露出控件。滚动使用最近一帧中的整数像素坐标，负值向下，正值向上。每次点击和滚动都会消耗该帧。滚动不会移动用户的鼠标。

```js
const win = await cua.getWindow("Example App")
inspect(await win.screenshot())
```

```js
// 核对窗口内容后，在需要滚动的面板内选点。
await win.scroll([450, 380], -400)
await cua.wait(400)
inspect(await win.readScreen())
```

输入前先选中普通文本框。使用 `await win.typeText("help")` 输入单行文本，每次最多 1024 个 UTF-16 码元。先核对内容，再按任务需要调用 `await win.pressKey("Enter")`。组合键示例为 `await win.pressKey("Left", ["Command", "Shift"])`。按键支持美式键位、方向键、编辑键、F1 至 F12 和 Command、Shift、Control、Option。快捷键行为取决于目标应用。

辅助进程只向已核验的前台进程发送键盘事件。焦点变化、系统安全输入或密码框会中止操作。对于只暴露容器的自绘控件，需要先在同一窗口句柄上完成一次经核验的定位点击。该记录最多保留 60 秒。自绘应用可能不向辅助功能公开密码框，请勿输入敏感信息。操作超时或焦点变化时，先核对是否已有部分输入。

## 签名

测试编译使用工具链默认本地签名。具备开发者签名身份的构建机可在打包前固定助手标识并验证，使用钥匙串中已有的 Developer ID Application 身份：

```sh
codesign --force --options runtime --timestamp --identifier io.github.umeiko.umeko-cua.macos --sign "${SIGNING_IDENTITY:?}" bin/umeko-cua-macos
codesign --verify --strict --verbose=2 bin/umeko-cua-macos
```

## 用 Umeko 的实际模型复测

从启用了电脑操作的本地桌面主会话发送任务。普通终端和 ACP 会话不加载桌面控制工具。用隔离配置搭配待测引擎和对应的 Pi 运行时，保留真实模型、桌面授权和工具选择过程。

可选一个有多个页面的应用，先停在非目标页。让模型自行找到应用，进入指定页面并报告可见状态。只提供任务和操作范围，让模型自己选择调用顺序。展开会话记录，分别核实窗口是否置前、目标页是否可见，以及状态判断是否符合页面内容。记录工具次数、错误、命令行调用和重复授权次数。保留已完成的会话，再开一个新会话读屏，检查上轮的截图进程是否影响新任务。

## 真机记录

macOS 26.5.1 (25F80)，Apple Silicon arm64，Swift 6.2.4，Node 22.22.1，Codex 宿主经 Node 启动助手。原生构建、枚举、serve/MCP 拒绝、测试应用重启和旧进程标识拒绝通过。AXIsProcessTrusted 成功，未改动授权。该机测试应用返回的 AXWindows 项角色为 AXApplication，无法核实窗口，助手已过滤该项以避免遍历应用菜单。窗口树、AXValue、AXPress、过期快照、安全输入框、窗口关闭、录屏、遮挡、多屏、缩放、分辨率变化、最小化、系统撤权及 Developer ID 签名尚未验收。

后续在 Apple Silicon 上通过了 `node native/macos/e2e.mjs --capture` 的单窗口测试，包括设值、按钮调用、安全输入框排除、过期快照、窗口缩放、最小化拒绝、关闭及进程重启。另通过 Umeko 的 Pi 桥接在专用测试窗口中核对了输入、响应和截图。多屏、系统撤权及 Developer ID 签名仍需单独验证。
