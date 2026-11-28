// Punto de entrada: elige la pantalla según la dirección (#/admin, #/sala/ABCD...).

import { h } from './util.js';

let deferredInstall = null;
addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstall = e;
});
addEventListener('appinstalled', () => { deferredInstall = null; });
export const installPrompt = () => deferredInstall;

const root = document.getElementById('app');
let unmount = null;
let routeSeq = 0;

async function route() {
  const seq = ++routeSeq;
  unmount?.();
  unmount = null;
  document.querySelectorAll('.sheet-backdrop, .flash, .toast').forEach((n) => n.remove());

  const [page = '', arg = ''] = location.hash.replace(/^#\/?/, '').split('/');
  const needsNet = page === 'admin' || page === 'sala';
  if (needsNet && typeof window.Peer !== 'function') {
    root.replaceChildren(h('div', { class: 'screen' }, h('div', { class: 'stage-error' },
      h('p', { class: 'big' }, 'Sin conexión'),
      h('p', { class: 'muted' }, 'No se pudo cargar lo necesario para conectar los celulares. Revisá que tengas internet y recargá.'),
      h('button', { class: 'btn btn-go', type: 'button', onclick: () => location.reload() }, 'Recargar'))));
    return;
  }

  // Se cargan bajo demanda para que el inicio abra rápido.
  let mount;
  if (page === 'admin') {
    const { mountAdmin } = await import('./admin.js');
    mount = () => mountAdmin(root, arg);
  } else if (page === 'sala') {
    const { mountPlayer } = await import('./player.js');
    mount = () => mountPlayer(root, { code: arg });
  } else {
    const { mountHome } = await import('./home.js');
    mount = () => mountHome(root);
  }
  if (seq !== routeSeq) return; // hubo otra navegación mientras cargaba
  unmount = mount() ?? null;
}

addEventListener('hashchange', route);
route();

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
