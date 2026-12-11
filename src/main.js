const {
  app, BrowserWindow, WebContentsView, ipcMain, shell, Menu, Tray,
  nativeImage, session, dialog, net, Notification, screen, powerMonitor,
  desktopCapturer, clipboard,
} = require('electron');
const path = require('path');
const fs = require('fs');
const { autoUpdater } = require('electron-updater');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
// Vem com o electron-updater. Lê o latest-mac.yml, que é o anúncio da
// versão publicada para o Mac.
const yaml = require('js-yaml');

// O de teste (`npm start`) pode apontar para um chat rodando no próprio
// computador, com RCT_ENDERECO. O programa instalado ignora a variável.
const ENDERECO = (!app.isPackaged && process.env.RCT_ENDERECO) || 'https://rct-chat.lovable.app/app';
const ORIGEM = new URL(ENDERECO).origin;

const ESPERA_NOVA_TENTATIVA_MS = 15_000;
const INTERVALO_ATUALIZACAO_MS = 4 * 60 * 60 * 1000;
const FUNDO = '#0a0f1d';

// Só o que o chat realmente usa. Chamada de voz e vídeo, recado gravado,
// copiar e colar, tela cheia e compartilhamento de tela.
const PERMISSOES_LIBERADAS = new Set([
  'notifications', 'media', 'display-capture',
  'clipboard-read', 'clipboard-sanitized-write',
  'fullscreen', 'pointerLock', 'openExternal',
]);

const EH_MAC = process.platform === 'darwin';
const EH_WINDOWS = process.platform === 'win32';
const REPO_INSTALADORES = 'contatodrvalmirjr-cyber/rct-chat-atualizacoes';

/**
 * Começar escondido é decidido UMA vez, aqui.
 *
 * Antes isto era um `esconder()` no fim do `whenReady`, e não funcionava: o
 * `ready-to-show` dispara DEPOIS daquele trecho e chama `janela.show()`. A
 * ordem real era esconder e logo em seguida mostrar — então quem ligava
 * "abrir junto com o computador" via a janela pular na tela a cada boot, que
 * é exatamente o que a opção existe para evitar.
 *
 * Agora quem decide é o próprio `ready-to-show`: se é para começar escondido,
 * a janela simplesmente nunca é mostrada.
 */
const COMECAR_ESCONDIDO = process.argv.includes('--escondido');

app.setName('RCT Chat');
// O de teste usa outro id, para não se misturar na barra de tarefas com o
// programa instalado.
if (EH_WINDOWS) app.setAppUserModelId(app.isPackaged ? 'br.com.rct.chat' : 'br.com.rct.chat.teste');
// E outra pasta de dados: sem isto, o de teste dividia login e trava de
// "um só aberto" com o instalado, e nem abria com ele rodando.
if (!app.isPackaged) app.setPath('userData', path.join(app.getPath('appData'), 'RCT Chat (teste)'));

if (!app.requestSingleInstanceLock()) app.quit();

let janela = null;
let vista = null;
let bandeja = null;
let saindo = false;
let tentandoDeNovo = null;
let telaAtual = null;

/* -------------------------------------------------------------------------- */
/*  Registro em arquivo                                                        */
/* -------------------------------------------------------------------------- */

/*
 * UM ARQUIVO DE LOG, E ELE SE PAGOU NO PRIMEIRO DIA.
 *
 * Isto só imprimia no console quando `RCT_DEBUG` estava ligado — ou seja,
 * nunca, no computador de quem usa. Quando o login parou de ficar salvo, a
 * única saída foi ler o banco interno do Chromium byte a byte para descobrir
 * o que tinha acontecido. Com este arquivo, a mesma pergunta se responde
 * abrindo-o.
 *
 * O que entra aqui é só o que a CASCA faz: carregou, falhou, acordou,
 * atualizou. Nada do conteúdo do chat, nenhum endereço de pessoa, nenhuma
 * senha — o programa não vê nada disso, e o arquivo não é lugar para isso.
 */
const LIMITE_DO_LOG = 512 * 1024;
let caminhoDoLog = null;

function arquivoDoLog() {
  if (caminhoDoLog) return caminhoDoLog;
  try {
    caminhoDoLog = path.join(app.getPath('userData'), 'registro.log');
  } catch {
    caminhoDoLog = null;
  }
  return caminhoDoLog;
}

function registrar(...partes) {
  const linha = `${new Date().toISOString()} ${partes
    .map((parte) => (typeof parte === 'string' ? parte : JSON.stringify(parte)))
    .join(' ')}\n`;
  if (process.env.RCT_DEBUG) console.log(linha.trimEnd());
  const arquivo = arquivoDoLog();
  if (!arquivo) return;
  try {
    // Passou de meio mega: o atual vira ".antigo" e começa um novo. Dois
    // arquivos no máximo, para o registro nunca crescer sem fim na máquina
    // de ninguém.
    if (fs.statSync(arquivo).size > LIMITE_DO_LOG) {
      fs.renameSync(arquivo, `${arquivo}.antigo`);
    }
  } catch {
    // não existe ainda, ou está preso: o append abaixo resolve ou desiste
  }
  try {
    fs.appendFileSync(arquivo, linha);
  } catch {
    // disco cheio ou sem permissão: registrar não pode derrubar o programa
  }
}

process.on('uncaughtException', (erro) => {
  registrar('ERRO não tratado:', (erro && erro.stack) || String(erro));
});
process.on('unhandledRejection', (motivo) => {
  registrar('PROMESSA recusada:', (motivo && motivo.stack) || String(motivo));
});

const icone = () => nativeImage.createFromPath(path.join(__dirname, 'icone.png'));

/* -------------------------------------------------------------------------- */
/*  O ícone da época                                                           */
/* -------------------------------------------------------------------------- */

/*
 * Natal, Ano Novo e Carnaval: o ícone troca junto com o tema do chat. Quem
 * decide a época é o CHAT (`chat:epoca`), que já sabe as datas, o fuso de
 * Brasília e se a pessoa desligou "Temas da época". O programa só obedece.
 *
 * Troca em três lugares, só no Windows:
 *   · a janela (e com ela o botão da barra de tarefas);
 *   · a bandeja, perto do relógio;
 *   · os atalhos — Área de Trabalho, Menu Iniciar e o fixado na barra.
 *
 * Os atalhos são o ponto delicado:
 *   · O Windows não lê ícone de dentro do .asar, então o .ico é copiado para
 *     a pasta de dados. O nome leva a versão: o Windows guarda ícones em
 *     memória pelo caminho, e um caminho novo nunca mostra o desenho velho.
 *   · Só se mexe em atalho que aponta para ESTE programa. Um "RCT Chat.lnk"
 *     que a pessoa tenha feito para outra coisa fica como está.
 *   · Toda atualização do programa recria os atalhos com o ícone padrão. Por
 *     isso a época é reaplicada a cada abertura (só grava se estiver diferente).
 *
 * Os desenhos e o gerador: build/icones-da-epoca/ e
 * scripts/gerar-icones-da-epoca.js. O "normal" é o ícone de sempre.
 */
const EPOCAS = new Set(['normal', 'natal', 'novo', 'carnaval']);

function caminhoDaEpoca() {
  return path.join(app.getPath('userData'), 'epoca.json');
}

function lerEpocaGuardada() {
  try {
    const { epoca } = JSON.parse(fs.readFileSync(caminhoDaEpoca(), 'utf8'));
    return EPOCAS.has(epoca) ? epoca : 'normal';
  } catch {
    return 'normal';
  }
}

let epocaAtual = 'normal';

function iconeDaEpoca(epoca) {
  if (!EH_WINDOWS || epoca === 'normal') return icone();
  const imagem = nativeImage.createFromPath(path.join(__dirname, 'icones', `${epoca}.png`));
  return imagem.isEmpty() ? icone() : imagem;
}

/** O .ico da época fora do pacote, onde o Windows consegue ler. */
function icoForaDoPacote(epoca) {
  const pasta = path.join(app.getPath('userData'), 'icones');
  const destino = path.join(pasta, `${epoca}-${app.getVersion()}.ico`);
  if (!fs.existsSync(destino)) {
    fs.mkdirSync(pasta, { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'icones', `${epoca}.ico`), destino);
  }
  return destino;
}

/** Apaga os .ico de versões e épocas que nenhum atalho usa mais. */
function limparIcosVelhos(manter) {
  const pasta = path.join(app.getPath('userData'), 'icones');
  try {
    for (const nome of fs.readdirSync(pasta)) {
      const arquivo = path.join(pasta, nome);
      if (arquivo !== manter && nome.endsWith('.ico')) fs.rmSync(arquivo, { force: true });
    }
  } catch {
    // pasta ainda não existe: nada a limpar
  }
}

const mesmoCaminho = (a, b) => Boolean(a && b) && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** Os atalhos que podem ser deste programa, em todo lugar onde o Windows os põe. */
function atalhosCandidatos() {
  if (!EH_WINDOWS) return [];
  // O de teste nunca mexe nos atalhos de verdade: só nos de uma pasta de
  // teste, se ela for indicada.
  const pastas = app.isPackaged
    ? [
      app.getPath('desktop'),
      path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
      path.join(app.getPath('appData'), 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar'),
    ]
    : [process.env.RCT_ATALHOS_TESTE].filter(Boolean);
  const atalhos = [];
  for (const pasta of pastas) {
    try {
      for (const nome of fs.readdirSync(pasta)) {
        if (nome.toLowerCase().endsWith('.lnk')) atalhos.push(path.join(pasta, nome));
      }
    } catch {
      // pasta que não existe neste computador
    }
  }
  return atalhos;
}

function trocarIconeDosAtalhos(epoca) {
  if (!EH_WINDOWS) return;
  let desejado;
  try {
    desejado = epoca === 'normal' ? process.execPath : icoForaDoPacote(epoca);
  } catch (erro) {
    registrar('ícone: não copiei o .ico', String(erro));
    return;
  }
  let trocados = 0;
  for (const atalho of atalhosCandidatos()) {
    let dados;
    try {
      dados = shell.readShortcutLink(atalho);
    } catch {
      continue;
    }
    if (!mesmoCaminho(dados.target, process.execPath)) continue;
    // Já está certo. No normal, atalho sem ícone próprio também é o de sempre.
    if (mesmoCaminho(dados.icon, desejado) || (epoca === 'normal' && !dados.icon)) continue;
    try {
      if (shell.writeShortcutLink(atalho, 'update', { icon: desejado, iconIndex: 0 })) trocados += 1;
    } catch (erro) {
      registrar('ícone: não troquei um atalho', String(erro));
    }
  }
  limparIcosVelhos(epoca === 'normal' ? null : desejado);
  if (!trocados) return;
  registrar('ícone: atalhos trocados', epoca, `(${trocados})`);
  // Pede ao Windows para redesenhar os ícones agora, e não no próximo login.
  execFile('ie4uinit.exe', ['-show'], { windowsHide: true }, () => undefined);
}

function aplicarEpoca(epoca, deOnde) {
  if (!EPOCAS.has(epoca)) return;
  if (epoca !== epocaAtual) {
    epocaAtual = epoca;
    registrar('ícone: época', epoca, deOnde);
    try {
      fs.writeFileSync(caminhoDaEpoca(), JSON.stringify({ epoca }));
    } catch {
      // perde só a lembrança: na próxima abertura o chat avisa de novo
    }
  }
  if (!EH_WINDOWS) return;
  const imagem = iconeDaEpoca(epoca);
  if (janela && !janela.isDestroyed()) janela.setIcon(imagem);
  if (bandeja) bandeja.setImage(imagem.resize({ width: 32, height: 32 }));
  trocarIconeDosAtalhos(epoca);
}

/* -------------------------------------------------------------------------- */
/*  Onde a janela estava da última vez                                         */
/* -------------------------------------------------------------------------- */

function caminhoEstado() {
  return path.join(app.getPath('userData'), 'janela.json');
}

function lerEstado() {
  try {
    return JSON.parse(fs.readFileSync(caminhoEstado(), 'utf8'));
  } catch {
    return {};
  }
}

function salvarEstado(extra) {
  if (!janela || janela.isDestroyed()) return;
  try {
    fs.writeFileSync(caminhoEstado(), JSON.stringify({
      maximizada: janela.isMaximized(),
      limites: janela.isMaximized() ? lerEstado().limites : janela.getBounds(),
      zoom: vista && !vista.webContents.isDestroyed() ? vista.webContents.getZoomLevel() : 0,
      ...extra,
    }));
  } catch {
    // não é grave: só perde o tamanho da janela
  }
}

/**
 * A posição guardada ainda cabe em alguma tela de HOJE?
 *
 * Quem trabalha com o notebook num monitor na mesa guarda a janela nas
 * coordenadas DAQUELE monitor. Sai do escritório, abre o chat, e ele nasce
 * num lugar que não existe mais: a janela está aberta, funcionando, recebendo
 * mensagem — e invisível. Para quem usa, o programa simplesmente não abre.
 *
 * Basta um pedaço da barra de título estar alcançável pelo mouse. Se nem
 * isso, devolve nulo e a janela volta ao tamanho padrão, centralizada.
 */
function limitesNaTela(limites) {
  if (!limites || typeof limites.x !== 'number' || typeof limites.y !== 'number') return null;
  const MARGEM = 80;
  const cabe = screen.getAllDisplays().some(({ workArea: area }) => (
    limites.x < area.x + area.width - MARGEM
    && limites.x + limites.width > area.x + MARGEM
    && limites.y < area.y + area.height - 40
    && limites.y + limites.height > area.y
  ));
  if (!cabe) registrar('janela: posição guardada está fora das telas de agora, usando o padrão');
  return cabe ? limites : null;
}

/* -------------------------------------------------------------------------- */
/*  A sessão do chat                                                           */
/* -------------------------------------------------------------------------- */

function prepararSessao() {
  // `persist:` é o que mantém o login entre aberturas.
  const sessao = session.fromPartition('persist:rct-chat');
  // O site não precisa saber que está dentro de um programa: sem isto o
  // User-Agent traz "Electron/45.x" e qualquer verificação de navegador se
  // comporta diferente aqui.
  sessao.setUserAgent(sessao.getUserAgent().replace(/\s?(Electron|RCT Chat|rct-chat)\/\S+/g, ''));
  if (!EH_MAC) sessao.setSpellCheckerLanguages(['pt-BR']);

  sessao.setPermissionRequestHandler((wc, permissao, responder) => {
    let mesmaOrigem = false;
    try {
      mesmaOrigem = new URL(wc.getURL()).origin === ORIGEM;
    } catch {
      mesmaOrigem = false;
    }
    responder(mesmaOrigem && PERMISSOES_LIBERADAS.has(permissao));
  });

  // Mesma regra para as verificações que não passam por pedido (o LiveKit
  // consulta o estado antes de ligar a câmera).
  sessao.setPermissionCheckHandler((_wc, permissao, origem) => (
    origem === ORIGEM && PERMISSOES_LIBERADAS.has(permissao)
  ));

  /*
   * COMPARTILHAR A TELA.
   *
   * No navegador, quem desenha o escolhedor de janelas é o próprio Chrome.
   * Dentro do Electron esse escolhedor não existe de graça: sem este gancho,
   * `getDisplayMedia` simplesmente falha, e o botão "Compartilhar a tela" do
   * chat não faz nada — sem erro visível, que é a pior forma de não funcionar.
   *
   * `useSystemPicker` entrega o escolhedor do próprio sistema onde ele existe
   * (Windows 11 recente, macOS 15+). Onde não existe, cai no nosso, que tem o
   * mesmo visual do resto do programa.
   *
   * Nunca escolhe sozinho. Compartilhar tela sem a pessoa apontar o que
   * compartilhar é vazamento, não conveniência — por isso cancelar devolve
   * vazio em vez de "a tela principal".
   */
  sessao.setDisplayMediaRequestHandler(async (_pedido, responder) => {
    try {
      const fonte = await escolherTela();
      if (!fonte) return responder({});
      registrar('tela: compartilhando', fonte.name);
      // Só vídeo, de propósito. O Windows sabe mandar o som do sistema junto
      // (`audio: 'loopback'`), mas numa chamada isso captura a voz dos OUTROS
      // saindo da caixa de som e devolve para eles: microfonia. Quem compartilha
      // tela aqui está mostrando um documento, não um vídeo com áudio.
      responder({ video: fonte });
    } catch (erro) {
      registrar('tela: escolha falhou', (erro && erro.message) || String(erro));
      responder({});
    }
  }, { useSystemPicker: true });

  /*
   * BAIXAR ANEXO TEM DE SER COMO NO NAVEGADOR: UM CLIQUE E ACABOU.
   *
   * Sem este trecho o Electron abre uma caixa "Salvar como" a cada arquivo,
   * esperando a pessoa escolher pasta e confirmar. O Chrome não faz isso: ele
   * manda para a pasta de Downloads e avisa. Num chat em que se baixa
   * petição, print e áudio o dia inteiro, três cliques a mais por arquivo
   * viram muitos cliques por dia — e a primeira coisa que alguém diz é "no
   * Chrome era mais rápido".
   *
   * O aviso no fim não é enfeite: sem a caixa de diálogo, nada na tela diria
   * que o arquivo chegou nem onde. Clicar nele abre a pasta com o arquivo já
   * selecionado.
   */
  sessao.on('will-download', (_evento, item) => {
    let destino;
    try {
      destino = caminhoLivre(path.join(app.getPath('downloads'), item.getFilename()));
    } catch {
      // Sem pasta de downloads (raro), deixa o Electron perguntar, como antes.
      return;
    }
    item.setSavePath(destino);
    const nome = path.basename(destino);
    item.once('done', (_e, estado) => {
      if (estado !== 'completed') {
        registrar('download: não completou', estado, nome);
        return;
      }
      registrar('download: salvo', nome);
      if (!Notification.isSupported()) return;
      const aviso = new Notification({
        title: 'Download concluído',
        body: nome,
        icon: icone(),
        silent: true,
      });
      aviso.on('click', () => shell.showItemInFolder(destino));
      aviso.show();
    });
  });

  return sessao;
}

/**
 * Nome livre na pasta, como o navegador faz: "contrato (1).pdf".
 *
 * Gravar por cima do que já estava lá é perda de dado silenciosa — baixar a
 * segunda versão de um anexo apagaria a primeira sem avisar ninguém.
 */
function caminhoLivre(destino) {
  if (!fs.existsSync(destino)) return destino;
  const pasta = path.dirname(destino);
  const extensao = path.extname(destino);
  const base = path.basename(destino, extensao);
  for (let n = 1; n < 1000; n += 1) {
    const tentativa = path.join(pasta, `${base} (${n})${extensao}`);
    if (!fs.existsSync(tentativa)) return tentativa;
  }
  return destino;
}

/* -------------------------------------------------------------------------- */
/*  Escolher a tela a compartilhar                                             */
/* -------------------------------------------------------------------------- */

let escolhendoTela = false;

async function escolherTela() {
  // Dois pedidos ao mesmo tempo abririam duas janelas modais sobrepostas.
  if (escolhendoTela) return null;
  escolhendoTela = true;
  // Uma janela modal presa a uma janela escondida fica escondida também — e a
  // chamada travaria esperando uma escolha que ninguém consegue ver.
  trazer();
  try {
    const fontes = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: 320, height: 180 },
    });
    if (!fontes.length) return null;

    return await new Promise((resolver) => {
      const escolhedor = new BrowserWindow({
        parent: janela && !janela.isDestroyed() ? janela : undefined,
        modal: Boolean(janela && !janela.isDestroyed()),
        width: 780,
        height: 560,
        show: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        backgroundColor: FUNDO,
        title: 'Compartilhar a tela',
        autoHideMenuBar: true,
        webPreferences: {
          preload: path.join(__dirname, 'preload-escolher.js'),
          contextIsolation: true,
          sandbox: true,
        },
      });

      let respondido = false;
      const responder = (id) => {
        if (respondido) return;
        respondido = true;
        resolver(id ? fontes.find((fonte) => fonte.id === id) || null : null);
        if (!escolhedor.isDestroyed()) escolhedor.close();
      };

      const ouvir = (evento, id) => {
        if (evento.sender === escolhedor.webContents) responder(id);
      };
      ipcMain.on('tela:escolhida', ouvir);

      escolhedor.on('closed', () => {
        ipcMain.removeListener('tela:escolhida', ouvir);
        responder(null);
      });

      escolhedor.webContents.once('did-finish-load', () => {
        escolhedor.webContents.send('tela:fontes', fontes.map((fonte) => ({
          id: fonte.id,
          nome: fonte.name,
          ehTela: fonte.id.startsWith('screen:'),
          miniatura: fonte.thumbnail.toDataURL(),
        })));
        escolhedor.show();
      });

      escolhedor.loadFile(path.join(__dirname, 'escolher-tela.html'));
    });
  } finally {
    escolhendoTela = false;
  }
}

/* -------------------------------------------------------------------------- */
/*  Menus — nada do Electron aparece                                           */
/* -------------------------------------------------------------------------- */

function prepararMenu() {
  // No Windows o menu some por completo. No Mac ele NÃO pode sumir: sem a
  // seção "Editar" o próprio Cmd+C e Cmd+V deixam de funcionar.
  if (!EH_MAC) {
    Menu.setApplicationMenu(null);
    return;
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: 'RCT Chat',
      submenu: [
        { role: 'about', label: 'Sobre o RCT Chat' },
        { type: 'separator' },
        { role: 'hide', label: 'Ocultar o RCT Chat' },
        { role: 'hideOthers', label: 'Ocultar os outros' },
        { role: 'unhide', label: 'Mostrar tudo' },
        { type: 'separator' },
        { role: 'quit', label: 'Encerrar o RCT Chat' },
      ],
    },
    {
      label: 'Editar',
      submenu: [
        { role: 'undo', label: 'Desfazer' },
        { role: 'redo', label: 'Refazer' },
        { type: 'separator' },
        { role: 'cut', label: 'Recortar' },
        { role: 'copy', label: 'Copiar' },
        { role: 'paste', label: 'Colar' },
        { role: 'selectAll', label: 'Selecionar tudo' },
      ],
    },
    {
      label: 'Janela',
      submenu: [
        { role: 'minimize', label: 'Minimizar' },
        { role: 'zoom', label: 'Ampliar' },
        { role: 'close', label: 'Fechar' },
      ],
    },
  ]));
}

function menuDoBotaoDireito(wc) {
  wc.on('context-menu', (_e, params) => {
    const itens = [];

    /*
     * As correções do corretor ortográfico.
     *
     * O `spellcheck` já estava ligado com dicionário em português, então a
     * palavra errada aparecia sublinhada — e o botão direito não oferecia
     * nada. Sublinhar sem corrigir é pior do que não sublinhar: aponta o erro
     * e deixa a pessoa resolver à mão, enquanto no Chrome bastava um clique.
     *
     * "Adicionar ao dicionário" fecha o ciclo. Nome de cliente, termo
     * jurídico e sigla do escritório são sublinhados o tempo todo, e sem esta
     * opção ficariam sublinhados para sempre.
     */
    if (params.misspelledWord) {
      for (const sugestao of params.dictionarySuggestions.slice(0, 5)) {
        itens.push({ label: sugestao, click: () => wc.replaceMisspelling(sugestao) });
      }
      if (!params.dictionarySuggestions.length) {
        itens.push({ label: 'Sem sugestões', enabled: false });
      }
      itens.push({ type: 'separator' });
      itens.push({
        label: 'Adicionar ao dicionário',
        click: () => wc.session.addWordToSpellCheckerDictionary(params.misspelledWord),
      });
      itens.push({ type: 'separator' });
    }

    if (params.isEditable || params.selectionText) {
      if (params.isEditable) itens.push({ role: 'cut', label: 'Recortar', enabled: params.editFlags.canCut });
      itens.push({ role: 'copy', label: 'Copiar', enabled: params.editFlags.canCopy });
      if (params.isEditable) itens.push({ role: 'paste', label: 'Colar', enabled: params.editFlags.canPaste });
      itens.push({ type: 'separator' });
      itens.push({ role: 'selectAll', label: 'Selecionar tudo' });
    }
    if (params.linkURL) {
      if (itens.length) itens.push({ type: 'separator' });
      itens.push({ label: 'Copiar o endereço do link', click: () => clipboard.writeText(params.linkURL) });
    }
    // Nada de "Recarregar" nem "Inspecionar elemento": são eles que entregam
    // que por baixo existe um navegador.
    const dona = BrowserWindow.fromWebContents(wc) || janela;
    if (itens.length && dona && !dona.isDestroyed()) {
      Menu.buildFromTemplate(itens).popup({ window: dona });
    }
  });
}

/* -------------------------------------------------------------------------- */
/*  Teclas                                                                     */
/* -------------------------------------------------------------------------- */

function prepararTeclas(wc) {
  wc.on('before-input-event', (evento, entrada) => {
    if (entrada.type !== 'keyDown') return;

    /*
     * AltGr NÃO É Ctrl.
     *
     * No Windows, a tecla AltGr chega aqui como `control: true` E `alt: true`
     * ao mesmo tempo — é assim que o sistema a representa, e não há como
     * distingui-la de um Ctrl+Alt de verdade. Sem a conferência do `alt`,
     * tudo o que se digita com AltGr e calha de cair nesta lista era ENGOLIDO
     * antes de chegar ao campo: no teclado ABNT2, AltGr+Q é `/`, AltGr+W é
     * `?`, AltGr+E é `€`. Quem tem uma dessas numa senha digitava nove
     * caracteres, via nove bolinhas e recebia "senha incorreta" para sempre,
     * sem nenhuma pista do que estava acontecendo.
     *
     * Atalho de verdade não usa AltGr. Então: Ctrl sozinho é comando, Ctrl
     * com Alt é alguém escrevendo.
     */
    const comando = EH_MAC ? entrada.meta : entrada.control && !entrada.alt;
    const tecla = (entrada.key || '').toLowerCase();

    // F5 e Ctrl+R recarregam como num navegador. Aqui não existem.
    // Ctrl+Shift+R fica como recurso de socorro, para quando a tela travar.
    if (tecla === 'f5' || (comando && tecla === 'r')) {
      if (!entrada.shift) evento.preventDefault();
      return;
    }
    // Ctrl+W fecha para a bandeja em vez de encerrar.
    if (comando && tecla === 'w') {
      evento.preventDefault();
      const dona = BrowserWindow.fromWebContents(wc);
      // Janela secundária (escolher tela, popup do chat) fecha de verdade.
      if (dona && dona !== janela && !dona.isDestroyed()) dona.close();
      else esconder();
      return;
    }
    // Zoom, como em qualquer programa. Fica guardado para a próxima abertura.
    if (comando && ['+', '=', '-', '_', '0'].includes(tecla)) {
      evento.preventDefault();
      const atual = wc.getZoomLevel();
      if (tecla === '0') wc.setZoomLevel(0);
      else if (tecla === '-' || tecla === '_') wc.setZoomLevel(Math.max(atual - 0.5, -3));
      else wc.setZoomLevel(Math.min(atual + 0.5, 4));
      if (vista && wc === vista.webContents) salvarEstado();
    }
  });
}

// Toda janela nova — inclusive a que o chat abrir sozinho — nasce com as
// mesmas travas da principal. Antes só a principal tinha, e num popup de
// mesma origem o F5 voltava a funcionar.
app.on('browser-window-created', (_e, nova) => {
  if (nova === janela) return;
  prepararTeclas(nova.webContents);
  menuDoBotaoDireito(nova.webContents);
});

/* -------------------------------------------------------------------------- */
/*  A janela e a vista do chat                                                 */
/* -------------------------------------------------------------------------- */

function posicionar() {
  if (!janela || !vista || janela.isDestroyed()) return;
  const { width, height } = janela.getContentBounds();
  vista.setBounds({ x: 0, y: 0, width, height });
}

function mostrarChat() {
  if (!vista || !janela || janela.isDestroyed()) return;
  telaAtual = null;
  vista.setVisible(true);
  posicionar();
}

function mostrarTela(arquivo) {
  if (!vista || !janela || janela.isDestroyed()) return;
  vista.setVisible(false);
  // Recarregar a MESMA tela faz ela piscar. Durante a espera da rede isso
  // aconteceria de dois em dois segundos.
  if (telaAtual === arquivo) return;
  telaAtual = arquivo;
  janela.webContents.loadFile(path.join(__dirname, arquivo));
}

/*
 * ABRIR SEM REDE É PIOR DO QUE ESPERAR DOIS SEGUNDOS.
 *
 * O chat tem service worker, então sem rede a página abre do mesmo jeito —
 * vinda do cache. O que NÃO abre é o servidor: a sessão guardada está
 * vencida, a renovação não alcança ninguém, e o chat cai na tela de entrar
 * com o login intacto no disco. A pessoa digita a senha de cabeça e conclui
 * que o programa não salva nada.
 *
 * É o caso da manhã: o computador acorda e o programa carrega o chat antes de
 * o Wi-Fi subir.
 *
 * Esperar tem teto. `net.isOnline()` erra para menos em algumas máquinas (VPN,
 * rede corporativa), e ficar preso na tela de abertura por causa disso seria
 * trocar um defeito por outro pior. Depois de meio minuto, carrega assim mesmo.
 */
const ESPERA_DA_REDE_MS = 2_000;
const MAXIMO_DE_ESPERAS = 15;
let esperasDaRede = 0;

function carregarChat() {
  clearTimeout(tentandoDeNovo);
  if (!vista) return;

  if (!net.isOnline() && esperasDaRede < MAXIMO_DE_ESPERAS) {
    esperasDaRede += 1;
    if (esperasDaRede === 1) registrar('rede: ainda não subiu, esperando');
    mostrarTela('abertura.html');
    tentandoDeNovo = setTimeout(carregarChat, ESPERA_DA_REDE_MS);
    return;
  }

  esperasDaRede = 0;
  vista.webContents.loadURL(ENDERECO).catch(() => undefined);
}

function tentarDeNovoMaisTarde() {
  clearTimeout(tentandoDeNovo);
  tentandoDeNovo = setTimeout(carregarChat, ESPERA_NOVA_TENTATIVA_MS);
}

function criarJanela() {
  const estado = lerEstado();
  const limites = limitesNaTela(estado.limites);

  /*
   * Quem estava escondido volta escondido.
   *
   * A troca automática só acontece com a pessoa longe do computador, muitas
   * vezes com a janela já na bandeja. O instalador reabre o programa sem os
   * argumentos originais, então sem esta lembrança a janela apareceria
   * sozinha no meio da tela de alguém que nem está lá — e a pessoa voltaria
   * do almoço com uma janela aberta que ela não abriu.
   *
   * A marca é apagada AGORA, na leitura, e não no próximo salvamento: se o
   * programa fechasse antes de salvar, ela ficaria presa e o chat começaria
   * escondido para sempre.
   */
  const escondida = COMECAR_ESCONDIDO || estado.voltarEscondida === true;
  if (estado.voltarEscondida) {
    delete estado.voltarEscondida;
    try {
      fs.writeFileSync(caminhoEstado(), JSON.stringify(estado));
    } catch {
      // se não der para apagar a marca, o pior caso é abrir escondido de novo
    }
  }
  janela = new BrowserWindow({
    ...(limites || { width: 1280, height: 820 }),
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: FUNDO,
    // Já com o ícone da época guardado: sem isto, a barra mostraria o normal
    // por alguns segundos, até o chat carregar e avisar.
    icon: iconeDaEpoca(epocaAtual),
    title: 'RCT Chat',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload-telas.js'),
      contextIsolation: true,
      sandbox: true,
    },
  });
  if (estado.maximizada && limites) janela.maximize();

  // A tela de abertura é desenhada pela PRÓPRIA janela, antes de o chat
  // existir. É ela que elimina o lampejo branco.
  telaAtual = 'abertura.html';
  janela.webContents.loadFile(path.join(__dirname, 'abertura.html'));
  janela.once('ready-to-show', () => {
    if (escondida) {
      registrar('janela: começa na bandeja', COMECAR_ESCONDIDO ? '(junto com o computador)' : '(voltou de uma troca de versão)');
      return;
    }
    janela.show();
  });

  vista = new WebContentsView({
    webPreferences: {
      session: prepararSessao(),
      preload: path.join(__dirname, 'preload-chat.js'),
      contextIsolation: true,
      sandbox: true,
      // O Chromium congela aba escondida. Num chat isso mata o tempo real
      // justamente quando a janela está minimizada — que é quando mais
      // importa receber mensagem.
      backgroundThrottling: false,
      spellcheck: true,
    },
  });
  vista.setBackgroundColor(FUNDO);
  janela.contentView.addChildView(vista);
  vista.setVisible(false);

  const wc = vista.webContents;
  if (typeof estado.zoom === 'number') wc.setZoomLevel(estado.zoom);
  menuDoBotaoDireito(wc);
  prepararTeclas(wc);
  prepararTeclas(janela.webContents);

  wc.setWindowOpenHandler(({ url }) => {
    try {
      const destino = new URL(url);
      if (destino.origin === ORIGEM) {
        return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, backgroundColor: FUNDO } };
      }
      if (['http:', 'https:', 'mailto:', 'tel:'].includes(destino.protocol)) shell.openExternal(url);
    } catch {
      // endereço inválido: ignora
    }
    return { action: 'deny' };
  });

  /*
   * Link que sairia do chat abre no navegador do sistema, e a janela fica
   * onde estava.
   *
   * ARQUIVO SOLTO NA JANELA NÃO É LINK. Antes, qualquer endereço de outra
   * origem ia para `openExternal`, e um `file:` tem origem "null" — ou seja,
   * conta como outra origem. Soltar um PDF fora da área de conversa fazia o
   * Chromium tentar navegar até ele, e o programa então o ABRIA no Acrobat.
   * A pessoa errava a mira ao anexar e um programa se abria na cara dela.
   *
   * Agora só sai para fora o que um link de verdade usa. O resto é só
   * barrado, que é o que o Chrome faria.
   */
  wc.on('will-navigate', (evento, url) => {
    let destino = null;
    try {
      destino = new URL(url);
    } catch {
      destino = null;
    }
    if (destino && destino.origin === ORIGEM) return;
    evento.preventDefault();
    if (destino && ['http:', 'https:', 'mailto:', 'tel:'].includes(destino.protocol)) {
      shell.openExternal(url);
    }
  });

  // Tela cheia na chamada não precisa de nada aqui: medido no Electron 45, o
  // pedido de dentro da `WebContentsView` já põe a JANELA em tela cheia
  // sozinho. Ligar `enter-html-full-screen` a `setFullScreen` seria código
  // que não conserta nada.

  wc.on('did-finish-load', () => {
    registrar('chat: carregado');
    // Página nova não está em chamada nenhuma. Sem este zero, um chat que
    // recarregasse no meio de uma chamada deixaria a marca presa em
    // "ocupado" e a atualização nunca acharia brecha.
    emChamada = false;
    mostrarChat();
  });

  wc.on('did-fail-load', (_e, codigo, descricao, url, principal) => {
    // -3 é "cancelado", que acontece em navegação interna e não é falha.
    if (!principal || codigo === -3) return;
    registrar('chat: falhou', codigo, descricao, url);
    mostrarTela('erro.html');
    tentarDeNovoMaisTarde();
  });

  wc.on('render-process-gone', (_e, detalhes) => {
    registrar('chat: o processo caiu', (detalhes && detalhes.reason) || '');
    emChamada = false;
    mostrarTela('abertura.html');
    carregarChat();
  });

  janela.on('resize', posicionar);
  janela.on('resized', salvarEstado);
  janela.on('moved', salvarEstado);
  janela.on('maximize', () => { posicionar(); salvarEstado(); });
  janela.on('unmaximize', () => { posicionar(); salvarEstado(); });

  // Fechar não encerra: o programa fica na bandeja, recebendo mensagem.
  janela.on('close', (evento) => {
    if (saindo) return;
    evento.preventDefault();
    salvarEstado();
    esconder();
  });

  carregarChat();
}

function esconder() {
  if (!janela || janela.isDestroyed()) return;
  if (EH_MAC) app.hide();
  else janela.hide();
}

function trazer() {
  if (!janela || janela.isDestroyed()) return criarJanela();
  if (janela.isMinimized()) janela.restore();
  janela.show();
  janela.focus();
}

/* -------------------------------------------------------------------------- */
/*  Acordar do sono                                                            */
/* -------------------------------------------------------------------------- */

/*
 * O computador dorme e as conexões morrem com ele.
 *
 * Ao acordar, o soquete do tempo real está morto mas ninguém avisou a página:
 * ela continua achando que está conectada, e as mensagens só voltam quando
 * algo a faz reparar. Era parte do "a mensagem demora um minuto".
 *
 * O programa é quem sabe que a máquina acordou, então é ele quem conta. O
 * chat se vira com isso: refaz as listas e reconecta. Se a rede ainda não
 * subiu, a própria página tenta de novo depois — aqui só damos o empurrão.
 */
powerMonitor.on('resume', () => {
  registrar('sistema: acordou');
  if (!vista || vista.webContents.isDestroyed()) return;
  if (telaAtual) {
    // Estava na tela de erro ou de abertura: a hora de voltar é agora.
    carregarChat();
    return;
  }
  vista.webContents.send('chat:acordou');
});

/* -------------------------------------------------------------------------- */
/*  Bandeja                                                                    */
/* -------------------------------------------------------------------------- */

function montarBandeja() {
  if (!bandeja) return;
  const itens = [{ label: 'Abrir o RCT Chat', click: trazer }];

  if (atualizacaoPronta) {
    itens.push({ type: 'separator' });
    itens.push({
      label: `Reiniciar para atualizar (${atualizacaoPronta})`,
      click: () => reiniciarParaAtualizar(false),
    });
  }

  itens.push(
    { type: 'separator' },
    {
      label: 'Abrir junto com o computador',
      type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => {
        app.setLoginItemSettings({ openAtLogin: item.checked, args: ['--escondido'] });
        registrar('abrir junto com o computador:', item.checked ? 'ligado' : 'desligado');
      },
    },
    { type: 'separator' },
    { label: 'Encerrar', click: () => { saindo = true; app.quit(); } },
  );

  bandeja.setContextMenu(Menu.buildFromTemplate(itens));
}

function criarBandeja() {
  const pequeno = iconeDaEpoca(epocaAtual).resize({ width: EH_MAC ? 18 : 32, height: EH_MAC ? 18 : 32 });
  if (EH_MAC) pequeno.setTemplateImage(true);
  bandeja = new Tray(pequeno);
  bandeja.setToolTip('RCT Chat');
  montarBandeja();
  bandeja.on('click', trazer);
  bandeja.on('double-click', trazer);
}

/* -------------------------------------------------------------------------- */
/*  Atualização do programa                                                    */
/* -------------------------------------------------------------------------- */

let atualizacaoPronta = null;

/*
 * BAIXAR NÃO É INSTALAR.
 *
 * `autoInstallOnAppQuit` só age quando o programa ENCERRA de verdade — e aqui
 * fechar manda para a bandeja. Ninguém escolhe "Encerrar": o chat fica aberto
 * semanas. Medido na máquina: um instalador de 122 MB parado esperando, de um
 * dia para o outro, enquanto o programa rodava a versão velha.
 *
 * Então, quando a nova versão termina de baixar, o programa fala. Sem
 * interromper: um aviso do sistema, um item na bandeja, e pronto. Quem estiver
 * no meio de uma chamada não é arrancado dela — e se nunca clicar, continua
 * valendo a instalação no próximo encerramento, como antes.
 */
function reiniciarParaAtualizar(sozinho) {
  registrar(
    'atualização: reiniciando para instalar',
    atualizacaoPronta || '',
    sozinho ? '(sozinho)' : '(a pedido)',
  );
  saindo = true;
  clearInterval(relogioDaTroca);
  // Trocando sozinho com a janela escondida, ela tem de voltar escondida. O
  // instalador reabre o programa sem os argumentos originais, então a
  // lembrança vai pelo arquivo de estado e é apagada na leitura.
  const escondida = Boolean(sozinho && janela && !janela.isDestroyed() && !janela.isVisible());
  salvarEstado(escondida ? { voltarEscondida: true } : undefined);
  // Sozinho o instalador roda calado; a pedido ele aparece, porque quem
  // clicou em "reiniciar" precisa ver que alguma coisa começou.
  if (EH_MAC) {
    // No Mac quem troca é o script, e ele só começa quando este processo
    // morre. Soltar e sair.
    if (!trocaDoMac) { saindo = false; return; }
    const script = prepararScriptDaTroca();
    spawn('/bin/sh', [script], {
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        NOVO: trocaDoMac.novo,
        DESTINO: trocaDoMac.destino,
        PAI: String(process.pid),
        REGISTRO: path.join(app.getPath('userData'), 'registro-troca.log'),
      },
    }).unref();
    setImmediate(() => app.quit());
    return;
  }
  setImmediate(() => autoUpdater.quitAndInstall(Boolean(sozinho), true));
}

/* -------------------------------------------------------------------------- */

/*
 * TROCAR DE VERSÃO SOZINHO, SEM ATRAPALHAR NINGUÉM.
 *
 * Avisar resolveu metade. A outra metade é que ninguém quer ser lembrado de
 * reiniciar um programa — a pessoa vê o aviso, pensa "agora não", e seis
 * semanas depois ainda está na versão velha. Atualização que depende de
 * alguém lembrar não é automática.
 *
 * Mas trocar na hora errada é pior do que não trocar: arrancar alguém de uma
 * reunião com cliente para instalar uma correção de teclado seria trocar um
 * defeito pequeno por um vexame. Então o programa espera uma brecha de
 * verdade, e são cinco condições ao mesmo tempo:
 *
 *   · o chat avisou que NÃO há chamada em andamento;
 *   · ninguém está escolhendo tela para compartilhar;
 *   · a janela não está em foco;
 *   · a página não está emitindo som (chamada, aviso, recado tocando);
 *   · e faz cinco minutos que ninguém toca teclado ou mouse em NENHUM
 *     programa — ou seja, a pessoa saiu da frente do computador.
 *
 * Almoço, reunião, fim do dia: a brecha aparece todo dia. Quando aparece, a
 * troca leva segundos e a pessoa volta para o programa já novo, na mesma
 * posição e com o mesmo zoom. Se nunca aparecer, continua valendo a
 * instalação no encerramento, e o aviso continua lá para quem quiser agora.
 */
const OCIOSO_S = 300;
const CONFERIR_A_TROCA_MS = 60_000;
let relogioDaTroca = null;
let emChamada = false;

function podeTrocarAgora() {
  if (!atualizacaoPronta || saindo) return false;
  if (emChamada || escolhendoTela) return false;
  if (!janela || janela.isDestroyed()) return false;
  if (janela.isFocused()) return false;
  const wc = vista && !vista.webContents.isDestroyed() ? vista.webContents : null;
  if (wc && wc.isCurrentlyAudible()) return false;
  if (powerMonitor.getSystemIdleTime() < OCIOSO_S) return false;
  return true;
}

function vigiarABrecha() {
  clearInterval(relogioDaTroca);
  relogioDaTroca = setInterval(() => {
    if (podeTrocarAgora()) reiniciarParaAtualizar(true);
  }, CONFERIR_A_TROCA_MS);
}

function anunciarAtualizacao(versao) {
  atualizacaoPronta = versao;
  montarBandeja();
  vigiarABrecha();
  if (!Notification.isSupported()) return;
  const aviso = new Notification({
    title: 'RCT Chat atualizado',
    body: `A versão ${versao} está pronta e entra sozinha quando você sair da frente do computador. Clique para trocar agora.`,
    icon: icone(),
  });
  aviso.on('click', () => reiniciarParaAtualizar(false));
  aviso.show();
}

// Se o chat recarregar ou cair no meio de uma chamada, ninguém manda o aviso
// de que ela acabou — e a marca ficaria presa em "ocupado" para sempre,
// segurando a atualização sem motivo. Quem reabre a página zera.
ipcMain.on('chat:ocupado', (_e, ocupado) => {
  emChamada = Boolean(ocupado);
});

/* -------------------------------------------------------------------------- */
/*  TROCAR DE VERSÃO SOZINHO NO MAC, SEM CERTIFICADO DA APPLE                  */
/* -------------------------------------------------------------------------- */

/*
 * O electron-updater não serve no macOS para o nosso caso. Lá ele entrega o
 * trabalho ao Squirrel.Mac, que antes de trocar confere se o pacote novo tem a
 * MESMA assinatura do que está rodando. A nossa é ad-hoc, sem certificado da
 * Apple, e o requisito que uma assinatura ad-hoc gera é amarrado ao hash
 * daquele binário específico — então a versão nova nunca satisfaz o requisito
 * da velha, e a troca é recusada. Certificado de desenvolvedor da Apple é
 * serviço pago, e a decisão foi não ter custo.
 *
 * Então a troca é feita aqui. E é mais simples do que no Windows, porque no
 * macOS um programa é uma PASTA: trocar de versão é trocar a pasta de lugar.
 * O que não dá é trocar a pasta de onde o próprio programa está rodando — por
 * isso quem troca é um script que espera este processo morrer, troca, e reabre.
 *
 * O que garante que o pacote é nosso: o endereço é HTTPS do nosso repositório,
 * e o conteúdo é conferido contra o sha512 publicado no latest-mac.yml ANTES
 * de qualquer coisa ser movida. O que não bate é apagado e a troca não começa.
 */

const ENDERECO_BAIXAR = `https://github.com/${REPO_INSTALADORES}/releases/latest/download`;

// Onde está instalado o programa que está rodando. O executável fica em
// <pacote>.app/Contents/MacOS/<nome>, então o pacote são três níveis acima.
function pacoteDoMac() {
  const exe = app.getPath('exe');
  const corte = exe.indexOf('/Contents/MacOS/');
  return corte === -1 ? null : exe.slice(0, corte);
}

function pastaDaTroca() {
  return path.join(app.getPath('userData'), 'atualizacao');
}

function rodar(programa, argumentos) {
  return new Promise((ok, falhou) => {
    execFile(programa, argumentos, { maxBuffer: 1 << 22 }, (erro, saida) => {
      if (erro) falhou(erro);
      else ok(String(saida || '').trim());
    });
  });
}

/**
 * Baixa conferindo enquanto escreve, em pedaços — 220 MB não cabem com folga
 * na memória, e um arquivo pela metade nunca pode virar o arquivo bom: ele é
 * escrito como ".part" e só ganha o nome final depois de bater o sha512.
 */
async function baixarConferindo(endereco, destino, sha512Esperado, tamanhoEsperado) {
  const parcial = `${destino}.part`;
  fs.mkdirSync(path.dirname(destino), { recursive: true });
  if (fs.existsSync(parcial)) fs.unlinkSync(parcial);

  const resposta = await net.fetch(endereco);
  if (!resposta.ok) throw new Error(`o download devolveu ${resposta.status}`);

  const hash = crypto.createHash('sha512');
  const fluxo = fs.createWriteStream(parcial);
  const leitor = resposta.body.getReader();
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await leitor.read();
      if (done) break;
      hash.update(value);
      bytes += value.length;
      if (!fluxo.write(value)) await new Promise((ok) => fluxo.once('drain', ok));
    }
  } finally {
    await new Promise((ok) => fluxo.end(ok));
  }

  // O sha512 do latest-mac.yml é base64, não hexadecimal: é como o
  // electron-builder grava. Comparar como hexadecimal nunca bate.
  const obtido = hash.digest('base64');
  if (tamanhoEsperado && bytes !== Number(tamanhoEsperado)) {
    fs.unlinkSync(parcial);
    throw new Error(`tamanho errado: ${bytes} em vez de ${tamanhoEsperado}`);
  }
  if (obtido !== sha512Esperado) {
    fs.unlinkSync(parcial);
    throw new Error('o sha512 não bate com o publicado');
  }
  fs.renameSync(parcial, destino);
  return destino;
}

let trocaDoMac = null;

/**
 * Baixa e deixa o pacote novo pronto ao lado, sem tocar no que está instalado.
 * Devolve a versão nova, ou null se já estamos na mais recente.
 */
async function prepararTrocaNoMac() {
  const destino = pacoteDoMac();
  if (!destino) throw new Error('não achei o pacote instalado');

  const resposta = await net.fetch(`${ENDERECO_BAIXAR}/latest-mac.yml`);
  if (!resposta.ok) throw new Error(`latest-mac.yml devolveu ${resposta.status}`);
  const anuncio = yaml.load(await resposta.text()) || {};
  const nova = String(anuncio.version || '');
  if (!nova || !maior(nova, app.getVersion())) return null;

  const arquivo = (anuncio.files || []).find((f) => String(f.url || '').endsWith('.zip'));
  if (!arquivo) throw new Error('o latest-mac.yml não anuncia nenhum .zip');

  // Conferir a permissão ANTES de baixar: pacote instalado onde não se pode
  // escrever existe (/Applications com dono diferente), e descobrir isso
  // depois de 220 MB baixados seria desperdício.
  try {
    fs.accessSync(path.dirname(destino), fs.constants.W_OK);
  } catch {
    throw new Error(`sem permissão de escrita em ${path.dirname(destino)}`);
  }

  const pasta = pastaDaTroca();
  fs.rmSync(pasta, { recursive: true, force: true });
  const zip = path.join(pasta, path.basename(arquivo.url));
  await baixarConferindo(`${ENDERECO_BAIXAR}/${arquivo.url}`, zip, arquivo.sha512, arquivo.size);

  const aberto = path.join(pasta, 'aberto');
  fs.mkdirSync(aberto, { recursive: true });
  // ditto vem no macOS e preserva assinatura, links e permissões do pacote.
  // unzip não preserva, e um pacote desmontado assim não abre.
  await rodar('/usr/bin/ditto', ['-x', '-k', zip, aberto]);
  fs.unlinkSync(zip);

  const nome = fs.readdirSync(aberto).find((n) => n.endsWith('.app'));
  if (!nome) throw new Error('o .zip não trouxe nenhum .app');
  const novo = path.join(aberto, nome);

  // O pacote diz de que versão ele é. Se discordar do anúncio, alguma coisa
  // está trocada na publicação e é melhor não mexer no que funciona.
  const dentro = await rodar('/usr/libexec/PlistBuddy', [
    '-c', 'Print :CFBundleShortVersionString',
    path.join(novo, 'Contents', 'Info.plist'),
  ]);
  if (dentro !== nova) throw new Error(`o pacote diz ${dentro}, o anúncio dizia ${nova}`);

  trocaDoMac = { versao: nova, novo, destino };
  registrar('atualização (Mac): baixada e conferida', nova);
  return nova;
}

/**
 * Põe o script da troca onde ele sobreviva à troca.
 *
 * O script mora dentro do pacote — que é exatamente a pasta que vai ser
 * substituída. Rodando de lá, ele seria arrancado do disco no meio do próprio
 * trabalho. Então sai primeiro para a pasta de dados, que a troca não toca.
 */
function prepararScriptDaTroca() {
  const copia = path.join(pastaDaTroca(), 'trocar.sh');
  fs.copyFileSync(path.join(__dirname, 'trocar-mac.sh'), copia);
  fs.chmodSync(copia, 0o755);
  return copia;
}
function iniciarAtualizacao() {
  if (!app.isPackaged) return;

  if (EH_MAC) {
    const conferir = async () => {
      if (trocaDoMac) return;
      try {
        const nova = await prepararTrocaNoMac();
        if (nova) anunciarAtualizacao(nova);
      } catch (erro) {
        registrar('atualização (Mac): falhou', (erro && erro.message) || String(erro));
      }
    };
    setTimeout(conferir, 30_000);
    setInterval(conferir, INTERVALO_ATUALIZACAO_MS);
    return;
  }

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('error', (erro) => registrar('atualização: erro', (erro && erro.message) || String(erro)));
  autoUpdater.on('update-downloaded', (info) => {
    registrar('atualização: pronta', info.version);
    anunciarAtualizacao(info.version);
  });
  const verificar = () => autoUpdater.checkForUpdates().catch((erro) => {
    registrar('atualização: falhou', (erro && erro.message) || String(erro));
  });
  setTimeout(verificar, 30_000);
  setInterval(verificar, INTERVALO_ATUALIZACAO_MS);
}

function maior(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/*  A ponte com o chat                                                         */
/* -------------------------------------------------------------------------- */

let naoLidas = 0;

/**
 * A bolinha vermelha com o número, desenhada na hora.
 *
 * Antes isto sobrepunha o PRÓPRIO ícone do programa, reduzido a 16 pixels, em
 * cima do ícone do programa — logo sobre logo, invisível na prática. O número
 * existia só no título.
 *
 * Quem desenha é a página da própria janela (a tela de abertura, que continua
 * carregada por baixo da vista do chat), num `canvas` solto que nunca aparece.
 * É código nosso rodando em página nossa: o chat não é tocado.
 */
async function desenharEmblema(numero) {
  if (!janela || janela.isDestroyed()) return null;
  const texto = numero > 99 ? '99+' : String(numero);
  const codigo = `
    (() => {
      const t = ${JSON.stringify(texto)};
      const c = document.createElement('canvas');
      c.width = 32; c.height = 32;
      const p = c.getContext('2d');
      p.beginPath(); p.arc(16, 16, 15, 0, Math.PI * 2);
      p.fillStyle = '#e5484d'; p.fill();
      p.fillStyle = '#ffffff';
      p.font = 'bold ' + (t.length > 2 ? 13 : t.length > 1 ? 17 : 21) + 'px "Segoe UI", sans-serif';
      p.textAlign = 'center'; p.textBaseline = 'middle';
      p.fillText(t, 16, 17);
      return c.toDataURL('image/png');
    })()
  `;
  try {
    const url = await janela.webContents.executeJavaScript(codigo, true);
    const desenho = nativeImage.createFromDataURL(url);
    return desenho.isEmpty() ? null : desenho;
  } catch {
    return null;
  }
}

async function aplicarEmblema() {
  if (!janela || janela.isDestroyed()) return;
  // O título carrega o número também: é o que aparece ao passar o mouse na
  // barra de tarefas, e funciona em qualquer sistema.
  janela.setTitle(naoLidas > 0 ? `(${naoLidas}) RCT Chat` : 'RCT Chat');
  try {
    app.setBadgeCount(naoLidas);
  } catch {
    // onde o sistema não tem bolinha no ícone, o título acima já diz
  }
  if (EH_WINDOWS) {
    if (naoLidas > 0) {
      const desenho = await desenharEmblema(naoLidas);
      if (janela && !janela.isDestroyed()) {
        janela.setOverlayIcon(desenho || icone().resize({ width: 16, height: 16 }), `${naoLidas} não lidas`);
      }
    } else {
      janela.setOverlayIcon(null, '');
    }
  }
  if (bandeja) bandeja.setToolTip(naoLidas > 0 ? `RCT Chat — ${naoLidas} não lidas` : 'RCT Chat');
}

ipcMain.on('chat:emblema', (_e, total) => {
  naoLidas = Math.max(0, Number(total) || 0);
  void aplicarEmblema();
});

/*
 * TRINTA MENSAGENS NÃO SÃO TRINTA AVISOS.
 *
 * Num canal movimentado, uma rajada virava uma fila de caixinhas empilhadas,
 * uma por mensagem, cada uma com o seu som. Passado o limite, o programa
 * cala e junta tudo num aviso só no fim da janela de tempo — que é o que
 * qualquer programa de mensagem faz, e o que a pessoa realmente quer saber:
 * "chegou coisa, vai lá ver".
 */
const JANELA_DE_AVISOS_MS = 12_000;
const MAXIMO_POR_JANELA = 3;
let avisosNaJanela = 0;
let represados = 0;
let relogioDaJanela = null;

function abrirJanelaDeAvisos() {
  if (relogioDaJanela) return;
  relogioDaJanela = setTimeout(() => {
    relogioDaJanela = null;
    const quantos = represados;
    avisosNaJanela = 0;
    represados = 0;
    if (quantos > 0) {
      mostrarAviso({
        titulo: 'RCT Chat',
        corpo: quantos === 1 ? 'Mais uma mensagem nova' : `Mais ${quantos} mensagens novas`,
        alvo: null,
      });
    }
  }, JANELA_DE_AVISOS_MS);
}

function mostrarAviso(aviso) {
  const n = new Notification({
    title: aviso.titulo,
    body: aviso.corpo,
    icon: icone(),
    silent: Boolean(aviso.silencioso),
  });
  n.on('click', () => {
    trazer();
    if (aviso.alvo && vista && !vista.webContents.isDestroyed()) {
      vista.webContents.send('chat:abrir', aviso.alvo);
    }
  });
  n.show();
}

ipcMain.on('chat:avisar', (_e, aviso) => {
  if (!Notification.isSupported()) return;
  // Janela em foco não precisa de aviso do sistema: a mensagem já está na
  // tela da pessoa.
  if (janela && !janela.isDestroyed() && janela.isFocused() && janela.isVisible()) return;

  abrirJanelaDeAvisos();
  if (avisosNaJanela >= MAXIMO_POR_JANELA) {
    represados += 1;
    return;
  }
  avisosNaJanela += 1;
  mostrarAviso(aviso);
});

/* -------------------------------------------------------------------------- */
/*  Ouvindo agora: a música do Spotify, lida do Windows                        */
/* -------------------------------------------------------------------------- */

/*
 * O Spotify não deixa um app como o RCT ler o que a pessoa ouve (desde
 * fevereiro de 2026, só 5 pessoas por app). Mas o Windows sabe: é a central
 * de mídia que aparece nas teclas de volume. Quem pergunta a ela é
 * `musica-do-windows.ps1`, rodando escondido, que escreve uma linha JSON a
 * cada mudança. Aqui a capa é reduzida e tudo segue para o chat, que decide
 * se mostra (a escolha é da pessoa, em Meu perfil).
 *
 * Só roda enquanto o chat pede: desligado em Meu perfil, nem existe.
 *
 * O registro diz só que o leitor ligou ou caiu — nunca o nome da música:
 * o arquivo de log não é lugar para o que a pessoa faz.
 */
let leitorDeMusica = null;
let querMusica = false;
let ultimaMusica = null;
let quedasDoLeitor = 0;
let religarLeitor = null;
const capaGuardada = { original: null, pequena: null };

function scriptDaMusica() {
  // Lido de dentro do pacote (o fs do Electron abre o .asar) e passado
  // codificado: o PowerShell sozinho não consegue abrir arquivo do .asar.
  const texto = fs.readFileSync(path.join(__dirname, 'musica-do-windows.ps1'), 'utf8');
  return Buffer.from(texto, 'utf16le').toString('base64');
}

/** A capa do Windows vem grande (até 1000px). O cartão usa 48px. */
function capaPequena(base64) {
  if (!base64) return null;
  if (capaGuardada.original === base64) return capaGuardada.pequena;
  let pequena = null;
  try {
    const imagem = nativeImage.createFromBuffer(Buffer.from(base64, 'base64'));
    if (!imagem.isEmpty()) {
      const jpeg = imagem.resize({ width: 128, height: 128, quality: 'good' }).toJPEG(75);
      const url = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
      // O mesmo limite do banco (Passo 88 do chat).
      if (url.length <= 40000) pequena = url;
    }
  } catch {
    pequena = null;
  }
  capaGuardada.original = base64;
  capaGuardada.pequena = pequena;
  return pequena;
}

function enviarMusica(musica) {
  ultimaMusica = musica;
  if (vista && !vista.webContents.isDestroyed()) vista.webContents.send('chat:musica', musica);
}

function ligarLeitorDeMusica() {
  if (!EH_WINDOWS || leitorDeMusica || !querMusica || saindo) return;
  let filho;
  try {
    filho = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', scriptDaMusica(),
    ], {
      windowsHide: true,
      // O leitor termina sozinho se este programa sumir sem avisar.
      env: { ...process.env, RCT_PAI: String(process.pid) },
    });
  } catch (erro) {
    registrar('música: o leitor não abriu', String(erro));
    return;
  }
  leitorDeMusica = filho;
  registrar('música: leitor ligado');

  let resto = '';
  filho.stdout.setEncoding('utf8');
  filho.stdout.on('data', (pedaco) => {
    resto += pedaco;
    let fim;
    while ((fim = resto.indexOf('\n')) >= 0) {
      const linha = resto.slice(0, fim).trim();
      resto = resto.slice(fim + 1);
      if (!linha) continue;
      quedasDoLeitor = 0;
      let lida = null;
      try {
        lida = JSON.parse(linha);
      } catch {
        continue;
      }
      enviarMusica(lida && lida.musica && lida.artista ? {
        musica: String(lida.musica),
        artista: String(lida.artista),
        tocando: Boolean(lida.tocando),
        capa: capaPequena(lida.capa),
      } : null);
    }
  });
  // Só o ruído de progresso do PowerShell: lido e jogado fora, para o
  // processo não travar com o cano cheio.
  filho.stderr.resume();
  filho.on('error', (erro) => registrar('música: erro no leitor', String(erro)));
  filho.on('exit', (codigo) => {
    if (leitorDeMusica === filho) leitorDeMusica = null;
    if (!querMusica || saindo) return;
    quedasDoLeitor += 1;
    registrar('música: o leitor caiu', `código ${codigo}`, `vez ${quedasDoLeitor}`);
    // Caiu cinco vezes seguidas sem dizer nada: algo neste Windows não deixa.
    // Para de tentar até o chat pedir de novo (ao recarregar, por exemplo).
    if (quedasDoLeitor >= 5) return;
    religarLeitor = setTimeout(() => {
      religarLeitor = null;
      ligarLeitorDeMusica();
    }, 5000 * quedasDoLeitor);
  });
}

function desligarLeitorDeMusica() {
  if (religarLeitor) clearTimeout(religarLeitor);
  religarLeitor = null;
  if (leitorDeMusica) {
    try {
      leitorDeMusica.kill();
    } catch {
      // já tinha saído
    }
    leitorDeMusica = null;
    registrar('música: leitor desligado');
  }
  ultimaMusica = null;
}

ipcMain.on('chat:vigiar-musica', (_e, sim) => {
  querMusica = EH_WINDOWS && Boolean(sim);
  if (!querMusica) {
    desligarLeitorDeMusica();
    return;
  }
  if (leitorDeMusica) {
    // A página recarregou com o leitor já rodando: conta de novo o que toca.
    enviarMusica(ultimaMusica);
    return;
  }
  quedasDoLeitor = 0;
  ligarLeitorDeMusica();
});

ipcMain.handle('chat:ler-preferencias', () => ({
  abrirComOComputador: app.getLoginItemSettings().openAtLogin,
  versao: app.getVersion(),
  sistema: EH_MAC ? 'mac' : 'windows',
  atualizacaoPronta,
}));

ipcMain.handle('chat:gravar-preferencias', (_e, preferencias) => {
  if (typeof preferencias?.abrirComOComputador === 'boolean') {
    app.setLoginItemSettings({
      openAtLogin: preferencias.abrirComOComputador,
      args: ['--escondido'],
    });
    registrar('abrir junto com o computador:', preferencias.abrirComOComputador ? 'ligado' : 'desligado');
    montarBandeja();
  }
  return { abrirComOComputador: app.getLoginItemSettings().openAtLogin };
});

ipcMain.handle('chat:reiniciar-para-atualizar', () => {
  if (!atualizacaoPronta) return false;
  reiniciarParaAtualizar(false);
  return true;
});

ipcMain.on('tela:tentar-de-novo', () => {
  esperasDaRede = 0;
  mostrarTela('abertura.html');
  carregarChat();
});

/* -------------------------------------------------------------------------- */
/*  Ligar pelo Rctdesk (link rctchat://)                                       */
/* -------------------------------------------------------------------------- */

/*
 * A TI, vendo a tela de alguém no Rctdesk, aperta "Ligar" ou "Vídeo". O
 * Rctdesk abre `rctchat://ligar?usuario=<id>` (ou `rctchat://video?...`), e
 * a chamada sai daqui, a mesma de sempre do chat, com a pessoa certa.
 *
 * O pedido fica guardado até o chat pegar: o programa pode estar fechado,
 * abrindo, ou a pessoa ainda entrando na conta. Vale por dois minutos —
 * passado isso, ligar do nada seria uma surpresa, não um pedido.
 */
const ID_DE_USUARIO = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALIDADE_DO_PEDIDO_MS = 2 * 60_000;
let chamadaPendente = null;

const linkDosArgumentos = (lista) => lista.find((a) => String(a).toLowerCase().startsWith('rctchat://'));

function receberLink(link) {
  let url;
  try {
    url = new URL(link);
  } catch {
    return;
  }
  const acao = (url.hostname || url.pathname.replace(/^\/+/, '')).replace(/\/+$/, '').toLowerCase();
  const usuario = url.searchParams.get('usuario') || '';
  if (!['ligar', 'video'].includes(acao) || !ID_DE_USUARIO.test(usuario)) return;
  chamadaPendente = { usuario: usuario.toLowerCase(), video: acao === 'video', em: Date.now() };
  registrar('link: pedido de chamada', acao);
  trazer();
  if (vista && !vista.webContents.isDestroyed()) vista.webContents.send('chat:pedido-de-chamada');
}

/*
 * O caminho de volta: o atalho "Suporte da TI" pede ajuda pelo Rctdesk
 * (`rctdesk://ajuda`, `rctdesk://ajuda?para=<id>`, `rctdesk://cancelar`).
 * A página não consegue abrir esse link sozinha — o `will-navigate` acima
 * barra tudo que não é http/https/mailto/tel, de propósito —, então pede
 * ao programa. Só estes três formatos passam.
 */
ipcMain.handle('chat:rctdesk', async (evento, acao, para) => {
  if (!vista || evento.sender !== vista.webContents) return false;
  if (!['ajuda', 'cancelar'].includes(acao)) return false;
  const destino = acao === 'ajuda' && ID_DE_USUARIO.test(String(para || '')) ? `?para=${String(para).toLowerCase()}` : '';
  try {
    await shell.openExternal(`rctdesk://${acao}${destino}`);
    registrar('rctdesk:', acao, destino ? '(para uma pessoa da TI)' : '');
    return true;
  } catch (erro) {
    registrar('rctdesk: não abriu', (erro && erro.message) || String(erro));
    return false;
  }
});

ipcMain.handle('chat:pegar-chamada', (evento) => {
  if (!vista || evento.sender !== vista.webContents) return null;
  const pedido = chamadaPendente;
  chamadaPendente = null;
  if (!pedido || Date.now() - pedido.em > VALIDADE_DO_PEDIDO_MS) return null;
  return { usuario: pedido.usuario, video: pedido.video };
});

// No Mac o link não vem na linha de comando: vem por este evento.
app.on('open-url', (evento, link) => {
  evento.preventDefault();
  if (app.isReady()) receberLink(link);
  else app.whenReady().then(() => receberLink(link));
});

app.on('second-instance', (_e, argv) => {
  const link = linkDosArgumentos(argv);
  if (link) receberLink(link);
  else trazer();
});
app.on('activate', trazer);
// Com bandeja, fechar a última janela não encerra o programa.
app.on('window-all-closed', () => {});
app.on('before-quit', () => { saindo = true; salvarEstado(); desligarLeitorDeMusica(); });

app.whenReady().then(() => {
  registrar('programa: abrindo', app.getVersion(), ...(COMECAR_ESCONDIDO ? ['(escondido)'] : []));
  epocaAtual = lerEpocaGuardada();
  prepararMenu();
  criarJanela();
  criarBandeja();
  iniciarAtualizacao();
  if (app.isPackaged) app.setAsDefaultProtocolClient('rctchat');
  ligarAbrirComOComputadorPorPadrao();
  const linkInicial = linkDosArgumentos(process.argv);
  if (linkInicial) receberLink(linkInicial);
  // Uma atualização acabou de recriar os atalhos com o ícone padrão? Põe o da
  // época de volta. Com folga, para não pesar na abertura do computador.
  setTimeout(() => trocarIconeDosAtalhos(epocaAtual), 15_000);
});

/*
 * "Abrir junto com o computador" vem ligado.
 *
 * Liga UMA vez só, na primeira abertura desta versão em diante (vale também
 * para quem já tinha o programa). Uma marca na pasta de dados lembra que o
 * padrão já foi aplicado: se a pessoa desligar depois, na bandeja ou nas
 * preferências, a escolha dela fica valendo e não é religada.
 *
 * Só no Windows: lá o programa abre escondido, direto na bandeja.
 */
function ligarAbrirComOComputadorPorPadrao() {
  if (!app.isPackaged || !EH_WINDOWS) return;
  const marca = path.join(app.getPath('userData'), 'abrir-com-o-computador.json');
  if (fs.existsSync(marca)) return;
  try {
    app.setLoginItemSettings({ openAtLogin: true, args: ['--escondido'] });
    fs.writeFileSync(marca, JSON.stringify({ padraoLigadoEm: new Date().toISOString() }));
    registrar('abrir junto com o computador: ligado por padrão');
    montarBandeja();
  } catch (erro) {
    registrar('abrir junto com o computador: não deu para ligar', String(erro));
  }
}

ipcMain.on('chat:epoca',(_e, epoca) => aplicarEpoca(String(epoca), 'pelo chat'));
