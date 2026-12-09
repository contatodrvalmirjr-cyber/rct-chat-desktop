# Pega o .dmg compilado no Mac do GitHub e anexa na release desta versao.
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

Write-Host 'Baixando o .dmg...'
gh run download $id -R $repoCodigo -n instalador-mac -D $pasta
if ($LASTEXITCODE -ne 0) { throw 'Nao consegui baixar o .dmg dos artefatos.' }

$dmg = Get-ChildItem $pasta -Filter *.dmg | Select-Object -First 1
if (-not $dmg) { throw "Nenhum .dmg veio no artefato." }
# Confere que o arquivo e MESMO desta versao: anexar o .dmg da versao
# anterior na release nova deixaria o Mac baixando um programa velho
# acreditando que atualizou.
if ($dmg.Name -notlike "*$versao*") {
  throw "O artefato e '$($dmg.Name)', que nao bate com a versao $versao. Nada foi anexado."
}

Write-Host "Anexando $($dmg.Name) na release $tag..."
gh release upload $tag $dmg.FullName -R $repoInstaladores --clobber
if ($LASTEXITCODE -ne 0) { throw 'O envio do .dmg falhou.' }

Remove-Item $pasta -Recurse -Force

$anexados = gh release view $tag -R $repoInstaladores --json assets --jq '.assets[].name'
Write-Host ''
Write-Host "Release ${tag}:"
$anexados | ForEach-Object { Write-Host "  $_" }
if ($anexados -notcontains $dmg.Name) {
  throw "O .dmg nao aparece na release. Anexe a mao em https://github.com/$repoInstaladores/releases"
}
Write-Host ''
Write-Host "Mac pronto na versao $versao."
