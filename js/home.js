// Pantalla de inicio.

import { h, local } from './util.js';
import { installPrompt } from './app.js';

const isStandalone = () =>
  matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export function mountHome(root) {
  const saved = local.get('host');
  const hasSaved = Boolean(saved?.code);

  let install = null;
  if (!isStandalone()) {
    const prompt = installPrompt();
    if (prompt) {
      install = h('button', {
        class: 'btn btn-ghost', type: 'button',
        onclick: async () => {
          prompt.prompt();
          await prompt.userChoice.catch(() => {});
          install.remove();
        },
      }, '⬇ Instalar como app');
    } else if (isIos()) {
      install = h('p', { class: 'hint' }, 'Para tenerla como app: tocá Compartir y después «Agregar a inicio».');
    }
  }

  root.replaceChildren(h('div', { class: 'screen home' },
    h('div', { class: 'hero' },
      h('div', { class: 'logo', 'aria-hidden': 'true' }),
      h('h1', {}, 'Botonera'),
      h('p', { class: 'muted' }, 'Pulsadores para juegos de preguntas en grupo')),
    h('div', { class: 'actions' },
      hasSaved && h('a', { class: 'btn btn-go', href: '#/admin' }, `Continuar sala ${saved.code}`),
      h('a', { class: hasSaved ? 'btn btn-secondary' : 'btn btn-go', href: '#/admin/nueva' }, hasSaved ? 'Crear sala nueva' : 'Crear sala'),
      h('a', { class: 'btn btn-secondary', href: '#/sala' }, 'Unirme a una sala'),
      install),
    h('p', { class: 'foot muted' },
      'Todos necesitan internet (WiFi o datos). Si están en el mismo WiFi, la conexión es más rápida.')));
}
