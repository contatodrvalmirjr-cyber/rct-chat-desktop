# Pega os arquivos do Mac compilados no Mac do GitHub e anexa na release desta
# versao: o .dmg (instalar), o .zip e o latest-mac.yml (atualizar sozinho).
#
# POR QUE ISTO EXISTE SEPARADO.
# O fluxo do Mac tenta anexar sozinho no fim, e leva 403: o token automatico
# do GitHub Actions so vale DENTRO do rct-chat-desktop, e a release mora no
# rct-chat-atualizacoes. Daria para resolver criando um token de acesso
# pessoal e guardando como segredo -- mais uma credencial de vida longa para
# vazar, para expirar sem ninguem notar, e para lembrar de girar. Este script
# usa o `gh` que ja esta autenticado nesta maquina, que e a mesma credencial
# que publica o instalador do Windows.
#
# Uso, depois do publicar.ps1:
#   .\scripts\anexar-mac.ps1
$ErrorActionPreference = 'Stop'

$raiz = Split-Path $PSScriptRoot -Parent
$versao = (Get-Content (Join-Path $raiz 'package.json') -Raw | ConvertFrom-Json).version
$tag = "v$versao"
$repoCodigo = 'contatodrvalmirjr-cyber/rct-chat-desktop'
$repoInstaladores = 'contatodrvalmirjr-cyber/rct-chat-atualizacoes'

# A release tem de existir primeiro: e nela que o .dmg vai morar, e e ela que
# o programa instalado no Mac consulta para saber que ha versao nova.
gh release view $tag -R $repoInstaladores --json isDraft --jq '.isDraft' | Out-Null
if ($LASTEXITCODE -ne 0) {
  throw "A release $tag nao existe em $repoInstaladores. Rode o publicar.ps1 antes."
}

Write-Host "Procurando uma compilacao do Mac que ja tenha terminado bem..."
$execucao = gh run list -R $repoCodigo --workflow instalador-mac.yml --status success --limit 1 --json databaseId,headSha,createdAt | ConvertFrom-Json

$shaDeAgora = (git -C $raiz rev-parse HEAD).Trim()
$precisaCompilar = $true
if ($execucao -and $execucao.Count -gt 0) {
  if ($execucao[0].headSha -eq $shaDeAgora) {
    $precisaCompilar = $false
    Write-Host "Achei a compilacao $($execucao[0].databaseId), do commit de agora."
  } else {
    Write-Host "A ultima compilacao e de outro commit. Vou pedir uma nova."
  }
}

if ($precisaCompilar) {
  gh workflow run instalador-mac.yml -R $repoCodigo --ref main
  if ($LASTEXITCODE -ne 0) { throw 'Nao consegui disparar a compilacao do Mac.' }
  # O GitHub leva alguns segundos para a execucao aparecer na lista.
  Start-Sleep -Seconds 12
  $execucao = gh run list -R $repoCodigo --workflow instalador-mac.yml --limit 1 --json databaseId | ConvertFrom-Json
  $id = $execucao[0].databaseId
  Write-Host "Compilando no Mac (leva uns 8 minutos). Execucao $id."
  # O watch escreve o andamento na saida de ERRO; com Stop isso abortaria o
  # script com a compilacao indo bem. Quem decide e o codigo de saida.
  $ErrorActionPreference = 'Continue'
  gh run watch $id -R $repoCodigo --exit-status --interval 30
  $codigo = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  if ($codigo -ne 0) {
    throw "A compilacao do Mac falhou. Veja em https://github.com/$repoCodigo/actions/runs/$id"
  }
} else {
  $id = $execucao[0].databaseId
}

$pasta = Join-Path $env:TEMP "rct-dmg-$versao"
if (Test-Path $pasta) { Remove-Item $pasta -Recurse -Force }
New-Item -ItemType Directory $pasta | Out-Null

Write-Host 'Baixando os arquivos do Mac...'
gh run download $id -R $repoCodigo -n instalador-mac -D $pasta
if ($LASTEXITCODE -ne 0) { throw 'Nao consegui baixar os arquivos do Mac dos artefatos.' }

$dmg = Get-ChildItem $pasta -Filter *.dmg | Select-Object -First 1
$zip = Get-ChildItem $pasta -Filter *.zip | Select-Object -First 1
$anuncio = Get-ChildItem $pasta -Filter 'latest-mac.yml' | Select-Object -First 1
if (-not $dmg) { throw 'Nenhum .dmg veio no artefato.' }
# O .zip e o latest-mac.yml sao o que faz o Mac se atualizar sozinho. Sem eles
# o programa instalado consulta, toma 404, e fica parado para sempre na versao
# em que foi instalado -- que foi exatamente o que aconteceu ate a 1.2.3.
if (-not $zip) { throw 'Nenhum .zip veio no artefato. Sem ele o Mac nao se atualiza.' }
if (-not $anuncio) { throw 'O latest-mac.yml nao veio no artefato. Sem ele o Mac nao se atualiza.' }

# Confere que os arquivos sao MESMO desta versao: anexar os da anterior na
# release nova deixaria o Mac baixando um programa velho acreditando que
# atualizou.
foreach ($arquivo in @($dmg, $zip)) {
  if ($arquivo.Name -notlike "*$versao*") {
    throw "O artefato e '$($arquivo.Name)', que nao bate com a versao $versao. Nada foi anexado."
  }
}

# O anuncio e o arquivo que o programa instalado LE. Se a versao dentro dele
# estiver errada, ou ninguem atualiza, ou todos atualizam para o lugar errado.
$linha = Get-Content $anuncio.FullName | Where-Object { $_ -match '^version:' } | Select-Object -First 1
$versaoAnunciada = ($linha -replace '^version:\s*', '').Trim()
if ($versaoAnunciada -ne $versao) {
  throw "O latest-mac.yml anuncia '$versaoAnunciada', e esta versao e $versao. Nada foi anexado."
}
if (-not (Select-String -Path $anuncio.FullName -Pattern ([regex]::Escape($zip.Name)) -Quiet)) {
  throw "O latest-mac.yml nao aponta para $($zip.Name). Nada foi anexado."
}

Write-Host "Anexando na release ${tag}: $($dmg.Name), $($zip.Name), latest-mac.yml..."
gh release upload $tag $dmg.FullName $zip.FullName $anuncio.FullName -R $repoInstaladores --clobber
if ($LASTEXITCODE -ne 0) { throw 'O envio dos arquivos do Mac falhou.' }

Remove-Item $pasta -Recurse -Force

$anexados = gh release view $tag -R $repoInstaladores --json assets --jq '.assets[].name'
Write-Host ''
Write-Host "Release ${tag}:"
$anexados | ForEach-Object { Write-Host "  $_" }
foreach ($nome in @($dmg.Name, $zip.Name, 'latest-mac.yml')) {
  if ($anexados -notcontains $nome) {
    throw "$nome nao aparece na release. Anexe a mao em https://github.com/$repoInstaladores/releases"
  }
}
Write-Host ''
Write-Host "Mac pronto na versao ${versao}: instalador, pacote de atualizacao e anuncio."
