# Invoked by test.ps1 with the same helper, request utilities and WPF references.
$modalExe = Join-Path (Split-Path -Parent $helper) ('Modal-' + [guid]::NewGuid().ToString('N') + '.exe')
$marker = "$modalExe.show"
$modal = $null
try {
    & $compiler /nologo /target:winexe /platform:x64 /reference:System.Xaml.dll @references "/out:$modalExe" (Join-Path $PSScriptRoot 'modal.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Failed to build modal fixture' }
    $info = [System.Diagnostics.ProcessStartInfo]::new($modalExe)
    $info.UseShellExecute = $false
    $modal = [System.Diagnostics.Process]::Start($info)
    $app = @{appId = $modalExe}
    $owner = $app + @{windowId = (Find-FixtureWindow 'CUA owner' -Attempts 150).id}
    for ($i = 0; $i -lt 25; $i++) {
        $tree = Invoke-HelperRequest tree $owner
        $box = $tree.elements | Where-Object { $_.role -eq 'CheckBox' }
        if ($box) { break }
        Start-Sleep -Milliseconds 80
    }
    if (!$box) { throw 'Owner checkbox missing' }
    $click = @{snapshotId=$tree.snapshotId; elementId=$box.id}
    $receipt = Invoke-HelperRequest clickElement ($owner + $click)
    if (!$receipt.dispatched -or $receipt.verification -ne 'changed') { throw 'Checkbox change not observed' }
    $tree = Invoke-HelperRequest tree $owner
    $box = $tree.elements | Where-Object { $_.role -eq 'CheckBox' }
    if ($box.toggleState -ne 'on') { throw 'Checkbox was not toggled' }
    $before = Invoke-HelperRequest screenshot $owner
    [IO.File]::WriteAllText($marker,'')
    $popup = $app + @{windowId = (Find-FixtureWindow 'CUA modal').id}
    Invoke-HelperRequest click ($owner + @{frameId=$before.frameId; x=15; y=15}) window_blocked
    Invoke-HelperRequest clickElement ($owner + @{snapshotId=$tree.snapshotId; elementId=$box.id}) window_blocked
    Invoke-HelperRequest pressKey ($owner + @{key='Enter'}) window_blocked
    foreach ($method in @('tree','screenshot','readScreen')) {
        $view = Invoke-HelperRequest $method $owner
        if (!$view.popup -or $view.popupTitle -ne 'CUA modal') { throw "Missing dialog metadata on $method" }
    }
    $dismiss = $view.labels | Where-Object { $_.text -eq 'Dismiss' }
    if (!$dismiss) { throw 'Missing modal button' }
    $action = @{snapshotId=$view.snapshotId; elementId=$dismiss.id}
    Invoke-HelperRequest clickElement ($popup + $action) stale_snapshot
    Invoke-HelperRequest click ($popup + @{frameId=$view.frameId; x=10; y=10}) stale_frame
    # A model can inspect both the numbered image and the tree before choosing.
    $null = Invoke-HelperRequest tree $owner
    $done = Invoke-HelperRequest clickElement ($owner + $action)
    if (!$done.dispatched -or $done.verification -ne 'dialog_closed') { throw 'Modal closure not verified' }
    if ((Find-FixtureWindow 'CUA resumed').id -ne $owner.windowId) { throw 'Lost original window' }
    if ((Invoke-HelperRequest tree $owner).popup) { throw 'Dialog outlived modal' }
    Remove-Item -LiteralPath $marker
    $null = Find-FixtureWindow 'CUA disabled'
    Invoke-HelperRequest tree $owner window_blocked
    Write-Output 'PASS UIA state verification, modal routing, blocked owner and token isolation'
} finally {
    if ($modal) {
        if (!$modal.HasExited) { $modal.Kill(); $modal.WaitForExit() }
        $modal.Dispose()
    }
    if (Test-Path -LiteralPath $marker) { Remove-Item -LiteralPath $marker }
    if (Test-Path -LiteralPath $modalExe) { Remove-Item -LiteralPath $modalExe }
}
