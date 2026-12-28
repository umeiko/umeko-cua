# Windows helper

Requires an interactive Windows x64 desktop with per-monitor DPI v2 support
(Windows 10 1703+) and the .NET Framework compiler, UI Automation assemblies and .NET Framework 4.8 SDK (x64 TlbImp). Only the build needs the SDK.
With local display consent, openApp matches registered AppsFolder names. It invokes the registered item's Open action and checks the identity of the foreground window. It never types into Search or uses a command string. A background launch can remain unconfirmed. Check the returned status before further input.
Clicks just outside a single eligible control may be corrected by up to five physical pixels to the edge plus a two-pixel inset. The helper rechecks ownership, pixels and accessibility at the destination. Taskbar and scroll coordinates are unchanged.

Run these commands in PowerShell from this directory.

    .\build.ps1 -OutputDirectory ..\..\out\windows
    .\tests\test.ps1 -OutputDirectory ..\..\out\windows

The test rebuilds the helper, starts a disposable WinForms process with two
overlapping windows, checks PNG pixels and actual UI changes, then closes its
processes and removes the fixture binary. Keep the test windows unobstructed by
other applications for the posted-click check. The test only targets its unique
fixture executable.

## Host contract

Run one helper per trusted session using redirected UTF-8 JSON lines on stdin
and stdout. Enforce authorization and per-call deadlines in the host. A stuck
UIA provider or PrintWindow call can block the process. After a timeout discard
the helper and its tokens. Avoid replaying actions with uncertain results.

    {"id":1,"method":"listApps","params":{}}

- Pass an exact executable path from listApps as appId to getWindows. Use that
  appId and the opaque windowId returned in the window's id for every other call.
  The helper keeps up to 1,024 window bindings and checks handle, thread, PID,
  process creation time, class and image path again on use.
- tree returns the current snapshotId and element ids for invoke, setValue, toggle and select.
  The helper retains one tree, visits up to 256 nodes, limits depth to 32 and
  stops traversal after a soft three-second budget. Password nodes omit names
  and descendants. No field values are requested. App-provided labels, window
  titles and screenshots may still contain sensitive material.
- screenshot asks the selected window to render its client via PrintWindow.
  GPU or protected surfaces may be blank. This window method never falls back to desktop capture. Limits are 12 megapixels and 15 MiB of encoded PNG data. For click
  or scroll pass frameId and physical client pixel x and y. A positive wheel
  delta of 120 scrolls up one notch. Capture again after each action. A frame
  checks target, size and DPI, but application content can change meanwhile.
- typeText and pressKey require a focused control in the selected window.
  Posted messages can be ignored by the application. A covered button may
  reject clicks even if UIA invoke works. Verify resulting state after actions.
  Window-directed messages do not synthesize modifier chords or move the pointer. A target may
  itself change focus while processing requests.

## Desktop display control

On Windows, `inspect(await win.readScreen())` pairs a numbered image with the current window’s accessible controls. A blocked owner can show its own active modal dialog. Use `await win.click(3)` for a number or `await win.click(id)` for a control ID from the latest tree. For detail, `inspect(await win.zoom({x:40,y:50,width:240,height:160},2))` captures a new region. Use its own pixel coordinates. Refresh after input. A receipt reports observed changes. Check the resulting state before any retry.

With a local Desktop display grant, `win.focus()` requests foreground activation.
The separate display interface uses physical monitor bounds and scales the preview
to at most 1024 pixels on its longest edge. Each observation authorizes one
input for up to 60 seconds. Pointer dispatch checks the visible application,
foreground and target patch before sending absolute virtual-desktop coordinates.
Keyboard dispatch requires a non-password focused control on the selected display.
It supports Unicode and Ctrl, Shift and Alt chords. The indicator runs on a
dedicated STA so Stop stays responsive between requests. MCP has no display grant.

## Integration checks and recovery

From the repository root on an interactive Windows x64 test desktop, run:

    npm ci --ignore-scripts
    npm test
    npm run build:native
    .\native\windows\tests\test.ps1 -OutputDirectory .\out\native-tests
    node scripts/windows-e2e.mjs

The PowerShell test also creates a WPF executable with a unique name. It
checks read-only rejection, writes the editable field, invokes the button and
reads back the resulting title. The CLI probe uses a separate disposable
WinForms executable. Its test host answers approvals only after matching the
executable path and name. It first denies access, then grants it after reset.
After Apply, that form deliberately blocks inside the next print handler.
The probe checks the script timeout, loss of JS bindings and renewed approval
before reading back the blocked form's caption. Neither probe saves images.

The Node host caps outgoing records at 1 MiB and incoming lines at 16 MiB.
It closes both pipes and terminates the helper on cancellation or timeout.
The Windows helper also arms a 20-second timer during each dispatch and
response write in case the host disappears while a provider blocks. Exit
124 means the helper abandoned an operation whose effect may be unknown.

### Coverage and capture alternatives

Local development checks on macOS 26.5.1 arm64 used Node 22.22.1,
`npm run build` and `node --test test/native.test.mjs`. The six shared
transport checks used real Node child processes for cancellation, pipe EOF
and shutdown, with a simulated clock for the 15-second deadline. Windows UI
coverage requires the separate Windows job above. Chrome,
physical mixed-DPI monitor moves and the orphan watchdog remain unverified.

A Windows Graphics Capture prototype would need to bind the capture item
to the selected HWND, verify ownership again after frame arrival, and prove
the crop maps to physical client pixels across DPI and size changes. A
picker selection without provable identity, permission loss, minimization or
stale geometry must stop capture. No Graphics Capture path ships here.

## Background controls

Use UI Automation first. Each action requires the matching UIA pattern. The
helper checks the window, ancestry, password protection and enabled state
again before dispatch. Missing patterns return `unsupported`. A dispatch
receipt does not confirm a change. Observe the result before continuing.

```js
const option = await win.find({role:"CheckBox", name:"Fixture option"})
if (option.toggleState === "off") await option.toggle()
inspect((await win.find({role:"CheckBox", name:"Fixture option"})).toggleState)
const item = await win.find({role:"ListItem", name:"Second item"})
if (item.selected === false) await item.select()
inspect((await win.find({role:"ListItem", name:"Second item"})).selected)
```

`win.toggle(id)` advances one state, which can include `indeterminate`.
`win.select(id)` selects one item exclusively, including in a multiselect list.
Omitted states mean unknown. Do not infer false. All-black clients return
`capture_blank` and invalidate the old frame, including genuinely black
content. This check cannot detect every partial, stale or protected image.

After building the host and helper, run these probes separately on an idle
interactive desktop. The Qt probe needs a local Python installation with
PyQt6. Each probe authorizes only its private fixture executable through
the Desktop serve protocol. No changes are made to installed applications.

    node scripts/windows-background.mjs
    node scripts/windows-compat.mjs
    npm run bundle -- out/check
    node scripts/windows-background.mjs --bundle

### Local validation on Windows x64 build 26300, Node 24.19

WinForms (covered by its companion window), WPF and Qt 6 confirmed text
edits and invocation by title, then checkbox and list state by fresh trees.
Foreground HWND and physical pointer sampling observed zero changes in
73 WinForms, 76 WPF and 83 Qt samples
with the built host. Sampling can miss transient changes. No simultaneous
human input was tested. The probes fail on any observed change, including
unrelated user activity. A browser profile alone cannot isolate a Chrome
executable grant or ensure a non-activating launch. Chrome was skipped.

The managed UIA client activated the WinForms window on a hosted runner.
The helper now creates the tree and requests all patterns through one
[IUIAutomation2 client with AutoSetFocus disabled](https://learn.microsoft.com/en-us/windows/win32/api/uiautomationclient/nf-uiautomationclient-iuiautomation2-put_autosetfocus).
The build embeds the required COM interfaces from the system type library.
The packaged CI probe and local probe use the same ordinary fixtures and
check foreground ownership during UIA as well as full lifecycle changes.

The helper compares the selected HWND with the foreground window before
and after synchronous UIA actions. On `foreground_changed`, stop and
inspect before doing anything else. The operation may already have taken
effect. This check cannot prevent provider behavior, cover asynchronously
opened dialogs or detect activation that ended before the call returned.
The helper never attempts to restore focus.

The local native probe passed the covered-color check, rejected a controlled
black client and stale coordinates, and confirmed wheel delivery. The button
received the posted mouse-up but did not raise Click on this desktop. The
strict posted-click assertion remains in place. No focus or cursor workaround
was used. Prefer UIA invoke for this control.
