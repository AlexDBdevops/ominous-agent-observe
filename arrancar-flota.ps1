# Arranca Ominous Agent Observer con el panel de flota (portátil + Inferno por SSH).
# Solo escucha en 127.0.0.1: no abre puertos a la red ni a internet.
$env:OBSERVE_FLOTA_SSH = 'inferno'
$env:OBSERVE_DATA_DIR  = Join-Path $env:LOCALAPPDATA 'ominous-observe'
New-Item -ItemType Directory -Force -Path $env:OBSERVE_DATA_DIR | Out-Null
Set-Location $PSScriptRoot
node server/index.js
