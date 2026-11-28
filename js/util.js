// Utilidades compartidas: crear elementos, guardar datos, sonidos, QR, etc.

export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

// Anillo de cuenta regresiva. `fg.style.strokeDashoffset` va de 0 (lleno) a 100 (vacío).
export function makeRing(cls = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('class', `ring ${cls}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  const circle = (c) => {
    const el = document.createElementNS(SVG_NS, 'circle');
    el.setAttribute('cx', '50');
    el.setAttribute('cy', '50');
    el.setAttribute('r', '45');
    el.setAttribute('pathLength', '100');
    el.setAttribute('class', c);
    return el;
  };
  const fg = circle('ring-fg');
  svg.append(circle('ring-bg'), fg);
  return { svg, fg };
}

// ---------- Guardado ----------

function makeStore(getStorage) {
  const key = (k) => `botonera.${k}`;
  return {
    get(k, fallback = null) {
      try {
        const v = getStorage().getItem(key(k));
        return v == null ? fallback : JSON.parse(v);
      } catch {
        return fallback;
      }
    },
    set(k, v) {
      try { getStorage().setItem(key(k), JSON.stringify(v)); } catch { /* sin espacio o bloqueado */ }
    },
    del(k) {
      try { getStorage().removeItem(key(k)); } catch { /* nada */ }
    },
  };
}
export const local = makeStore(() => localStorage);
export const session = makeStore(() => sessionStorage);

// ---------- Códigos ----------

// Sin I, L, O, 0 ni 1 para que no se confundan al dictarlos.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function randomFrom(alphabet, len) {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export const randomCode = () => randomFrom(CODE_ALPHABET, 4);
export const randomId = () => randomFrom('abcdefghijklmnopqrstuvwxyz0123456789', 16);

export function normalizeCode(v) {
  return String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

export function joinUrl(code) {
  const base = location.href.split('#')[0].replace(/index\.html$/, '');
  return `${base}#/sala/${code}`;
}

export function displayHost() {
  return (location.host + location.pathname).replace(/index\.html$/, '').replace(/\/$/, '');
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function fmtSecs(ms) {
  return (ms / 1000).toLocaleString('es', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Puntaje con signo menos tipográfico (−5 en vez de -5).
export function fmtScore(n) {
  return n < 0 ? `−${-n}` : String(n);
}

export function signed(n) {
  return n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0';
}

// ---------- QR ----------

export function qrSvg(text) {
  if (typeof window.qrcode !== 'function') return null;
  const qr = window.qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
}

// ---------- Pantalla encendida ----------

let wakeLock = null;
let wakeWanted = false;

async function acquireWakeLock() {
  if (!wakeWanted || wakeLock || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch { /* el navegador no lo permite */ }
}
document.addEventListener('visibilitychange', acquireWakeLock);

export const screenAwake = {
  on() { wakeWanted = true; acquireWakeLock(); },
  off() {
    wakeWanted = false;
    wakeLock?.release().catch(() => {});
    wakeLock = null;
  },
};

// ---------- Sonidos y vibración ----------

let audio = null;

// Los navegadores solo permiten sonido después de un toque del usuario.
export function unlockAudio() {
  try {
    if (!audio) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      audio = new Ctx();
    }
    if (audio.state === 'suspended') audio.resume();
  } catch { /* sin sonido */ }
}

function tone(freq, dur, { type = 'sine', vol = 0.2, at = 0, to = null } = {}) {
  if (!audio || audio.state !== 'running') return;
  const t0 = audio.currentTime + at;
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  if (to) osc.frequency.exponentialRampToValueAtTime(to, t0 + dur);
  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.exponentialRampToValueAtTime(vol, t0 + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(gain);
  gain.connect(audio.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.05);
}

export const sfx = {
  armed: () => tone(880, 0.12, { vol: 0.15 }),
  buzz: () => { tone(160, 0.4, { type: 'square', vol: 0.12 }); tone(240, 0.4, { type: 'sawtooth', vol: 0.06 }); },
  tick: () => tone(1050, 0.06, { vol: 0.12 }),
  timeUp: () => { tone(330, 0.45, { type: 'square', vol: 0.12 }); tone(220, 0.6, { type: 'square', vol: 0.1, at: 0.18 }); },
  right: () => { tone(660, 0.15, { vol: 0.2 }); tone(990, 0.3, { vol: 0.2, at: 0.12 }); },
  wrong: () => { tone(300, 0.2, { type: 'triangle', vol: 0.25 }); tone(190, 0.35, { type: 'triangle', vol: 0.25, at: 0.18 }); },
};

export function vibrate(pattern) {
  // El navegador solo permite vibrar después de que la persona tocó la pantalla.
  if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
  try { navigator.vibrate?.(pattern); } catch { /* iPhone no vibra desde la web */ }
}

// ---------- Ventanas y avisos ----------

// Abre una hoja desde abajo. `build(close)` devuelve el contenido.
export function openSheet(title, build) {
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const close = () => {
    backdrop.remove();
    removeEventListener('keydown', onKey);
  };
  const sheet = h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div', { class: 'sheet-head' },
      h('h2', {}, title),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Cerrar', onclick: () => close() }, '✕')),
    build(close));
  const backdrop = h('div', { class: 'sheet-backdrop', onclick: (e) => { if (e.target === backdrop) close(); } }, sheet);
  document.body.append(backdrop);
  addEventListener('keydown', onKey);
  return close;
}

export function toast(message) {
  const el = h('div', { class: 'toast', role: 'status' }, message);
  document.body.append(el);
  setTimeout(() => el.remove(), 2600);
}

// Selector numérico con botones − y +.
export function stepper({ value, min, max, step = 1, suffix = '', label = '', onChange = null }) {
  const clampV = (v) => Math.min(max, Math.max(min, Math.round(Number(v) || 0)));
  const input = h('input', { type: 'number', inputmode: 'numeric', min, max, value: clampV(value), 'aria-label': label });
  const set = (v) => {
    input.value = clampV(v);
    onChange?.(clampV(v));
  };
  const btn = (d, text, aria) => h('button', {
    type: 'button', class: 'step-btn', 'aria-label': aria, onclick: () => set(clampV(input.value) + d),
  }, text);
  input.addEventListener('change', () => set(input.value));
  const el = h('div', { class: 'stepper' },
    btn(-step, '−', `Restar ${step}`),
    h('label', { class: 'step-val' }, input, suffix && h('span', { class: 'step-suffix' }, suffix)),
    btn(step, '+', `Sumar ${step}`));
  return { el, get: () => clampV(input.value) };
}
