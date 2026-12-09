/*
 * Gera o latest-mac.yml: o anúncio que o RCT Chat instalado no Mac consulta
 * para saber se há versão nova.
 *
 * Por que à mão. O electron-builder só escreve esse arquivo quando ele mesmo
 * publica, e a compilação do Mac roda com `--publish never` — o token do
 * Actions não alcança o repositório de instaladores, que é outro. Então o
 * arquivo é montado aqui, no mesmo formato que o electron-builder usa, para
 * que trocar de mecanismo mais tarde não exija mudar o programa.
 *
 * O sha512 vai em BASE64, não em hexadecimal. É como o electron-builder grava,
 * e é o que o programa compara. Em hexadecimal nunca bateria, e todo download
 * seria recusado como corrompido.
 *
 * Uso: node scripts/anuncio-mac.js <arquivo.zip> <versao> [saida]
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const [zip, versao, saida = 'dist/latest-mac.yml'] = process.argv.slice(2);
if (!zip || !versao) {
  console.error('uso: node scripts/anuncio-mac.js <arquivo.zip> <versao> [saida]');
  process.exit(1);
}

const bytes = fs.readFileSync(zip);
const sha512 = crypto.createHash('sha512').update(bytes).digest('base64');
const nome = path.basename(zip);

const texto = [
  `version: ${versao}`,
  'files:',
  `  - url: ${nome}`,
  `    sha512: ${sha512}`,
  `    size: ${bytes.length}`,
  `path: ${nome}`,
  `sha512: ${sha512}`,
  `releaseDate: '${new Date().toISOString()}'`,
  '',
].join('\n');

fs.writeFileSync(saida, texto);
process.stdout.write(texto);
