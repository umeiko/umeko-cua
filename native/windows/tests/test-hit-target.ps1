# Offline checks against the built .NET Framework helper. Run with Windows PowerShell.
param([Parameter(Mandatory=$true)][string]$Helper)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$program = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes((Resolve-Path $Helper).Path)).GetType('Program')
$hit = $program.GetNestedType('HitTarget','NonPublic')
$point = $program.GetNestedType('Point','NonPublic')
$consider = $hit.GetMethod('Consider',[Reflection.BindingFlags]'NonPublic,Static')
$button = $hit.GetMethod('SafeButton',[Reflection.BindingFlags]'NonPublic,Static')
$patch = $program.GetMethod('ClickPatch',[Reflection.BindingFlags]'NonPublic,Static')
function New-TestPoint([int]$x,[int]$y) {
    $value = [Activator]::CreateInstance($point)
    $point.GetField('X','NonPublic,Instance').SetValue($value,$x)
    $point.GetField('Y','NonPublic,Instance').SetValue($value,$y)
    return $value
}
$area = [Drawing.Rectangle]::new(-100,-100,200,200)
$bounds = [Drawing.Rectangle]::new(-10,10,40,30)
function Test-Landing($x,$y,$expected,$lx=0,$ly=0,$chosen=$false,$sample=$area,$box=$bounds) {
    $values = @((New-TestPoint $x $y),$box,$sample,$chosen,$null)
    $actual = $consider.Invoke($null,$values).ToString()
    if ($actual -ne $expected) { throw "($x,$y) expected $expected, got $actual" }
    if ($actual -eq 'Snap' -and !$values[4].Equals((New-TestPoint $lx $ly))) { throw "Wrong landing ($x,$y)" }
}
Test-Landing -15 20 Snap -8 20
Test-Landing 30 21 Snap 27 21
Test-Landing 14 9 Snap 14 12
Test-Landing 11 44 Snap 11 37
Test-Landing -16 20 Ignore
Test-Landing 14 10 Reject
Test-Landing 29 39 Reject
Test-Landing 31 41 Reject
Test-Landing 31 38 Reject
Test-Landing 30 21 Reject -chosen $true
Test-Landing 30 21 Reject -sample ([Drawing.Rectangle]::new(28,0,60,60))
Test-Landing 30 21 Reject -box ([Drawing.Rectangle]::new(20,10,10,30))
foreach ($name in @('Delete','Submit','Send','Search and delete','')) {
    if ($button.Invoke($null,@($name))) { throw "Unsafe button $name" }
}
if (!$button.Invoke($null,@(' Search '))) { throw 'Safe button rejected' }
$region = $patch.Invoke($null,@((New-TestPoint -99 20),(New-TestPoint -92 20),$area))
if ($region -ne [Drawing.Rectangle]::new(-100,12,17,17)) { throw "Unexpected clipped patch $region" }
Write-Output 'PASS edge corrections, exact hits, corners, ambiguity, crop, tiny controls, button rules and stale patch'
