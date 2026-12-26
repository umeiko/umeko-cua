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
