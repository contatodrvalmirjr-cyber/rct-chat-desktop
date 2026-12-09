const {
  app, BrowserWindow, WebContentsView, ipcMain, shell, Menu, Tray,
  nativeImage, session, dialog, net, Notification,
} = require('electron');
const path = require('path');
const fs = require('fs');
const { autoUpdater } = require('electron-updater');

const ENDERECO = 'https://rct-chat.lovable.app/app';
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

app.setName('RCT Chat');
// O de teste usa outro id, para não se misturar na barra de tarefas com o
// programa instalado.
if (EH_WINDOWS) app.setAppUserModelId(app.isPackaged ? 'br.com.rct.chat' : 'br.com.rct.chat.teste');

if (!app.requestSingleInstanceLock()) app.quit();

let janela = null;
let vista = null;
let bandeja = null;
let saindo = false;
let tentandoDeNovo = null;

function registrar(...partes) {
  if (process.env.RCT_DEBUG) console.log(new Date().toISOString(), ...partes);
}

const icone = () => nativeImage.createFromPath(path.join(__dirname, 'icone.png'));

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

function salvarEstado() {
  if (!janela || janela.isDestroyed()) return;
  try {
    fs.writeFileSync(caminhoEstado(), JSON.stringify({
      maximizada: janela.isMaximized(),
      limites: janela.isMaximized() ? lerEstado().limites : janela.getBounds(),
    }));
  } catch {
    // não é grave: só perde o tamanho da janela
  }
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

  return sessao;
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
    if (params.isEditable || params.selectionText) {
      if (params.isEditable) itens.push({ role: 'cut', label: 'Recortar', enabled: params.editFlags.canCut });
      itens.push({ role: 'copy', label: 'Copiar', enabled: params.editFlags.canCopy });
      if (params.isEditable) itens.push({ role: 'paste', label: 'Colar', enabled: params.editFlags.canPaste });
      itens.push({ type: 'separator' });
      itens.push({ role: 'selectAll', label: 'Selecionar tudo' });
    }
    if (params.linkURL) {
      if (itens.length) itens.push({ type: 'separator' });
      itens.push({ label: 'Copiar o endereço do link', click: () => require('electron').clipboard.writeText(params.linkURL) });
    }
    // Nada de "Recarregar" nem "Inspecionar elemento": são eles que entregam
    // que por baixo existe um navegador.
    if (itens.length) Menu.buildFromTemplate(itens).popup({ window: janela });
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
      esconder();
      return;
    }
    // Zoom, como em qualquer programa.
    if (comando && ['+', '=', '-', '_', '0'].includes(tecla)) {
      evento.preventDefault();
      const atual = wc.getZoomLevel();
      if (tecla === '0') wc.setZoomLevel(0);
      else if (tecla === '-' || tecla === '_') wc.setZoomLevel(Math.max(atual - 0.5, -3));
      else wc.setZoomLevel(Math.min(atual + 0.5, 4));
    }
  });
}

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
  vista.setVisible(true);
  posicionar();
}

function mostrarTela(arquivo) {
  if (!vista || !janela || janela.isDestroyed()) return;
  vista.setVisible(false);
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
 * rede corporativa), e ficar presto na tela de abertura por causa disso seria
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
    registrar('rede: ainda não subiu, esperando', esperasDaRede);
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
  janela = new BrowserWindow({
    ...(estado.limites || { width: 1280, height: 820 }),
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: FUNDO,
    icon: icone(),
    title: 'RCT Chat',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload-telas.js'),
      contextIsolation: true,
      sandbox: true,
    },
  });
  if (estado.maximizada) janela.maximize();

  // A tela de abertura é desenhada pela PRÓPRIA janela, antes de o chat
  // existir. É ela que elimina o lampejo branco.
  janela.webContents.loadFile(path.join(__dirname, 'abertura.html'));
  janela.once('ready-to-show', () => janela.show());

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

  // Link que sairia do chat abre no navegador do sistema, e a janela fica
  // onde estava.
  wc.on('will-navigate', (evento, url) => {
    try {
      if (new URL(url).origin !== ORIGEM) {
        evento.preventDefault();
        shell.openExternal(url);
      }
    } catch {
      evento.preventDefault();
    }
  });

  wc.on('did-finish-load', () => {
    registrar('chat: carregado');
    mostrarChat();
  });

  wc.on('did-fail-load', (_e, codigo, descricao, url, principal) => {
    // -3 é "cancelado", que acontece em navegação interna e não é falha.
    if (!principal || codigo === -3) return;
    registrar('chat: falhou', codigo, descricao, url);
    mostrarTela('erro.html');
    tentarDeNovoMaisTarde();
  });

  wc.on('render-process-gone', () => {
    registrar('chat: o processo caiu');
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
/*  Bandeja                                                                    */
/* -------------------------------------------------------------------------- */

function criarBandeja() {
  const pequeno = icone().resize({ width: EH_MAC ? 18 : 32, height: EH_MAC ? 18 : 32 });
  if (EH_MAC) pequeno.setTemplateImage(true);
  bandeja = new Tray(pequeno);
  bandeja.setToolTip('RCT Chat');
  bandeja.setContextMenu(Menu.buildFromTemplate([
    { label: 'Abrir o RCT Chat', click: trazer },
    { type: 'separator' },
    {
      label: 'Abrir junto com o computador',
      type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => app.setLoginItemSettings({
        openAtLogin: item.checked,
        args: ['--escondido'],
      }),
    },
    { type: 'separator' },
    { label: 'Encerrar', click: () => { saindo = true; app.quit(); } },
  ]));
  bandeja.on('click', trazer);
  bandeja.on('double-click', trazer);
}

/* -------------------------------------------------------------------------- */
/*  Atualização do programa                                                    */
/* -------------------------------------------------------------------------- */

function iniciarAtualizacao() {
  if (!app.isPackaged) return;

  if (EH_MAC) {
    // Sem assinatura da Apple o programa não se troca sozinho. Então ele
    // confere a última versão publicada e avisa.
    const conferir = async () => {
      try {
        const resposta = await net.fetch(
          `https://api.github.com/repos/${REPO_INSTALADORES}/releases/latest`,
          { headers: { Accept: 'application/vnd.github+json' } },
        );
        if (!resposta.ok) return;
        const info = await resposta.json();
        const nova = String(info.tag_name || '').replace(/^v/, '');
        if (!nova || !maior(nova, app.getVersion())) return;
        const dmg = (info.assets || []).find((a) => a.name.endsWith('.dmg'));
        if (!dmg) return;
        const escolha = await dialog.showMessageBox(janela, {
          type: 'info',
          title: 'RCT Chat',
          message: `A versão ${nova} está disponível.`,
          detail: 'Baixe e abra o arquivo para atualizar. As conversas não são afetadas.',
          buttons: ['Baixar agora', 'Depois'],
          defaultId: 0,
          cancelId: 1,
        });
        if (escolha.response === 0) shell.openExternal(dmg.browser_download_url);
      } catch (erro) {
        registrar('atualização (Mac): falhou', erro && erro.message);
      }
    };
    setTimeout(conferir, 30_000);
    setInterval(conferir, INTERVALO_ATUALIZACAO_MS);
    return;
  }

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('error', (erro) => registrar('atualização: erro', erro && erro.message));
  autoUpdater.on('update-downloaded', (info) => registrar('atualização: pronta', info.version));
  const verificar = () => autoUpdater.checkForUpdates().catch((erro) => {
    registrar('atualização: falhou', erro && erro.message);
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

/* -------------------------------------------------------------------------- */
/*  A ponte com o chat                                                         */
/* -------------------------------------------------------------------------- */

let naoLidas = 0;

function aplicarEmblema() {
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
    // A marca sobreposta no ícone da barra de tarefas. Sem número — desenhar
    // dígito aqui exigiria uma tela de desenho; o ponto diz "tem coisa nova",
    // e o número está no título e dentro do chat.
    janela.setOverlayIcon(naoLidas > 0 ? icone().resize({ width: 16, height: 16 }) : null,
      naoLidas > 0 ? `${naoLidas} não lidas` : '');
  }
  if (bandeja) bandeja.setToolTip(naoLidas > 0 ? `RCT Chat — ${naoLidas} não lidas` : 'RCT Chat');
}

ipcMain.on('chat:emblema', (_e, total) => {
  naoLidas = Math.max(0, Number(total) || 0);
  aplicarEmblema();
});

ipcMain.on('chat:avisar', (_e, aviso) => {
  if (!Notification.isSupported()) return;
  // Janela em foco não precisa de aviso do sistema: a mensagem já está na
  // tela da pessoa.
  if (janela && !janela.isDestroyed() && janela.isFocused() && janela.isVisible()) return;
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
});

ipcMain.handle('chat:ler-preferencias', () => ({
  abrirComOComputador: app.getLoginItemSettings().openAtLogin,
  versao: app.getVersion(),
  sistema: EH_MAC ? 'mac' : 'windows',
}));

ipcMain.handle('chat:gravar-preferencias', (_e, preferencias) => {
  if (typeof preferencias?.abrirComOComputador === 'boolean') {
    app.setLoginItemSettings({
      openAtLogin: preferencias.abrirComOComputador,
      args: ['--escondido'],
    });
  }
  return { abrirComOComputador: app.getLoginItemSettings().openAtLogin };
});

ipcMain.on('tela:tentar-de-novo', () => {
  mostrarTela('abertura.html');
  carregarChat();
});

app.on('second-instance', trazer);
app.on('activate', trazer);
// Com bandeja, fechar a última janela não encerra o programa.
app.on('window-all-closed', () => {});
app.on('before-quit', () => { saindo = true; salvarEstado(); });

app.whenReady().then(() => {
  prepararMenu();
  criarJanela();
  criarBandeja();
  iniciarAtualizacao();
  // Iniciado junto com o computador: começa na bandeja, sem roubar a tela.
  if (process.argv.includes('--escondido')) esconder();
});
