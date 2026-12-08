// Roda só nas telas do próprio programa (abertura e erro), nunca no chat.
// A ponte do chat com o programa — número no ícone, avisos nativos — é outra
// e entra no passo seguinte.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rct', {
  tentarDeNovo: () => ipcRenderer.send('tela:tentar-de-novo'),
});
