// Gera os ícones da época (Natal, Ano Novo, Carnaval) a partir dos desenhos
// em build/icones-da-epoca/*.svg.
//
//   npx electron scripts/gerar-icones-da-epoca.js
//
// Para cada época sai:
//   src/icones/<epoca>.ico   os atalhos (Área de Trabalho, Menu Iniciar, barra)
//   src/icones/<epoca>.png   a janela e a bandeja (256x256)
//
// Cada tamanho é desenhado do vetor NAQUELE tamanho (num <canvas>), e não
// reduzido de uma imagem grande: em 16 e 24 px o gorro e a máscara ficam
// nítidos, em vez de borrados.
//
// O ícone normal não sai daqui: é o do próprio programa (src/icone.png e o
// ícone do .exe), que continua como sempre foi.
//
// Os arquivos gerados vão para o repositório. Rode de novo só se mudar um
// desenho.
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');
const ORIGEM = path.join(RAIZ, 'build', 'icones-da-epoca');
const DESTINO = path.join(RAIZ, 'src', 'icones');
const EPOCAS = ['natal', 'novo', 'carnaval'];
const TAMANHOS = [16, 20, 24, 32, 40, 48, 64, 256];

/** Um .ico com PNG dentro de cada entrada: o Windows aceita desde o Vista. */
function montarIco(pngs) {
  const cabecalho = Buffer.alloc(6 + 16 * pngs.length);
  cabecalho.writeUInt16LE(0, 0);
  cabecalho.writeUInt16LE(1, 2);
  cabecalho.writeUInt16LE(pngs.length, 4);
  let deslocamento = cabecalho.length;
  pngs.forEach(({ tamanho, dados }, i) => {
    const base = 6 + 16 * i;
    cabecalho.writeUInt8(tamanho >= 256 ? 0 : tamanho, base);
    cabecalho.writeUInt8(tamanho >= 256 ? 0 : tamanho, base + 1);
    cabecalho.writeUInt8(0, base + 2);
    cabecalho.writeUInt8(0, base + 3);
    cabecalho.writeUInt16LE(1, base + 4);
    cabecalho.writeUInt16LE(32, base + 6);
    cabecalho.writeUInt32LE(dados.length, base + 8);
    cabecalho.writeUInt32LE(deslocamento, base + 12);
    deslocamento += dados.length;
  });
  return Buffer.concat([cabecalho, ...pngs.map((p) => p.dados)]);
}

async function desenhar(janela, svg, tamanho) {
  const url = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  const dataUrl = await janela.webContents.executeJavaScript(`
    new Promise((ok, falhou) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = ${tamanho};
        c.height = ${tamanho};
        const g = c.getContext('2d');
        g.imageSmoothingQuality = 'high';
        g.drawImage(img, 0, 0, ${tamanho}, ${tamanho});
        ok(c.toDataURL('image/png'));
      };
      img.onerror = () => falhou(new Error('svg'));
      img.src = ${JSON.stringify(url)};
    })
  `);
  return Buffer.from(dataUrl.split(',')[1], 'base64');
}

app.whenReady().then(async () => {
  const janela = new BrowserWindow({ show: false });
  await janela.loadURL('data:text/html,<!doctype html><body></body>');
  fs.mkdirSync(DESTINO, { recursive: true });
  for (const epoca of EPOCAS) {
    const svg = fs.readFileSync(path.join(ORIGEM, `${epoca}.svg`), 'utf8');
    const pngs = [];
    for (const tamanho of TAMANHOS) pngs.push({ tamanho, dados: await desenhar(janela, svg, tamanho) });
    fs.writeFileSync(path.join(DESTINO, `${epoca}.ico`), montarIco(pngs));
    fs.writeFileSync(path.join(DESTINO, `${epoca}.png`), pngs[pngs.length - 1].dados);
    console.log(`${epoca}: ${TAMANHOS.join(', ')} px`);
  }
  app.quit();
}).catch((erro) => {
  console.error(erro);
  app.exit(1);
});
