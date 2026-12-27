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

## 引擎与平台助手

`src/session.ts` 持有授权，`src/protocol.ts` 定义操作白名单与参数，`src/native.ts` 启动固定的本地文件并通过管道分派。助手只面向可信宿主，不包含用户确认界面，不应作为网络服务开放。操作串行，超过 15 秒会关闭原生连接。调用方此时可重置会话。

| method | params | result |
|---|---|---|
| listApps | {} | [{id, name}] |
| getWindows | appId | [{id, title}] |
| tree | appId, windowId | {snapshotId, elements: [{id, name, role, …}], truncated} |
| invoke | appId, windowId, snapshotId, elementId | {dispatched:true} |
| toggle (Windows UIA) | appId, windowId, snapshotId, elementId | {dispatched:true} |
| select (Windows UIA) | appId, windowId, snapshotId, elementId | {dispatched:true} |
| setValue | 同 invoke，增加字符串 value | {dispatched:true} |
| readScreen (macOS 14+) | appId, windowId | {frameId, width, height, active, labels: [{text, point: [x, y]}]} |
| screenshot | appId, windowId | {frameId, width, height, mimeType, data} |
| click | appId, windowId, frameId, x, y | {dispatched:true} |
| scroll | 同 click，增加有符号整数 delta | {dispatched:true} |
| typeText | appId, windowId, text | {dispatched:true} |
| pressKey | appId, windowId, key, modifiers? | {dispatched:true} |

原生响应直接使用 result 或 error，沿用请求的数字 id。窗口标识、快照标识、元素标识全部视为不可解析字符串。Windows 和 Linux X11 输入坐标基于最近一张该窗口客户区截图的物理像素。macOS 14 及以上版本的单窗口截图包含窗口边框，按屏幕缩放比输出物理像素，可按图中像素执行 click。优先 AXPress。已获桌面会话授权时，针对已核验窗口的定点点击可以将其置前并复查命中位置，其余情况保留单次确认。宿主在发出任一输入操作前使该窗口的树和截图同时失效。重复使用会收到 stale_snapshot 或 stale_frame。重新枚举窗口时也会清除观察记录。若助手未确认 dispatched 为 true，宿主返回 uncertain。操作后重新读取树、截图或窗口标题来核对预期变化。只可重复观察，不要自动重放操作。原生层不得回退为全桌面截图、全局键鼠事件或激活未获授权的窗口。不支持的操作显式返回 `unsupported`。

```json
{"id":1,"method":"listApps","params":{}}
{"id":1,"result":[{"name":"Fixture","id":"app-1"}]}
{"id":2,"method":"getWindows","params":{"appId":"app-1"}}
{"id":2,"result":[{"id":"window-1","title":"Test"}]}
{"id":3,"method":"screenshot","params":{"appId":"app-1","windowId":"window-1"}}
{"id":3,"error":{"code":"unsupported","message":"No capture backend available"}}
```
