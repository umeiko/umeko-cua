# Windows helper

Requires an interactive Windows x64 desktop with per-monitor DPI v2 support
(Windows 10 1703+) and the .NET Framework 4.x compiler and UI Automation assemblies.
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
- tree returns the current snapshotId and element ids for invoke and setValue.
  The helper retains one tree, visits up to 256 nodes, limits depth to 32 and
  stops traversal after a soft three-second budget. Password nodes omit names
  and descendants. No field values are requested. App-provided labels, window
  titles and screenshots may still contain sensitive material.
- screenshot asks the selected window to render its client via PrintWindow.
  GPU or protected surfaces may be blank. The helper never captures the
  desktop. Limits are 12 megapixels and 15 MiB of encoded PNG data. For click
  or scroll pass frameId and physical client pixel x and y. A positive wheel
  delta of 120 scrolls up one notch. Capture again after each action. A frame
  checks target, size and DPI, but application content can change meanwhile.
- typeText and pressKey require a focused control in the selected window.
  Posted messages can be ignored by the application. A covered button may
  reject clicks even if UIA invoke works. Verify resulting state after actions.
  Modifier chords are unsupported. The helper never requests foreground
  activation, moves the pointer or uses global input injection. A target may
  itself change focus while processing requests.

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
coverage requires the separate Windows job above. Chrome, Qt on Windows,
physical mixed-DPI monitor moves and the orphan watchdog remain unverified.

A Windows Graphics Capture prototype would need to bind the capture item
to the selected HWND, verify ownership again after frame arrival, and prove
the crop maps to physical client pixels across DPI and size changes. A
picker selection without provable identity, permission loss, minimization or
stale geometry must stop capture. No Graphics Capture path ships here.
