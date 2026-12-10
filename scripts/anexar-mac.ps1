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
# O publicar.ps1 ja chama este script no fim: publicar o Windows e o Mac e um
# comando so. Sozinho, serve para quando o Mac falhou naquela hora:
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

# O git da linha de comando, ou o que vem com o GitHub Desktop: nesta maquina
# so existe o segundo, e sem ele o script morria aqui.
$git = (Get-Command git -ErrorAction SilentlyContinue).Source
if (-not $git) {
  $git = Get-ChildItem "$env:LOCALAPPDATA\GitHubDesktop\app-*\resources\app\git\cmd\git.exe" -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (-not $git) { throw 'Nao achei o git (nem o do GitHub Desktop).' }
$shaDeAgora = (& $git -C $raiz rev-parse HEAD).Trim()

# O Mac compila o que esta no GitHub, nao o que esta nesta pasta. Commit que
# nao subiu daria um Mac de outra versao -- a conferencia la embaixo pegaria,
# mas so depois de 10 minutos de espera.
$shaNoGitHub = (gh api "repos/$repoCodigo/commits/main" --jq '.sha').Trim()
if ($shaNoGitHub -ne $shaDeAgora) {
  throw "Esta pasta esta em $($shaDeAgora.Substring(0,7)) e o main do GitHub em $($shaNoGitHub.Substring(0,7)). Faca o push antes."
}

# A COMPILACAO DESTE COMMIT, SEJA QUAL FOR O ESTADO DELA.
#
# Subir a versao no package.json ja dispara o fluxo do Mac sozinho. Antes,
# este script so olhava compilacoes que tinham dado certo e, nao achando,
# pedia OUTRA -- duas compilacoes iguais disputando o mesmo Mac do GitHub.
# Agora: terminou bem, usa; esta rodando, espera; falhou, pede de novo;
# nao existe, pede uma.
#
# "Falhou" inclui o GitHub sem Mac livre: em 10/12/2026 a execucao ficou 15
# minutos na fila e foi cancelada sem compilar nada ("not acquired by
# Runner"). Pedir de novo resolveu. Ate tres tentativas, e entao desiste com
# o endereco para olhar.
$tentativas = 0
$MAXIMO_DE_TENTATIVAS = 3
$id = $null
while (-not $id) {
  # Em duas linhas de proposito: no PowerShell 5 o ConvertFrom-Json entrega a
  # lista inteira como UM item, e @(...) em volta faria uma lista de uma lista.
  $lidas = gh run list -R $repoCodigo --workflow instalador-mac.yml --commit $shaDeAgora --limit 10 --json databaseId,status,conclusion | ConvertFrom-Json
  $execucoes = @($lidas | ForEach-Object { $_ })
  $boa = $execucoes | Where-Object { $_.conclusion -eq 'success' } | Select-Object -First 1
  $andando = $execucoes | Where-Object { $_.status -ne 'completed' } | Select-Object -First 1
  $ruim = $execucoes | Where-Object { $_.status -eq 'completed' -and $_.conclusion -ne 'success' } | Select-Object -First 1

  if ($boa) {
    $id = $boa.databaseId
    Write-Host "Compilacao do Mac pronta: execucao $id."
    break
  }

  if ($andando) {
    Write-Host "Esperando o Mac do GitHub compilar (de 8 a 25 minutos). Execucao $($andando.databaseId)."
    # O watch escreve o andamento na saida de ERRO; com Stop isso abortaria o
    # script com a compilacao indo bem. O resultado e relido na proxima volta.
    $ErrorActionPreference = 'Continue'
    gh run watch $andando.databaseId -R $repoCodigo --interval 30 | Out-Null
    $ErrorActionPreference = 'Stop'
    continue
  }

  if ($tentativas -ge $MAXIMO_DE_TENTATIVAS) {
    $onde = if ($ruim) { "https://github.com/$repoCodigo/actions/runs/$($ruim.databaseId)" } else { "https://github.com/$repoCodigo/actions" }
    throw "A compilacao do Mac nao deu certo em $MAXIMO_DE_TENTATIVAS tentativas. Veja em $onde"
  }
  $tentativas += 1

  if ($ruim) {
    Write-Host "A compilacao $($ruim.databaseId) terminou como '$($ruim.conclusion)'. Pedindo de novo ($tentativas de $MAXIMO_DE_TENTATIVAS)..."
    gh run rerun $ruim.databaseId -R $repoCodigo
    if ($LASTEXITCODE -ne 0) { throw 'Nao consegui pedir a compilacao do Mac de novo.' }
  } else {
    Write-Host "Nenhuma compilacao do Mac para este commit. Pedindo uma ($tentativas de $MAXIMO_DE_TENTATIVAS)..."
    gh workflow run instalador-mac.yml -R $repoCodigo --ref main
    if ($LASTEXITCODE -ne 0) { throw 'Nao consegui disparar a compilacao do Mac.' }
  }
  # O GitHub leva alguns segundos para a execucao aparecer como andando.
  Start-Sleep -Seconds 15
}

# Pelo caminho LONGO da pasta temporaria. O TEMP desta maquina e o curto
# (C:\Users\USER2~1\...), e o Remove-Item do PowerShell 5 nao consegue apagar
# por ele: "Nao existe um objeto no caminho especificado". O envio ja tinha
# dado certo, mas o script terminava com erro.
$temporaria = (Get-Item -LiteralPath $env:TEMP).FullName
$pasta = Join-Path $temporaria "rct-dmg-$versao"
if (Test-Path -LiteralPath $pasta) { Remove-Item -LiteralPath $pasta -Recurse -Force }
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

Remove-Item -LiteralPath $pasta -Recurse -Force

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
