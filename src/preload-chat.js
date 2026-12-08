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
    ipcRenderer.on('chat:abrir', (_e, alvo) => {
      try {
        callback(alvo);
      } catch {
        // o chat que trate os próprios erros; aqui não há o que fazer
      }
    });
  },

  /** As preferências do programa aparecem DENTRO do chat, não num menu à parte. */
  lerPreferencias: () => ipcRenderer.invoke('chat:ler-preferencias'),
  gravarPreferencias: (p) => ipcRenderer.invoke('chat:gravar-preferencias', p),
});
