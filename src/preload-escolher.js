// Roda só na janelinha de escolher a tela a compartilhar.
//
// Ela não carrega nada da internet: a lista de telas e janelas vem pronta do
// processo principal, já com as miniaturas em imagem. Daqui só sai o id do
// que a pessoa apontou — ou nada, se ela desistir.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('escolha', {
  aoReceber: (callback) => {
    ipcRenderer.on('tela:fontes', (_e, fontes) => {
      try {
        callback(fontes);
      } catch {
        // a tela que trate os próprios erros
      }
    });
  },
  escolher: (id) => ipcRenderer.send('tela:escolhida', id ? String(id) : null),
  cancelar: () => ipcRenderer.send('tela:escolhida', null),
});
