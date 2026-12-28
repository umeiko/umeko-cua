# Run after the standard window fixture's keyboard checks (cover dismissed).
param([Parameter(Mandatory=$true)][hashtable]$Window)
$ErrorActionPreference = 'Stop'

foreach ($scale in @(0,1.5,5)) {
    Invoke-HelperRequest readScreen ($Window + @{scale=$scale}) invalid_params
}
$screen = Invoke-HelperRequest readScreen $Window
$apply = $screen.labels | Where-Object text -eq 'Apply'
if (!$screen.snapshotId -or !$screen.frameId -or !$apply.id -or $apply.number -lt 1 -or
    $apply.role -ne 'Button' -or $apply.point.Count -ne 2 -or
    ($screen.labels | ConvertTo-Json -Depth 5) -match 'Secret editor|must-never-appear') {
    throw 'Missing numbered button or unsafe label'
}

# Zoom only the horizontal band containing the Apply button. Clicking the
# magnified image must still hit this button exactly once at client scale.
$top = [int][Math]::Floor($screen.height * 0.36)
$region = @{ x=0; y=$top; width=$screen.width; height=([int][Math]::Ceiling($screen.height * 0.22)) }
$zoom = Invoke-HelperRequest readScreen ($Window + @{region=$region; scale=2})
if ($zoom.width -ne 2*$region.width -or $zoom.height -ne 2*$region.height -or
    $zoom.labels.Count -ne 1 -or $zoom.labels[0].text -ne 'Apply' -or
    $zoom.labels[0].number -ne 1 -or $zoom.snapshotId -eq $screen.snapshotId) {
    throw 'Incorrect cropped observation'
}
$point = $zoom.labels[0].point
Invoke-HelperRequest clickElement ($Window + @{snapshotId=$screen.snapshotId; elementId=$apply.id}) stale_snapshot
Invoke-HelperRequest click ($Window + @{frameId=$zoom.frameId; x=$zoom.width; y=0}) invalid_params
Invoke-HelperRequest click ($Window + @{frameId=$zoom.frameId; x=$point[0]; y=$point[1]})
$pending = Invoke-HelperRequest getWindows @{appId=$Window.appId} | Where-Object id -eq $Window.windowId
if ($pending.title -notlike 'Applied 3 *') { throw 'Scaled click did not invoke Apply exactly once' }

# Regression for WinForms pattern failures after a coordinate hit test.
$screen = Invoke-HelperRequest readScreen $Window
$option = $screen.labels | Where-Object text -eq 'Fixture option'
$click = $Window + @{snapshotId=$screen.snapshotId; elementId=$option.id}
$receipt = Invoke-HelperRequest clickElement $click
if (!$receipt.dispatched -or $receipt.verification -ne 'changed') { throw 'Missing toggle receipt' }
Invoke-HelperRequest clickElement $click stale_snapshot
$tree = Invoke-HelperRequest tree $Window
if (($tree.elements | Where-Object name -eq 'Fixture option').toggleState -ne 'off') {
    throw 'Numbered toggle did not update the real control'
}
$secret = $tree.elements | Where-Object password
$editor = $tree.elements | Where-Object name -eq 'Public editor'
$item = $tree.elements | Where-Object name -eq 'Second item'
$binding = $Window + @{snapshotId=$tree.snapshotId}
Invoke-HelperRequest clickElement ($binding + @{elementId=$secret.id}) protected_element
Invoke-HelperRequest clickElement ($binding + @{elementId=$editor.id}) no_focus
$null = Invoke-HelperRequest clickElement ($binding + @{elementId=$item.id})
$tree = Invoke-HelperRequest tree $Window
if (!(($tree.elements | Where-Object name -eq 'Second item').selected)) { throw 'Control ID did not select list item' }
Write-Output 'PASS numbered controls, scaled crop click, ID toggle and selection, protected fields and stale IDs'
