# Umeko CUA 协议 v1

## Desktop 与引擎

宿主为每个会话启动一个 `node /absolute/path/dist/cli.js serve`。标准输入输出为 UTF-8 JSON Lines，每行一个完整对象，日志只能写到标准错误。每个会话一次只运行一个脚本单元。宿主负责进程级截止时间与取消，取消时关闭输入并终止对应进程。请在重置或失去连接后重新观察桌面，已经送达的输入不会回滚。

```json
{"id":1,"method":"run","params":{"code":"const app = await cua.getApp('Fixture'); inspect(await app.getWindows())","timeoutMs":60000}}
{"method":"approval","params":{"requestId":"unique","appId":"exact-app-id","name":"Fixture"}}
{"method":"approvalResult","params":{"requestId":"unique","allowed":true}}
{"id":1,"result":{"content":[{"type":"text","text":"[]"}]}}
{"id":2,"method":"reset","params":{}}
```

1. `run` 的 id 是整数。脚本默认限时 30 秒，最多 120 秒，包含等待授权的时间。Desktop 端单次脚本上限 64000 字符，serve 端上限 100000 字符。一次最多派发 128 个原生请求。
2. `listApps` 返回可发现应用的标识和名称，不含窗口标题。应用标识可能包含程序路径。第一次 `getWindows` 触发用户确认，只有相同 requestId 对应的布尔值 true 生效。宿主必须通过可信界面向用户说明并确认授权范围。若引擎在 approval 中声明 `supportsSessionControl:true`，已获取本地会话控制许可的桌面宿主可在允许时附带 `sessionControl:true`。仅认可匹配的宿主回复，脚本不能设置该参数。旧客户端和 MCP 维持原有单次确认。拒绝、取消或缺失确认能力都不能当成同意。
3. 通过后的应用授权限当前引擎进程，覆盖该应用的所有窗口。Windows 以可执行路径识别应用，macOS 和 Linux 还包含进程身份。对窗口的每个调用都校验应用和上次返回的窗口集合。重置、取消、脚本超时或会话退出后不复用旧授权。
4. 返回的 content 为 text 或 image 数组。图片使用 `{"type":"image","data":"base64","mimeType":"image/png"}`。serve 模式将结果限制在 11 MiB。宿主发往原生助手的每行请求含换行最多 1 MiB，响应行最多 16 MiB。错误结构为 `{"id":1,"error":{"code":"denied","message":"..."}}`。不重放可能已经生效的操作。
5. MCP 模式使用 `node dist/cli.js mcp`，需支持表单式 elicitation，未提供免确认选项。每个 stdio 连接只绑定一个会话。
6. macOS、Windows 和原生 X11 桌面宿主可在每次 `run` 消息的顶层传入 `"continuousActivity":true`。收到顶层含 `"supportsEndActivity":true` 的响应后，宿主在整轮结束时发送一次无 id 的 `{"method":"endActivity"}` 通知。通知无响应，收起浮层并保留脚本变量及授权。macOS 本轮用过截图或读屏时，释放原生进程及窗口句柄，下一轮重新选择窗口。该选项不授予任何操作权限，脚本和 MCP 均不能设置。
7. Windows x64、原生 X11 和 macOS 14+ 的本地交互式桌面会话可使用整屏接口。桌面宿主须向用户明确说明可查看任一显示器上的桌面、其他应用和通知，截图及文字可能传给当前模型。用户同意后，宿主在每次 `run` 顶层同时传入 `"continuousActivity":true` 和 `"screenControl":true`。旧的应用授权、脚本参数、MCP 或非交互模式均无法开启整屏能力。

脚本可用 `await cua.wait(ms)` 等待界面刷新。参数为 0 到 10000 的整数毫秒。等待由宿主完成，计入脚本总时限，取消后不会继续执行后续操作。窗口方法按平台能力提供，实际投递前仍需核验权限、焦点和窗口归属。

## 引擎与平台助手

`src/session.ts` 持有授权，`src/protocol.ts` 定义操作白名单与参数，`src/native.ts` 启动固定的本地文件并通过管道分派。助手只面向可信宿主，不包含用户确认界面，不应作为网络服务开放。操作串行，超过 15 秒会关闭原生连接。调用方此时可重置会话。

| method | params | result |
|---|---|---|
| listApps | {} | [{id, name}] |
| getWindows | appId | [{id, title}] |
| focus (macOS，获整屏授权的 Windows / X11) | appId, windowId | {dispatched:true} |
| tree | appId, windowId | {snapshotId, elements: [{id, name, role, …}], truncated} |
| invoke | appId, windowId, snapshotId, elementId | {dispatched:true} |
| toggle (Windows UIA) | appId, windowId, snapshotId, elementId | {dispatched:true} |
| select (Windows UIA) | appId, windowId, snapshotId, elementId | {dispatched:true} |
| setValue | 同 invoke，增加字符串 value | {dispatched:true} |
| readScreen (macOS 14+) | appId, windowId | {frameId, width, height, active, labels: [{text, point: [x, y]}]} |
| screenshot | appId, windowId | {frameId, width, height, mimeType, data, active?} |
| click | appId, windowId, frameId?, x, y | {dispatched:true} |
| scroll | 同 click，增加有符号整数 delta | {dispatched:true} |
| typeText | appId, windowId, text | {dispatched:true} |
| pressKey | appId, windowId, key, modifiers? | {dispatched:true} |
| listDisplays | — | [{id, name, primary, width, height, pixelWidth?, pixelHeight?}] |
| displayReadScreen (macOS 14+) | displayId | {displayId, frameId, width, height, labels: [{text, point: [x, y]}]} |
| displayScreenshot | displayId | {displayId, frameId, width, height, mimeType, data} |
| displayClick | displayId, frameId?, x, y | {dispatched:true} |
| displayScroll | displayId, frameId?, x, y, delta | {dispatched:true} |
| displayTypeText (Windows / X11) | displayId, frameId?, text | {dispatched:true} |
| displayPressKey (Windows / X11) | displayId, frameId?, key, modifiers? | {dispatched:true} |

用 `inspect(await cua.listDisplays())` 查看显示器，`screenshotSize` 是该显示器整屏截图的像素尺寸，Windows 还返回物理尺寸 `pixelWidth` 和 `pixelHeight`。用 `let screen = await cua.getDisplay(id)` 选择其一，省略 ID 选择主屏。`await screen.click([x,y])` 点击指定位置，`await screen.scroll([x,y],-400)` 向下滚动。macOS 14+ 上用 `inspect(await screen.readScreen())` 读屏后也可 `await screen.clickText("唯一标签")`。

表中 `frameId?` 仅在 Windows 可省略。Windows 窗口和整屏输入无需截图。点坐标缺省为窗口客户区或所选显示器左上角起算的物理像素。传入相应窗口或显示器的最近 `frameId` 时，原生层套用该图的裁剪与缩放映射。SDK 会自动保留并重复使用各目标的最近映射。调用 `endActivity` 后清除整屏映射，窗口映射保留至下次捕获或窗口绑定失效。点击或滚动传 `{x,y,raw:true}` 时，SDK 只为本次操作省略 `frameId`。键盘输入无需映射。宿主仅在本轮已获整屏授权时给窗口输入附加 `screenControl:true`，此时前台窗口使用系统输入。其余窗口输入用定向消息。控件树与编号操作仍需有效的 `snapshotId`。

Windows 和原生 X11 使用最长边不超过 1024 像素的整屏 PNG。整屏点击和滚动会移动系统指针，文字和快捷键发送到当前焦点。使用 `screen.typeText(text)` 或 `screen.pressKey("a", ["Control"])`。macOS 和 X11 整屏输入要求最近一次整屏观察，输入后需要重新观察。

macOS 整屏输入只支持可核验的可见应用窗口。引擎核对窗口层级、进程、前台状态、目标区域像素和系统辅助功能命中结果。可访问的后台按钮支持 AXPress。滚动与自绘控件点击要求目标窗口在前台，需要时执行 `await win.focus()` 并重新观察。系统界面、受保护输入、被遮挡或无法核验的目标都不可操作。

原生响应直接使用 result 或 error，沿用请求的数字 id。窗口标识、快照标识、元素标识全部视为不可解析字符串。窗口输入使控件树失效，重复使用旧 ID 会收到 `stale_snapshot`。X11 和 macOS 的窗口指针操作要求最近的截图或读屏，输入后继续使用旧帧将收到 `stale_frame`。X11 窗口坐标基于客户区截图的物理像素。

macOS 14 及以上版本的单窗口截图包含窗口边框，启用连续操作时按比例缩至最长边不超过 1024 像素。readScreen 返回同一尺寸下的坐标，click 和 scroll 均使用该尺寸。辅助功能窗口和进程未变时，重新枚举保留窗口 ID。滚动增量为非零整数，负值向下。点击优先 AXPress。已获桌面会话授权时，针对已核验窗口的点击或滚动可以将其置前并复查命中位置，键盘输入只发送到已经获得焦点的窗口。未获桌面会话授权时，进程输入保留单次确认。

若助手未确认 dispatched 为 true，宿主返回 uncertain。操作后重新读取树、截图或窗口标题来核对预期变化。不要自动重放操作。未获整屏授权时原生层不得回退为全桌面截图、全局键鼠事件或激活未获授权的窗口。不支持的操作显式返回 `unsupported`。

```json
{"id":1,"method":"listApps","params":{}}
{"id":1,"result":[{"name":"Fixture","id":"app-1"}]}
{"id":2,"method":"getWindows","params":{"appId":"app-1"}}
{"id":2,"result":[{"id":"window-1","title":"Test"}]}
{"id":3,"method":"screenshot","params":{"appId":"app-1","windowId":"window-1"}}
{"id":3,"error":{"code":"unsupported","message":"No capture backend available"}}
```
