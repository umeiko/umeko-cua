[CmdletBinding()]
param (
    [Parameter(Mandatory = $true)]
    [string] $OutputDirectory,
    [switch] $WindowOnly,
    [switch] $CursorOnly
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$helper = & (Join-Path $PSScriptRoot '..\build.ps1') -OutputDirectory $OutputDirectory
$fixtureExe = Join-Path (Split-Path -Parent $helper) ('CuaFixture-' + [guid]::NewGuid().ToString('N') + '.exe')
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$cursorExe = Join-Path (Split-Path -Parent $helper) ('CursorTest-' + [guid]::NewGuid().ToString('N') + '.exe')
try {
    & $compiler /nologo /target:exe /platform:x64 /reference:System.Windows.Forms.dll /reference:System.Drawing.dll "/out:$cursorExe" (Join-Path $PSScriptRoot 'Cursor.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Failed to build cursor test' }
    & $cursorExe $helper
    if ($LASTEXITCODE -ne 0) { throw 'Cursor test failed' }
} finally {
    if (Test-Path -LiteralPath $cursorExe) { Remove-Item -LiteralPath $cursorExe -Force }
}
if ($CursorOnly) { return }
& $compiler /nologo /target:winexe /platform:x64 /reference:System.Windows.Forms.dll /reference:System.Drawing.dll "/out:$fixtureExe" (Join-Path $PSScriptRoot 'Fixture.cs')
if ($LASTEXITCODE -ne 0) { throw 'Failed to build fixture' }

$script:sequence = 0
function Invoke-HelperRequest([string] $Method, [hashtable] $Parameters = @{}, [string] $ExpectError = '') {
    $script:sequence++
    $request = @{id = $script:sequence; method = $Method; params = $Parameters} | ConvertTo-Json -Compress -Depth 5
    $writer.WriteLine($request)
    $pending = $proc.StandardOutput.ReadLineAsync()
    if (!$pending.Wait(10000) -or !$pending.Result) { throw "No response to $Method" }
    $reply = $pending.Result | ConvertFrom-Json
    if ($reply.id -ne $script:sequence) { throw "Unexpected id for $Method" }
    if ($ExpectError) {
        if ($reply.error.code -ne $ExpectError) { throw "$Method expected $ExpectError, received error code '$($reply.error.code)'" }
        return
    }
    if ($reply.error) { throw "$Method failed $($reply.error.code) $($reply.error.message)" }
    if ($Method -in @('invoke','setValue','toggle','select','choose','click','scroll','pressKey','typeText')) {
        if (!$reply.result.dispatched) { throw "$Method was not dispatched" }
        return
    }
    return $reply.result
}

function Find-FixtureWindow([string] $Title, [int] $Attempts = 25) {
    for ($i = 0; $i -lt $Attempts; $i++) {
        $match = Invoke-HelperRequest getWindows $app | Where-Object { $_.title -eq $Title }
        if ($match) { return $match }
        Start-Sleep -Milliseconds 80
    }
    if ($Title -eq 'Applied 2 fixture-test' -and
        (Invoke-HelperRequest getWindows $app | Where-Object { $_.title -eq 'Button received up without Apply' })) {
        throw 'Button received mouse-up but did not raise Click. Do not retry or force foreground.'
    }
    throw "Missing fixture window '$Title'"
}

function Test-FixtureImage([hashtable] $Window, [string] $Color) {
    $frame = Invoke-HelperRequest screenshot $Window
    $stream = [System.IO.MemoryStream]::new([Convert]::FromBase64String($frame.data))
    $bitmap = [System.Drawing.Bitmap]::new($stream)
    try {
        if ($frame.mimeType -ne 'image/png' -or $bitmap.Width -ne $frame.width -or $bitmap.Height -ne $frame.height) {
            throw 'Image dimensions are inconsistent'
        }
        $pixel = $bitmap.GetPixel([int]($bitmap.Width * 0.8), [int]($bitmap.Height * 0.85))
        if ($pixel.ToArgb() -ne [System.Drawing.Color]::FromName($Color).ToArgb()) { throw "Expected $Color but saw $pixel" }
        return $frame
    } finally {
        $bitmap.Dispose()
        $stream.Dispose()
    }
}

$proc = [System.Diagnostics.Process]::new()
$proc.StartInfo.FileName = $helper
$proc.StartInfo.UseShellExecute = $false
$proc.StartInfo.CreateNoWindow = $true
$proc.StartInfo.RedirectStandardInput = $true
$proc.StartInfo.RedirectStandardOutput = $true
$proc.StartInfo.StandardOutputEncoding = [System.Text.UTF8Encoding]::new($false)
$fixture = $null
$wpf = $null
$wpfExe = Join-Path (Split-Path -Parent $helper) ('WpfFixture-' + [guid]::NewGuid().ToString('N') + '.exe')
try {
    $null = $proc.Start()
    $writer = [System.IO.StreamWriter]::new($proc.StandardInput.BaseStream, [System.Text.UTF8Encoding]::new($false))
    $writer.AutoFlush = $true
    $writer.WriteLine('{')
    $invalid = $proc.StandardOutput.ReadLineAsync()
    if (!$invalid.Wait(10000) -or ($invalid.Result | ConvertFrom-Json).error.code -ne 'invalid_request') {
        throw 'Expected invalid_request for broken JSON'
    }
    $fixture = Start-Process -FilePath $fixtureExe -PassThru
    $app = @{appId = $fixtureExe}
    $target = $app + @{windowId = (Find-FixtureWindow 'CUA target').id}
    $cover = $app + @{windowId = (Find-FixtureWindow 'CUA cover').id}
    if (!(Invoke-HelperRequest listApps | Where-Object { $_.id -ceq $fixtureExe })) { throw 'Missing fixture app' }
    Invoke-HelperRequest tree @{appId = 'wrong'; windowId = $target.windowId} stale_window
    Invoke-HelperRequest tree ($app + @{windowId = '12345'}) stale_window
    $null = Test-FixtureImage $cover Magenta
    $screen = Test-FixtureImage $target Lime
    if ((Find-FixtureWindow 'CUA target').id -ne $target.windowId) { throw 'Window identity changed on enumeration' }
    $crop = Invoke-HelperRequest screenshot ($target + @{region=@{x=30;y=105;width=80;height=30}})
    if ($crop.width -ne 80 -or $crop.height -ne 30) { throw 'Wrong crop dimensions' }
    Invoke-HelperRequest click ($target + @{frameId=$crop.frameId;x=80;y=10}) invalid_params
    $screen = Test-FixtureImage $target Lime
    $point = @{frameId = $screen.frameId; x = 50; y = 120}
    Invoke-HelperRequest click ($cover + $point) stale_frame
    Invoke-HelperRequest click ($target + @{frameId = $screen.frameId; x = -1; y = 5}) invalid_params
    Write-Output 'PASS app and window identity, covered client PNG, frame scope and bounds'
    $previous = Invoke-HelperRequest tree $target
    $tree = Invoke-HelperRequest tree $target
    $editor = $tree.elements | Where-Object { $_.role -eq 'Edit' -and !$_.password }
    $secret = $tree.elements | Where-Object { $_.password }
    $button = $tree.elements | Where-Object { $_.name -eq 'Apply' }
    if (!$editor -or !$button -or !$secret -or $secret.name -or
        ($tree | ConvertTo-Json -Depth 5) -match 'must-never-appear|CUA cover') {
        throw "Unexpected accessibility data ($($tree.elements.role -join ','))"
    }
    $invoke = @{snapshotId = $tree.snapshotId; elementId = $button.id}
    Invoke-HelperRequest invoke ($target + @{snapshotId = $previous.snapshotId; elementId = $button.id}) stale_snapshot
    Invoke-HelperRequest invoke ($cover + $invoke) stale_snapshot
    Invoke-HelperRequest setValue ($target + @{snapshotId = $tree.snapshotId; elementId = $secret.id; value = 'x'}) protected_element
    Invoke-HelperRequest setValue ($target + @{snapshotId = $tree.snapshotId; elementId = $editor.id; value = 'fixture-test'})
    Invoke-HelperRequest invoke ($target + $invoke)
    $null = Find-FixtureWindow 'Applied 1 fixture-test'
    Invoke-HelperRequest click ($target + $point) stale_frame
    Write-Output 'PASS UIA setValue and invoke confirmed from actual window title, password redaction and stale token checks'
    $tree = Invoke-HelperRequest tree $target
    $room = $tree.elements | Where-Object { $_.role -eq 'ComboBox' -and $_.name -eq 'Room' }
    if ($room.value -ne 'First') { throw 'Initial drop-down state unavailable' }
    $choice = $target + @{snapshotId = $tree.snapshotId; elementId = $room.id}
    Invoke-HelperRequest choose ($choice + @{value = 'Other'}) not_found
    Invoke-HelperRequest choose ($choice + @{value = 'Duplicate'}) ambiguous
    Invoke-HelperRequest choose ($choice + @{value = 'Second'})
    $tree = Invoke-HelperRequest tree $target
    if (($tree.elements | Where-Object { $_.role -eq 'ComboBox' }).value -ne 'Second') { throw 'Drop-down selection failed' }
    Write-Output 'PASS exact Windows dropdown, missing and duplicate choices'
    $option = $tree.elements | Where-Object { $_.name -eq 'Fixture option' }
    $secret = $tree.elements | Where-Object { $_.password }
    $button = $tree.elements | Where-Object { $_.name -eq 'Apply' }
    $changedEdit = $tree.elements | Where-Object { $_.role -eq 'Edit' -and !$_.password }
    if ($changedEdit.value -ne 'fixture-test' -or $null -ne $secret.value) { throw 'Incorrect edit value / password redaction' }
    if ($option.toggleState -ne 'off' -or $null -ne $secret.toggleState -or $null -ne $secret.selected) {
        throw 'Invalid control states'
    }
    $binding = $target + @{snapshotId = $tree.snapshotId}
    Invoke-HelperRequest toggle ($binding + @{elementId = $secret.id}) protected_element
    Invoke-HelperRequest select ($binding + @{elementId = $secret.id}) protected_element
    Invoke-HelperRequest toggle ($binding + @{elementId = $button.id}) unsupported
    Invoke-HelperRequest select ($binding + @{elementId = $option.id}) unsupported
    Invoke-HelperRequest toggle ($binding + @{elementId = $option.id})
    $valid = Test-FixtureImage $target Lime
    Invoke-HelperRequest screenshot $cover capture_blank
    Invoke-HelperRequest click ($target + @{frameId = $valid.frameId; x = 50; y = 120}) stale_frame
    Write-Output 'PASS protected and unsupported UIA actions rejected, all-black cover rejected'
    $screen = Test-FixtureImage $target Lime
    Invoke-HelperRequest scroll ($target + @{x = 16; y = 186; delta = 120; frameId = $screen.frameId})
    $null = Find-FixtureWindow 'Wheel 120'
    $screen = Test-FixtureImage $target Lime
    Invoke-HelperRequest click ($target + @{x = [int]($screen.width * 0.15); y = [int]($screen.height * 0.48); frameId = $screen.frameId})
    $null = Find-FixtureWindow 'Applied 2 fixture-test'
    Invoke-HelperRequest pressKey ($target + @{key = 'A'; modifiers = @('Ctrl')}) unsupported
    Write-Output 'PASS targeted wheel, click, unsupported modifier rejection'
    # Invoking a background button must not implicitly focus the editor.
    $screen = Invoke-HelperRequest screenshot $target
    Invoke-HelperRequest click ($target + @{x=50; y=30; frameId=$screen.frameId})
    Start-Sleep -Milliseconds 100
    Invoke-HelperRequest typeText ($target + @{text = [string][char]0x4e2d})
    $null = Find-FixtureWindow "Character 20013"
    Invoke-HelperRequest pressKey ($target + @{key = "K"; modifiers = @()})
    $null = Find-FixtureWindow "Key K"
    Write-Output "PASS focused text and key messages"
    Invoke-HelperRequest listDisplays @{} denied
    if (-not $WindowOnly) {
        $grant = @{continuousActivity = $true; screenControl = $true}
        $primary = Invoke-HelperRequest listDisplays $grant | Where-Object { $_.primary }
        $display = $grant + @{displayId = $primary.id}
        $null = Invoke-HelperRequest focus ($target + $grant)
        Start-Sleep -Milliseconds 250
        $crop = Invoke-HelperRequest displayScreenshot ($display + @{region=@{x=0; y=0; width=120; height=90}})
        if ($crop.width -lt 120 -or $crop.height -lt 90) { throw 'Unexpected display region size' }
        Invoke-HelperRequest displayScreenshot ($display + @{region=@{x=$primary.width; y=0; width=100; height=90}}) invalid_region
        $shot = Invoke-HelperRequest displayScreenshot $display
        if (!$shot.data -or $shot.width -ne $primary.width -or $shot.height -ne $primary.height) { throw 'Invalid display frame' }
        # Fixture starts at (75,75). Map the public textbox to screenshot pixels.
        Add-Type -AssemblyName System.Windows.Forms
        $area = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
        $click = $display + @{frameId=$shot.frameId; x=[int](180*$shot.width/$area.Width); y=[int](138*$shot.height/$area.Height)}
        $null = Invoke-HelperRequest displayClick $click
        Invoke-HelperRequest displayClick $click stale_frame
        Start-Sleep -Milliseconds 200
        $shot = Invoke-HelperRequest displayScreenshot $display
        $null = Invoke-HelperRequest displayTypeText ($display + @{frameId=$shot.frameId; text=[string][char]0x4e2d})
        $null = Find-FixtureWindow 'Character 20013'
        $shot = Invoke-HelperRequest displayScreenshot $display
        $null = Invoke-HelperRequest displayPressKey ($display + @{frameId=$shot.frameId; key='K'; modifiers=@('Control')})
        $null = Find-FixtureWindow 'Key K'
        $end = Invoke-HelperRequest endActivity
        if (!$end.ended -or $end.stopped) { throw 'Failed to dismiss indicator' }
        Write-Output 'PASS display authorization, capture, click, single-use frame, Unicode, chord and indicator teardown'
    }
    & (Join-Path $PSScriptRoot 'labels.ps1') -Window $target
    $fixture.Kill()
    $fixture.WaitForExit()
    Invoke-HelperRequest tree $target stale_window
    Write-Output 'PASS process exit invalidates prior target'

    $framework = Split-Path -Parent $compiler
    $references = @('WindowsBase.dll','PresentationCore.dll','PresentationFramework.dll','UIAutomationTypes.dll') |
        ForEach-Object { '/reference:' + (Join-Path $framework "WPF\$_") }
    & $compiler /nologo /target:winexe /platform:x64 /reference:System.Xaml.dll @references "/out:$wpfExe" (Join-Path $PSScriptRoot 'WpfFixture.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Failed to build WPF fixture' }
    # Cold WPF startup on hosted machines can exceed two seconds. Poll only discovery.
    $wpf = Start-Process -FilePath $wpfExe -PassThru
    $app = @{appId = $wpfExe}
    $target = $app + @{windowId = (Find-FixtureWindow 'CUA WPF' -Attempts 150).id}
    for ($i = 0; $i -lt 25; $i++) {
        $tree = Invoke-HelperRequest tree $target
        $editor = $tree.elements | Where-Object { $_.role -eq 'Edit' -and $_.name -eq 'WPF editor' }
        $locked = $tree.elements | Where-Object { $_.role -eq 'Edit' -and $_.name -eq 'WPF read only' }
        $apply = $tree.elements | Where-Object { $_.role -eq 'Button' -and $_.name -eq 'WPF apply' }
        if ($editor -and $locked -and $apply) { break }
        Start-Sleep -Milliseconds 100
    }
    if (!$editor -or !$locked -or !$apply) { throw 'Incomplete WPF accessibility tree' }
    $binding = $target + @{snapshotId = $tree.snapshotId}
    Invoke-HelperRequest setValue ($binding + @{elementId = $locked.id; value = 'x'}) read_only
    Invoke-HelperRequest setValue ($binding + @{elementId = $editor.id; value = 'fixture-test'})
    Invoke-HelperRequest invoke ($binding + @{elementId = $apply.id})
    $null = Find-FixtureWindow 'WPF applied fixture-test'
    Write-Output 'PASS WPF read-only rejection, UIA setValue and invoke with title readback'
    & (Join-Path $PSScriptRoot 'modal.ps1')
} finally {
    if ($wpf) {
        if (!$wpf.HasExited) { $wpf.Kill(); $wpf.WaitForExit() }
        $wpf.Dispose()
    }
    if (Test-Path -LiteralPath $wpfExe) { Remove-Item -LiteralPath $wpfExe -Force }
    if ($fixture -and !$fixture.HasExited) { $fixture.Kill(); $fixture.WaitForExit() }
    if (!$proc.HasExited) {
        if ($writer) { $writer.Dispose() } else { $proc.StandardInput.Close() }
        if (!$proc.WaitForExit(1500)) { $proc.Kill(); $proc.WaitForExit() }
    }
    $proc.Dispose()
    if ($fixture) { $fixture.Dispose() }
    Remove-Item -LiteralPath $fixtureExe -Force
}
