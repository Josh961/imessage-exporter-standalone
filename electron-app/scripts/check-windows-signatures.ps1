# Fails unless every executable we ship is signed and timestamped. Artifact
# Signing certificates last only days, so without a timestamp the signature
# would stop being valid shortly after the release.
param(
  [string]$Publisher = "My Forever Books LLC",
  [string]$BuildDir = (Join-Path $PSScriptRoot "../dist-build")
)

$ErrorActionPreference = "Stop"

$unpacked = Join-Path $BuildDir "win-unpacked"
$expected = [ordered]@{
  (Join-Path $BuildDir "imessage-exporter.exe")                     = $Publisher
  (Join-Path $unpacked "iMessage Exporter.exe")                     = $Publisher
  (Join-Path $unpacked "resources/imessage-exporter-win.exe")       = $Publisher
  (Join-Path $unpacked "resources/elevate.exe")                     = $Publisher
  (Join-Path $unpacked "ImageMagick-installer.exe")                 = "ImageMagick Studio LLC"
}

$failed = $false
foreach ($file in $expected.Keys) {
  $name = Split-Path $file -Leaf
  if (-not (Test-Path -LiteralPath $file)) {
    Write-Host "FAIL ${name}: file not found"
    $failed = $true
    continue
  }

  $signature = Get-AuthenticodeSignature -LiteralPath $file
  $signer = if ($signature.SignerCertificate) {
    $signature.SignerCertificate.GetNameInfo("SimpleName", $false)
  } else {
    "nobody"
  }

  if ($signature.Status -ne "Valid") {
    Write-Host "FAIL ${name}: signature status is $($signature.Status)"
    $failed = $true
  } elseif ($signer -ne $expected[$file]) {
    Write-Host "FAIL ${name}: signed by $signer, expected $($expected[$file])"
    $failed = $true
  } elseif (-not $signature.TimeStamperCertificate) {
    Write-Host "FAIL ${name}: signature has no timestamp"
    $failed = $true
  } else {
    Write-Host "OK   ${name}: signed by $signer"
  }
}

if ($failed) { exit 1 }
