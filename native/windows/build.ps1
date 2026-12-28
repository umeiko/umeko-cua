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
$references = @('System.Web.Extensions.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll',
    'WPF\WindowsBase.dll', 'WPF\UIAutomationClient.dll', 'WPF\UIAutomationTypes.dll') |
    ForEach-Object { '/reference:' + (Join-Path $framework $_) }
# Import the installed Windows UIA type library. /link embeds just the
# interfaces used by the helper, so the package needs no interop DLL.
$importer = Join-Path ${env:ProgramFiles(x86)} 'Microsoft SDKs\Windows\v10.0A\bin\NETFX 4.8 Tools\x64\TlbImp.exe'
if (!(Test-Path -LiteralPath $importer)) { throw 'Install the .NET Framework 4.8 SDK (x64 TlbImp).' }
$interop = Join-Path $destination.FullName ('UIA-' + [guid]::NewGuid().ToString('N') + '.dll')
$sources = @('Program.cs', 'Windows.cs', 'Accessibility.cs', 'Input.cs', 'HitTarget.cs', 'Indicator.cs', 'ScreenControl.cs', 'AppLauncher.cs', 'Modal.cs', 'ReadScreen.cs') |
    ForEach-Object { Join-Path $PSScriptRoot $_ }
try {
    & $importer (Join-Path $env:WINDIR 'System32\UIAutomationCore.dll') /namespace:Interop "/out:$interop" /silent | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'UI Automation type import failed.' }
    $art = Join-Path $PSScriptRoot '..\macos\YanamiPortrait.png'
    & $compiler /nologo /codepage:65001 "/resource:$art,Yanami.png" /target:exe /platform:x64 /optimize+ /warnaserror+ "/out:$exe" "/link:$interop" @references @sources | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Windows helper compilation failed ($LASTEXITCODE)." }
} finally {
    if (Test-Path -LiteralPath $interop) { Remove-Item -LiteralPath $interop }
}
Write-Output $exe
