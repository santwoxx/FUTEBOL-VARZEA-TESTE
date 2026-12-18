# Baixa os assets CC0 de terceiros usados pelo visual novo.
# Todos do Poly Haven (https://polyhaven.com) — licença CC0, uso comercial livre,
# sem atribuição obrigatória (mas creditamos no art/README.md mesmo assim).
#
# uso:  powershell -ExecutionPolicy Bypass -File art/fetch_assets.ps1
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$dest = Join-Path $PSScriptRoot "vendor\polyhaven"
New-Item -ItemType Directory -Force $dest | Out-Null

# textura -> mapas (1k basta: são repetidos em mosaico e o detalhe fino vem do shader)
$texturas = @{
  "hexagonal_concrete_paving" = @("Diffuse", "nor_gl", "arm")
  "metal_plate_02"            = @("Diffuse", "nor_gl", "arm")
  "concrete_panels"           = @("Diffuse", "nor_gl", "arm")
  "rubberized_track"          = @("Diffuse", "nor_gl", "arm")
}
foreach ($id in $texturas.Keys) {
  $files = Invoke-RestMethod "https://api.polyhaven.com/files/$id"
  foreach ($mapa in $texturas[$id]) {
    $url = $files.$mapa.'1k'.jpg.url
    $out = Join-Path $dest ([IO.Path]::GetFileName($url))
    if (-not (Test-Path $out)) { Invoke-WebRequest -UseBasicParsing $url -OutFile $out }
    "ok  $([IO.Path]::GetFileName($url))"
  }
}

# HDRI noturno de cidade: só para reflexo/iluminação ambiente (não aparece no céu)
$h = Invoke-RestMethod "https://api.polyhaven.com/files/shanghai_bund"
$url = $h.hdri.'1k'.hdr.url
$out = Join-Path $dest ([IO.Path]::GetFileName($url))
if (-not (Test-Path $out)) { Invoke-WebRequest -UseBasicParsing $url -OutFile $out }
"ok  $([IO.Path]::GetFileName($url))"
