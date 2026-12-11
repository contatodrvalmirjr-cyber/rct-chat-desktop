// A ponte entre o RCT Chat e o programa.
//
// O RCT Ninas precisa espiar as Ninas de fora: o preload dele percorre o texto
// da página procurando "N aguardando" para acender a bolinha, porque ele não é
// dono daqueles sistemas. Aqui somos donos dos dois lados, então nada de
// adivinhar pelo HTML — o chat fala, o programa escuta.
//
// Tudo o que entra aqui tem de ter desvio do outro lado: no navegador
// `window.rct` não existe, e o chat precisa continuar funcionando igual.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rct', {
  /** O chat usa isto para esconder o que só faz sentido no navegador. */
  ehAplicativo: true,

  /** Quantas não lidas no ícone da barra de tarefas e do Dock. Zero apaga. */
  emblema: (total) => ipcRenderer.send('chat:emblema', Number(total) || 0),

  /**
   * Um aviso do sistema, igual ao de qualquer programa.
   *
   * No navegador isso dependia de Web Push: servidor, cota, inscrição, e uma
   * tabela de falhas que passou de nove mil linhas. Aqui o programa está
   * aberto — o aviso é local, imediato e não pode falhar por cota.
   */
  avisar: (aviso) => ipcRenderer.send('chat:avisar', {
    titulo: String(aviso?.titulo ?? 'RCT Chat'),
    corpo: String(aviso?.corpo ?? ''),
    alvo: aviso?.alvo ? String(aviso.alvo) : null,
    silencioso: Boolean(aviso?.silencioso),
  }),

  /** Clicar no aviso traz a janela e abre a conversa certa. */
  aoAbrirConversa: (callback) => {
    const ouvir = (_e, alvo) => {
      try {
        callback(alvo);
      } catch {
        // o chat que trate os próprios erros; aqui não há o que fazer
      }
    };
    ipcRenderer.on('chat:abrir', ouvir);
    // Devolve como se desinscrever: sem isto, cada montagem do componente
    // deixaria mais um ouvinte pendurado, e um clique no aviso abriria a
    // conversa tantas vezes quantas o chat tivesse sido remontado.
    return () => ipcRenderer.removeListener('chat:abrir', ouvir);
  },

  /**
   * O computador acabou de acordar.
   *
   * Dormir mata o soquete do tempo real sem avisar a página: ela continua
   * achando que está conectada. Quem sabe que a máquina acordou é o programa,
   * então é ele quem conta.
   */
  aoAcordar: (callback) => {
    const ouvir = () => {
      try {
        callback();
      } catch {
        // idem
      }
    };
    ipcRenderer.on('chat:acordou', ouvir);
    return () => ipcRenderer.removeListener('chat:acordou', ouvir);
  },

  /**
   * A TI pediu, pelo Rctdesk, uma chamada com alguém ("Ligar" ou "Vídeo").
   *
   * O callback recebe `{ usuario, video }` — o id da conta com quem ligar e
   * se já abre com a câmera. O chat acha (ou cria) a conversa com a pessoa
   * e inicia a chamada de sempre. Ao se inscrever, entrega na hora um pedido
   * que tenha chegado antes de o chat estar pronto.
   */
  aoPedirChamada: (callback) => {
    const entregar = async () => {
      const pedido = await ipcRenderer.invoke('chat:pegar-chamada');
      if (!pedido) return;
      try {
        callback(pedido);
      } catch {
        // idem
      }
    };
    const ouvir = () => void entregar();
    ipcRenderer.on('chat:pedido-de-chamada', ouvir);
    void entregar();
    return () => ipcRenderer.removeListener('chat:pedido-de-chamada', ouvir);
  },

  /**
   * O atalho "Suporte da TI": pede ajuda pelo Rctdesk instalado no PC.
   * `para` é o id de uma pessoa da TI (só ela é avisada) ou nada (a TI
   * toda). Devolve false se o Rctdesk não abriu.
   */
  pedirSuporte: (para) => ipcRenderer.invoke('chat:rctdesk', 'ajuda', para ? String(para) : null),
  cancelarSuporte: () => ipcRenderer.invoke('chat:rctdesk', 'cancelar', null),

  /** As preferências do programa aparecem DENTRO do chat, não num menu à parte. */
  lerPreferencias: () => ipcRenderer.invoke('chat:ler-preferencias'),
  gravarPreferencias: (p) => ipcRenderer.invoke('chat:gravar-preferencias', p),

  /**
   * O chat avisando que tem chamada em andamento.
   *
   * É isto que impede a troca automática de versão de arrancar alguém de
   * uma reunião. O programa até consegue adivinhar pelo som que a página
   * emite, mas numa chamada em que ninguém fala no momento não sai som
   * nenhum — e a adivinhação erraria justo na hora mais cara.
   */
  ocupado: (sim) => ipcRenderer.send('chat:ocupado', Boolean(sim)),

  /** Fecha, instala a versão baixada e volta. Só vale se houver uma pronta. */
  reiniciarParaAtualizar: () => ipcRenderer.invoke('chat:reiniciar-para-atualizar'),

  /**
   * A época do tema ('normal' | 'natal' | 'novo' | 'carnaval'): o programa
   * troca o ícone da janela, da bandeja e dos atalhos para combinar.
   */
  epoca: (epoca) => ipcRenderer.send('chat:epoca', String(epoca)),

  /**
   * "Ouvindo agora": a música do Spotify, que o programa lê do Windows.
   *
   * Só no Windows por enquanto — no Mac a Apple fechou essa central para
   * outros programas. O chat liga a leitura (`vigiarMusica(true)`), e a cada
   * mudança recebe `{ musica, artista, capa, tocando }`, ou `null` quando o
   * Spotify não está aberto. Desligar para o leitor de vez.
   */
  musicaDisponivel: process.platform === 'win32',
  vigiarMusica: (sim) => ipcRenderer.send('chat:vigiar-musica', Boolean(sim)),
  aoMudarMusica: (callback) => {
    const ouvir = (_e, musica) => {
      try {
        callback(musica);
      } catch {
        // idem
      }
    };
    ipcRenderer.on('chat:musica', ouvir);
    return () => ipcRenderer.removeListener('chat:musica', ouvir);
  },
});
