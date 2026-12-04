# Silent install -> packaged smoke -> silent uninstall for the NSIS artifact.
# The install directory is isolated under dist so this never touches an existing
# CalicoPet installation. Run this on a disposable Windows runner or VM because
# the installer may create per-user shortcuts.
param(
  [string]$Installer = '',
  [string]$LogDir = 'dist\installer-smoke'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not $Installer) {
  $Installer = Get-ChildItem dist\installer -File -Filter 'CalicoPet-setup-*.exe' |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (-not $Installer -or -not (Test-Path -LiteralPath $Installer)) { throw 'installer not found' }
$installer = (Resolve-Path -LiteralPath $Installer).Path

$logDirFull = Join-Path $root $LogDir
$installDir = Join-Path $logDirFull 'install'
Remove-Item $installDir -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $installDir | Out-Null

Write-Host "installing $installer"
$install = Start-Process -FilePath $installer -ArgumentList @('/S', "/D=$installDir") -PassThru -Wait
if ($install.ExitCode -ne 0) { throw "installer failed: $($install.ExitCode)" }

$exe = Join-Path $installDir 'CalicoPet.exe'
if (-not (Test-Path -LiteralPath $exe)) {
  $exe = Get-ChildItem $installDir -File -Filter '*.exe' |
    Where-Object { $_.Name -notlike 'Uninstall*' } |
    Select-Object -First 1 -ExpandProperty FullName
}
if (-not $exe) { throw 'installed application executable not found' }

$smokeLogDir = Join-Path $LogDir 'app'
& (Join-Path $PSScriptRoot 'smoke.ps1') -Exe $exe -Seconds 6 -LogDir $smokeLogDir
if ($LASTEXITCODE -ne 0) { throw 'installed application smoke test failed' }

$uninstall = Get-ChildItem $installDir -File -Filter 'Uninstall*.exe' | Select-Object -First 1
if (-not $uninstall) { throw 'uninstaller not found' }
Write-Host "uninstalling $($uninstall.FullName)"
$remove = Start-Process -FilePath $uninstall.FullName -ArgumentList '/S' -PassThru -Wait
if ($remove.ExitCode -ne 0) { throw "uninstaller failed: $($remove.ExitCode)" }
if (Test-Path -LiteralPath $installDir) { throw 'install directory still exists after uninstall' }

Write-Host 'PASS  installer-smoke  install / boot / uninstall completed'
