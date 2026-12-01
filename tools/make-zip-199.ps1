$ErrorActionPreference = 'Stop'
$src = 'release/自由发-win32-x64'
$clean = 'release/freeflow-win64'
$zip = 'release/freeflow-v1.9.9-win-x64.zip'
Remove-Item $clean -Recurse -Force -ErrorAction SilentlyContinue
Copy-Item -Recurse $src $clean
Remove-Item -Recurse -Force (Join-Path $clean 'resources/app/data') -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force (Join-Path $clean 'resources/app/_data_backup_1.9.6') -ErrorAction SilentlyContinue
$appDir = Join-Path $clean 'resources/app'
foreach ($f in 'main.js','server.js','automation.js','platforms.js','runner.js','stats.js') {
  if (-not (Test-Path (Join-Path $appDir $f))) { throw "missing $f" }
}
if (-not (Test-Path (Join-Path $appDir 'adapters/base.js'))) { throw 'missing adapters/base.js' }
Compress-Archive -Path $clean -DestinationPath $zip -CompressionLevel Optimal -Force
$info = Get-Item $zip
Write-Output ("zip ok: " + $info.FullName + " " + [math]::Round($info.Length/1MB,1) + " MB")
