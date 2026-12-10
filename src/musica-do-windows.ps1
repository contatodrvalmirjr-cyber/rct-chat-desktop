# "Ouvindo agora": pergunta ao Windows o que o Spotify está tocando.
#
# É a mesma informação que o Windows mostra ao apertar as teclas de volume
# (a central de mídia, GlobalSystemMediaTransportControlsSessionManager).
# Sem login no Spotify, sem print de tela.
#
# Roda escondido, chamado pelo main.js, e escreve UMA linha JSON por mudança:
#   {"musica":"...","artista":"...","tocando":true,"capa":"<base64>"|null}
# ou a palavra null quando não há Spotify tocando nem pausado.
#
# Só o Spotify: o YouTube aberto no Chrome também aparece nessa central, e
# não é para ir parar no cartão de ninguém.
#
# Termina sozinho se o programa que o chamou sumir (o PID vem em $env:RCT_PAI):
# um processo órfão rodando para sempre seria pior que nenhum.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType = WindowsRuntime]

# O PowerShell 5 não sabe esperar operação do WinRT: vira Task e espera.
$comoTarefa = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
function Esperar($operacao, [Type]$tipo) {
  $tarefa = $comoTarefa.MakeGenericMethod($tipo).Invoke($null, @($operacao))
  if (-not $tarefa.Wait(5000)) { throw 'demorou' }
  $tarefa.Result
}

$tipoGerente = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]
$tipoPropriedades = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties]
$tipoFluxo = [Windows.Storage.Streams.IRandomAccessStreamWithContentType]
# Chamado por reflexão, e não direto: o PowerShell 5 não converte o fluxo do
# WinRT para o tipo que este método pede, e a chamada direta falha calada.
$paraLeitura = [System.IO.WindowsRuntimeStreamExtensions].GetMethod('AsStreamForRead', [Type[]]@([Windows.Storage.Streams.IInputStream]))
$gerente = Esperar ($tipoGerente::RequestAsync()) $tipoGerente

$pai = [int]$env:RCT_PAI
$ultima = $null
$capaDaUltima = $null
$chaveDaUltimaCapa = $null

function LerCapa($propriedades) {
  if ($null -eq $propriedades.Thumbnail) { return $null }
  try {
    $fluxo = Esperar ($propriedades.Thumbnail.OpenReadAsync()) $tipoFluxo
    $leitura = $paraLeitura.Invoke($null, [object[]]@($fluxo.psobject.BaseObject))
    $memoria = New-Object System.IO.MemoryStream
    $leitura.CopyTo($memoria)
    $leitura.Dispose()
    # Capa grande demais não vale: o main.js reduz para 128x128 de todo jeito.
    if ($memoria.Length -gt 2MB) { return $null }
    return [Convert]::ToBase64String($memoria.ToArray())
  } catch {
    return $null
  }
}

while ($true) {
  if ($pai -and -not (Get-Process -Id $pai -ErrorAction SilentlyContinue)) { exit 0 }

  $linha = 'null'
  try {
    $spotify = $gerente.GetSessions() | Where-Object { $_.SourceAppUserModelId -match 'spotify' } | Select-Object -First 1
    if ($spotify) {
      $propriedades = Esperar ($spotify.TryGetMediaPropertiesAsync()) $tipoPropriedades
      $situacao = $spotify.GetPlaybackInfo().PlaybackStatus.ToString()
      if ($propriedades.Title -and $propriedades.Artist) {
        # A capa só é lida quando a música muda: é a parte cara.
        $chave = "$($propriedades.Title)`n$($propriedades.Artist)"
        if ($chave -ne $chaveDaUltimaCapa) {
          $capaDaUltima = LerCapa $propriedades
          $chaveDaUltimaCapa = $chave
        }
        $linha = [pscustomobject]@{
          musica  = [string]$propriedades.Title
          artista = [string]$propriedades.Artist
          tocando = ($situacao -eq 'Playing')
          capa    = $capaDaUltima
        } | ConvertTo-Json -Compress
      }
    }
  } catch {
    # Sessão que sumiu no meio da pergunta: na próxima volta se acerta.
    $linha = $ultima
  }

  if ($linha -ne $ultima) {
    [Console]::Out.WriteLine($linha)
    [Console]::Out.Flush()
    $ultima = $linha
  }
  Start-Sleep -Seconds 2
}
