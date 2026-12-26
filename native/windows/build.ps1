[CmdletBinding()]
param (
    [Parameter(Mandatory = $true)]
    [string] $OutputDirectory
)
$ErrorActionPreference = 'Stop'
$framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$compiler = Join-Path $framework 'csc.exe'
$destination = New-Item -ItemType Directory -Path $OutputDirectory -Force
$exe = Join-Path $destination.FullName 'umeko-cua-windows.exe'
$references = @('System.Web.Extensions.dll', 'System.Drawing.dll',
    'WPF\WindowsBase.dll', 'WPF\UIAutomationClient.dll', 'WPF\UIAutomationTypes.dll') |
    ForEach-Object { '/reference:' + (Join-Path $framework $_) }
$sources = @('Program.cs', 'Windows.cs', 'Accessibility.cs', 'Input.cs') |
    ForEach-Object { Join-Path $PSScriptRoot $_ }
& $compiler /nologo /target:exe /platform:x64 /optimize+ /warnaserror+ "/out:$exe" @references @sources
if ($LASTEXITCODE -ne 0) { throw "Windows helper compilation failed ($LASTEXITCODE)." }
Write-Output $exe
