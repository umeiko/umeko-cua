# Exercises a real cross-process child HWND without touching the physical cursor.
param([Parameter(Mandatory=$true)][string]$Helper)
$ErrorActionPreference = 'Stop'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$fixture = Join-Path (Split-Path -Parent $Helper) ('Coordinates-' + [guid]::NewGuid().ToString('N') + '.exe')
try {
    & $compiler /nologo /target:exe /platform:x64 /reference:System.Windows.Forms.dll /reference:System.Drawing.dll "/out:$fixture" (Join-Path $PSScriptRoot 'Coordinates.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Failed to build coordinate fixture' }
    & $fixture $Helper
    if ($LASTEXITCODE -ne 0) { throw 'Coordinate test failed' }
} finally {
    if (Test-Path -LiteralPath $fixture) { Remove-Item -LiteralPath $fixture }
}
