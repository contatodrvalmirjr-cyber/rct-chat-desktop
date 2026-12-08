// Reassina o programa do Mac depois que o electron-builder o assina.
//
// Existe por causa de um defeito conhecido: a partir do electron-builder
// 26.0.13, programas gerados com assinatura ad-hoc (`identity: "-"`, que é a
// gratuita) PERDEM acesso à câmera e ao microfone. Para um chat com chamada de
// voz isso é quebrar o principal.
//
// A correção é reassinar em profundidade antes de o .dmg ser montado — por
// isso aqui, no gancho `afterSign`, e não num passo solto do fluxo: depois que
// o .dmg existe, mexer no .app lá dentro não adianta mais.
//
// Referência: electron-userland/electron-builder#9529
const { execFileSync } = require('child_process');
const path = require('path');

exports.default = async function reassinar(contexto) {
  if (contexto.electronPlatformName !== 'darwin') return;
  const programa = path.join(
    contexto.appOutDir,
    `${contexto.packager.appInfo.productFilename}.app`,
  );
  console.log(`Reassinando em profundidade: ${programa}`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', programa], { stdio: 'inherit' });
};
