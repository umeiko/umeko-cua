# Umeko CUA

在 Umeko Desktop 或 MCP 客户端中，用 JavaScript 操作经用户批准的本机应用。可独立运行，也可由 Umeko Desktop 的本地能力管理器离线安装。

## 快速开始

使用 Node.js 22.12 以上版本，推荐 Node 24。在目标平台安装编译依赖后，从仓库根目录执行以下命令。

```sh
npm ci --ignore-scripts
npm test
npm run build:native
node dist/cli.js --help
```

| 系统 | 依赖 | 当前范围 |
|---|---|---|
| [Windows x64](native/windows/README.md) | .NET Framework 4.8 SDK (x64 TlbImp)、交互桌面 | UIA 控件树、设值、调用、窗口截图、定向键鼠消息、整屏截图与前台键鼠 |
| [macOS](native/macos/README.md) | Xcode Command Line Tools、辅助功能授权 | Swift AX 控件树、设值、焦点输入和组合键。macOS 14+ 支持单窗口与整屏截图、文字定位、视觉点击和定点滚动。权限和验收范围见平台说明 |
| [Linux](native/linux/README.md) | 系统 Python 3、PyGObject、AT-SPI 2、会话 D-Bus，构建另需 C++17 和 X11 开发库 | AT-SPI 控件及文本操作，X11 单窗口定向输入、整屏截图及前台键鼠。Wayland 只支持 AT-SPI |

### 连接 Umeko Desktop

在 Umeko Desktop 的「设置 → 电脑操作」中安装或更新组件，然后新建本机对话。默认在会话首次使用时确认控制范围，本机 ACP 客户端可通过 `session/request_permission` 确认。开启「默认同意电脑控制」后，本机对话和本机 ACP 会话无需再次确认，操作系统权限仍须单独授予。

在 Windows x64、原生 X11 和 macOS 14+ 上，获得整屏授权后可用 `inspect(await cua.listDisplays())` 查看显示器，使用 `let screen = await cua.getDisplay()` 选主屏。Windows 支持直接连续操作。X11 和 macOS 仍需在每次整屏输入前获取新画面。操作期间可点浮条上的「停止」撤销授权。整屏操作不向 MCP 开放。

开发时也可以在启动 Desktop 前，将 `UMEKO_CUA_ENTRY` 指向自己审查或构建的 `dist/cli.js` 绝对路径。

### 连接 MCP

客户端需支持表单式 elicitation。使用本机 Node 的绝对路径作为 command，args 填入编译后入口的绝对路径和 `mcp`。缺少确认能力时会拒绝读取窗口。

```json
{"mcpServers":{"umeko-cua":{"command":"/absolute/path/to/node","args":["/absolute/path/to/umeko-cua/dist/cli.js","mcp"]}}}
```

通过 `cua_get_api_reference` 查询用法，`cua_run_code` 执行，`cua_reset` 清空授权与脚本上下文。每个连接只服务一个会话，不要跨用户或会话复用引擎。

### 操作示例

```js
inspect(await cua.listApps())
```

再选择测试应用，并在用户确认后读取控件。

```js
const app = await cua.getApp("Fixture")
const win = await app.getWindow()
inspect(await win.tree())
```

```js
const button = await win.find({ name: "Apply" })
await button.invoke()
inspect(await win.tree())
```

更多示例见 [Computer Use Skill](skills/computer-use/SKILL.md)。模型返回的是 JavaScript，不需要在每次调用时启动单独的脚本解释器。引擎使用 QuickJS WASM，正常完成的单元会保留顶层变量。脚本没有 Node 文件、网络、子进程或模块接口。授权、目标校验和超时在宿主侧处理。允许操作应用也可能间接影响该应用能访问的文件、网络或账号，预览时请使用专门的测试应用。截图可能包含敏感内容，只有需要时才请求。

### Windows 直接输入

整屏或窗口操作均可连续点击、滚动、输入文字和按键，无需先截图，也不依赖 UIA 命中控件。以下示例在已知输入框位置的情况下，点击后输入并按回车。

```js
let screen = await cua.getDisplay()
await screen.click({x:500, y:240, raw:true})
await screen.typeText("example")
await screen.pressKey("Enter")
```

`win.click([x,y])`、`screen.scroll([x,y],-120)` 等在未截图时使用相对窗口客户区或所选显示器左上角的物理像素。截图后使用最近一张图上的坐标，裁剪和缩放映射可重复使用，整屏映射在本轮结束时清除。传入 `{x,y,raw:true}` 可在单次点击或滚动时使用原始物理像素。显示器的物理尺寸见 `pixelWidth`、`pixelHeight`，截图尺寸见 `screenshotSize`。

已获整屏授权时，前台窗口和整屏输入使用 Windows 系统事件，整屏键盘输入会送往当前焦点。后台窗口或仅有应用授权的窗口使用定向消息，部分应用可能忽略它们。请核实操作结果后再决定是否重试。

### Windows 编号操作

`inspect(await win.readScreen())` 同时返回编号图和可访问控件。若主窗口被自身模态弹窗阻塞，返回弹窗内容。按本次编号调用 `await win.click(3)`，或用最近控件树的 ID 调用 `await win.click(id)`。精细操作可用 `inspect(await win.zoom({x:40,y:50,width:240,height:160},2))`，在放大后的图上取点。输入后重新观察，点击回执仅表示观测到的变化，核实业务结果后再决定下一步。

## 开发与交接

- [协议与生命周期](docs/protocol.md)
- [并行开发分工与验收清单](docs/handoff.md)
- [测试与构建工作流](.github/workflows/ci.yml)

`npm run bundle -- <新目录>` 从已安装的锁定依赖、当前平台原生程序和编译输出生成离线目录。包含 `capability.json` 和引擎入口，仍需宿主 Node。Linux 运行依赖和支持范围见 [Linux 说明](native/linux/README.md)。该命令不会签名、上传或修改 Desktop 目录。

### 离线验收和归档

在全新工作区完成上述构建后，用以下命令验证本地能力目录。检查会核对助手的 SHA-256 和长度，分别启动打包后的 Desktop 协议和 MCP 入口，运行无需桌面权限的脚本。它不会启动真实 Desktop 界面或修改其他仓库。

```sh
npm run bundle -- out/check
node scripts/check-bundle.mjs out/check
python3 scripts/archive.py out/check out/packages
```

归档脚本按名称、版本、操作系统和架构生成不可覆盖的 tar.gz 和 SHA-256 校验文件。相同输入文件、Python 和 zlib 版本下归档顺序、时间、权限和所有者固定。原生编译或签名产生的差异会保留。开发归档仅供本地使用，校验值只对应实际生成的文件。正式发布需要独立版本号和真实资产，再登记目录。不要把本地摘要视为发布凭据。

Windows 本机整屏授权后，`let app = await cua.openApp("writer")` 可用简称从桌面打开应用。`app.opened === true` 后可直接 `await app.getWindow()`。候选不唯一或拼写相近时只返回建议，结果未确认时先核对前台。窗口和桌面点击按指定坐标派发，回执中 `snapped` 为 `false`。

Windows 的整屏授权允许用 `screen.taskbar()` 定位当前屏幕的任务栏按钮。确认名称和类型后，将该次观察返回的 `point` 传给 `screen.click`。屏幕局部截图 `screen.screenshot({region:{x,y,width,height}})` 使用整屏预览坐标，输入点相对于新的截图。锁屏请等待用户返回。Windows 搜索框的 `typeText` 可能额外返回 `queryVerified`，只说明输入内容与搜索框一致。打开后可在脚本里检查 `screenshot()` 的 `foreground` 和 `foregroundTitle` 是否匹配目标应用，无需返回桌面图。

Windows 的具名控件可用 win.fill({Name:"Alice"})、win.setChecked("Label",true) 和 win.choose("Room","A") 操作。每次写入后重新读取界面。只支持名称唯一的公开控件，choose 适用于标准 Windows 下拉框。注意检查 verified 和最终回执，失败时可能已部分写入。

本仓库采用 MIT 许可证。接口设计参考 [DeepSeek Harness Computer Use](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.4.0-alpha.2/packages/computer-use)。平台实现独立编写。第三方依赖按各自许可证分发。
