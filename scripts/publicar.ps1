# Publica a versão do package.json no repositório público de instaladores.
# Os computadores com o RCT Chat instalado recebem essa versão sozinhos.
#
# Cria a release ANTES do electron-builder: sem isso ele cria duas releases
# com a mesma versão, e uma fica só com o .blockmap.
#
# Publica o Windows e, no fim, o Mac (anexar-mac.ps1): espera o Mac do GitHub
# compilar e anexa na mesma release. Antes isso era um segundo comando que
# alguém tinha de lembrar de rodar, e sem ele os Macs ficavam na versão velha.
# Deixe o computador ligado até aparecer "Mac pronto" (de 8 a 25 minutos).
#   -SemMac   publica só o Windows; o Mac fica para o anexar-mac.ps1 depois.
param([switch]$SemMac)
$ErrorActionPreference = 'Stop'
$repo = 'contatodrvalmirjr-cyber/rct-chat-atualizacoes'
$versao = (Get-Content (Join-Path $PSScriptRoot '..\package.json') -Raw | ConvertFrom-Json).version
$tag = "v$versao"

$rascunhos = gh release list -R $repo --json tagName,isDraft --jq '.[] | select(.isDraft) | .tagName'
$publicadas = gh release list -R $repo --json tagName,isDraft --jq '.[] | select(.isDraft | not) | .tagName'
if ($publicadas -contains $tag) {
  throw "A versao $versao ja foi publicada. Aumente 'version' no package.json antes de publicar."
}
if ($rascunhos -contains $tag) {
  Write-Host "Reaproveitando o rascunho $tag de uma tentativa anterior."
} else {
  gh release create $tag -R $repo --title $versao --notes "RCT Chat $versao" --draft
}

# Instala exatamente o que esta no package-lock, como o fluxo do Mac ja fazia.
# Sem isto, o instalador do Windows e o do Mac podiam sair de versoes
# diferentes do Electron sem ninguem perceber.
# O npm escreve os avisos de pacote obsoleto na saida de ERRO, e com
# ErrorActionPreference = Stop o PowerShell trata isso como falha e aborta o
# script com o npm tendo funcionado. Quem decide se deu certo e o codigo de
# saida, conferido logo abaixo.
$ErrorActionPreference = 'Continue'
npm ci --no-audit --no-fund --loglevel=error
$codigoDoNpm = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($codigoDoNpm -ne 0) { throw "npm ci falhou (codigo $codigoDoNpm). Nada foi compilado." }

$env:GH_TOKEN = (gh auth token)
try {
  # Pasta propria por versao: o electron-builder nao precisa apagar a anterior,
  # que pode estar presa por outro programa (antivirus, o proprio RCT Chat).
  npx electron-builder --win --publish always "-c.directories.output=dist/$versao"
  if ($LASTEXITCODE -ne 0) { throw 'O electron-builder falhou. A release ficou como rascunho no GitHub.' }
} finally {
  Remove-Item Env:GH_TOKEN -ErrorAction SilentlyContinue
}

gh release edit $tag -R $repo --draft=false --latest

# Confere que a release saiu MESMO do rascunho. Ja aconteceu de o GitHub
# recusar ("Repository is empty") e o script seguir dizendo que publicou --
# com a release em rascunho, que o programa instalado nao enxerga.
$aindaRascunho = gh release view $tag -R $repo --json isDraft --jq '.isDraft'
if ($aindaRascunho -eq 'true') {
  throw "A release $tag continuou como RASCUNHO. Ninguem recebe esta versao. Publique a mao em: https://github.com/$repo/releases"
}

gh release view $tag -R $repo --json assets --jq '.assets[].name'
Write-Host "Versao $versao publicada no Windows."

if ($SemMac) {
  Write-Host 'Mac pulado (-SemMac). Quando quiser: .\scripts\anexar-mac.ps1'
  return
}

# O Windows já está no ar aqui. Uma falha do Mac não desfaz isso: só avisa
# como terminar depois, em vez de deixar parecer que nada foi publicado.
Write-Host ''
Write-Host 'Agora o Mac...'
try {
  & (Join-Path $PSScriptRoot 'anexar-mac.ps1')
} catch {
  Write-Host ''
  Write-Host "O WINDOWS FOI PUBLICADO, mas o Mac nao terminou: $($_.Exception.Message)"
  Write-Host 'Para terminar o Mac depois: .\scripts\anexar-mac.ps1'
  exit 1
}
