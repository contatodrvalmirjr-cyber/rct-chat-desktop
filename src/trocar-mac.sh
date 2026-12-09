#!/bin/sh
# Troca a versão instalada do RCT Chat no macOS.
#
# Quem chama é o próprio programa, pouco antes de sair. Este script roda SOLTO,
# fora dele: a primeira coisa que faz é esperar o programa morrer, porque mover
# o pacote de um programa vivo o quebra pela metade.
#
# No macOS um programa é uma PASTA. Então trocar de versão é trocar a pasta de
# lugar, e não há instalador para rodar. Por isso dá para atualizar sozinho sem
# o certificado pago da Apple, que é o que o caminho normal (Squirrel.Mac)
# exigiria.
#
# Parâmetros, pelo ambiente:
#   NOVO      pacote .app já baixado e conferido
#   DESTINO   pacote .app instalado, que vai ser substituído
#   PAI       número do processo a esperar
#   REGISTRO  arquivo onde escrever o que aconteceu
#   ABRIR     "nao" para não reabrir o programa no fim (usado no teste)
set -u

: "${NOVO:?falta NOVO}"
: "${DESTINO:?falta DESTINO}"
: "${PAI:=0}"
: "${REGISTRO:=/dev/null}"
: "${ABRIR:=sim}"

exec >>"$REGISTRO" 2>&1
echo "--- troca em $(date)"
echo "instalado: $DESTINO"
echo "novo:      $NOVO"

# Dois minutos de espera. Se o programa não saiu, não troca: fica para a
# próxima. Melhor uma versão velha funcionando do que um pacote pela metade.
i=0
while kill -0 "$PAI" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -gt 120 ]; then
    echo "o programa não saiu em 2 minutos; desisto"
    exit 1
  fi
  sleep 1
done

if [ ! -d "$NOVO" ]; then
  echo "o pacote novo não está lá; nada a fazer"
  exit 1
fi

rm -rf "$DESTINO.antigo"

# Tirar o antigo do caminho antes de pôr o novo. Se isto falhar, nada foi
# tocado e o programa continua inteiro.
if ! mv "$DESTINO" "$DESTINO.antigo"; then
  echo "não consegui tirar o antigo do lugar; deixando como estava"
  [ "$ABRIR" = "sim" ] && open "$DESTINO" 2>/dev/null
  exit 1
fi

# ditto vem no macOS e preserva assinatura, links simbólicos e permissões.
# cp -R e unzip não preservam, e um pacote remontado assim não abre.
if /usr/bin/ditto "$NOVO" "$DESTINO"; then
  # O arquivo veio da internet, então carrega a marca de quarentena. Sem
  # tirá-la o macOS trata o programa como recém-baixado e barra a abertura —
  # e como a assinatura é ad-hoc, sem certificado da Apple, a mensagem não
  # oferece saída nenhuma.
  /usr/bin/xattr -dr com.apple.quarantine "$DESTINO" 2>/dev/null
  rm -rf "$DESTINO.antigo"
  echo "trocado para $(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$DESTINO/Contents/Info.plist" 2>/dev/null)"
else
  echo "a cópia falhou; devolvendo o antigo"
  rm -rf "$DESTINO"
  mv "$DESTINO.antigo" "$DESTINO"
fi

if [ "$ABRIR" = "sim" ]; then
  open "$DESTINO"
fi
rm -rf "$(dirname "$NOVO")"
