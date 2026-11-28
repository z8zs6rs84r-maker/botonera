// Pantalla del jugador: se une a la sala y muestra el botón.

import {
  h, local, session, randomId, normalizeCode, screenAwake, sfx, unlockAudio,
  vibrate, makeRing, signed, fmtScore, toast,
} from './util.js';
import { cleanName } from './game.js';
import { ClientNet, PROTOCOL } from './net.js';

const FALSE_START_MS = 1000; // castigo por tocar antes de que se prenda el botón
const WATCHDOG_MS = 7000;    // sin noticias del admin en este tiempo = conexión caída

export function mountPlayer(root, { code = '' } = {}) {
  let stop = null;

  function showJoin(codeValue, error = '') {
    stop?.();
    stop = null;
    const codeIn = h('input', {
      class: 'input input-code', value: normalizeCode(codeValue), maxlength: 6, placeholder: 'ABCD',
      autocapitalize: 'characters', autocomplete: 'off', autocorrect: 'off', spellcheck: 'false',
      'aria-label': 'Código de sala',
      oninput: () => { codeIn.value = normalizeCode(codeIn.value); },
    });
    const nameIn = h('input', {
      class: 'input', value: local.get('name', ''), maxlength: 20, placeholder: 'Ej: Sofi',
      autocomplete: 'nickname', 'aria-label': 'Tu nombre',
    });
    const err = h('p', { class: 'error', role: 'alert' }, error);
    const form = h('form', {
      class: 'form',
      onsubmit: (e) => {
        e.preventDefault();
        const c = normalizeCode(codeIn.value);
        const name = cleanName(nameIn.value);
        if (c.length < 4) { err.textContent = 'Escribí el código de 4 letras que muestra el administrador.'; codeIn.focus(); return; }
        if (!name) { err.textContent = 'Escribí tu nombre.'; nameIn.focus(); return; }
        local.set('name', name);
        unlockAudio();
        screenAwake.on();
        history.replaceState(null, '', `#/sala/${c}`);
        stop = playGame(root, c, name, (msg) => showJoin(c, msg));
      },
    },
    h('div', { class: 'form-fields' },
      h('div', { class: 'field' }, h('span', { class: 'label' }, 'Código de sala'), codeIn),
      h('div', { class: 'field' }, h('span', { class: 'label' }, 'Tu nombre'), nameIn)),
    err,
    h('button', { class: 'btn btn-go', type: 'submit' }, 'Unirme'));

    root.replaceChildren(h('div', { class: 'screen join' },
      h('a', { class: 'back', href: '#/' }, '← Volver'),
      h('h1', {}, 'Unirme a una sala'),
      form));
  }

  showJoin(code);
  return () => stop?.();
}

function eventTime(e) {
  const now = performance.now();
  const ts = e?.timeStamp;
  // timeStamp usa el mismo reloj que performance.now() en navegadores actuales.
  return Number.isFinite(ts) && ts > 0 && ts <= now + 5 && now - ts < 1000 ? ts : now;
}

function playGame(root, code, name, onFail) {
  let pid = session.get('pid');
  if (!pid) { pid = randomId(); session.set('pid', pid); }

  let net = null;
  let connState = 'connecting';
  let everConnected = false;
  let hostMissing = false;
  let ended = false;
  let disposed = false;
  let attempts = 0;
  let retryTimer = null;
  let lastMsgAt = 0;

  let st = null;           // último estado recibido del admin
  let myName = name;
  let armedRound = -1;     // última ronda que avisamos con sonido
  let pressedRound = -1;
  let falseStartUntil = 0;
  let falseTimer = null;
  let deadline = 0;        // fin del tiempo para responder (reloj de este celular)
  let pressDeadline = 0;   // fin del tiempo para tocar (reloj de este celular)
  let turnSeen = -1;
  let lastResultSeq = null;
  let summarySeq = null;
  let lastBtn = 'off';
  let showTable = false;
  let raf = 0;

  // ---------- Pantalla ----------

  const roomEl = h('div', { class: 'room-name' });
  const nameEl = h('div', { class: 'me-name' });
  const scoreEl = h('div', { class: 'score-pill' });
  const roundEl = h('div', { class: 'round-pill' });
  const label = h('span', { class: 'buzzer-label' });
  const ring = makeRing();
  const buzzer = h('button', {
    class: 'buzzer', type: 'button', 'data-state': 'off', 'aria-label': 'Pulsador',
    onpointerdown: onPress,
    oncontextmenu: (e) => e.preventDefault(),
  }, label);
  const statusEl = h('p', { class: 'buzz-status', 'aria-live': 'polite' });
  const posBtn = h('button', { class: 'pos-btn', type: 'button', onclick: () => { showTable = !showTable; render(); } });
  const tableEl = h('ol', { class: 'board mini' });
  const banner = h('div', { class: 'banner', role: 'status' });
  const screen = h('div', { class: 'screen player' },
    banner,
    h('header', { class: 'me-bar' }, h('div', { class: 'me-info' }, roomEl, nameEl), scoreEl),
    roundEl,
    h('div', { class: 'buzzer-wrap' }, buzzer),
    statusEl,
    posBtn,
    tableEl);
  root.replaceChildren(screen);

  // ---------- Estado del botón ----------

  // Lugar en la fila contando a quien responde como 1°. 0 si no estoy en la fila.
  function queuePos() {
    const i = st?.queue?.findIndex((q) => q.pid === pid) ?? -1;
    return i >= 0 ? i + 2 : 0;
  }

  // Ya respondí en esta ronda (y no soy quien responde ahora).
  function alreadyAnswered() {
    return (st?.phase === 'answering' || st?.phase === 'judging')
      && st.excluded.includes(pid) && st.winner?.pid !== pid;
  }

  function queuedState(pos) {
    const w = st.winner?.name ?? '…';
    return { s: 'queued', label: `${pos}°`, sub: pos === 2 ? `Sos el próximo si ${w} se equivoca` : `Estás ${pos}° en la fila` };
  }

  function buttonState() {
    if (!st || connState !== 'online') {
      return { s: 'off', label: '', sub: everConnected ? (hostMissing ? 'Esperando al administrador…' : 'Reconectando…') : 'Conectando…' };
    }
    const now = performance.now();
    const w = st.winner;
    const pos = queuePos();
    const blocked = now < falseStartUntil;
    switch (st.phase) {
      case 'armed':
        if (pressedRound === st.round || pos) return { s: 'pressed', label: '¡Listo!', sub: 'Viendo quién tocó primero…' };
        if (now >= pressDeadline) return { s: 'off', label: '', sub: 'Se terminó el tiempo para tocar' };
        if (blocked) return { s: 'off', label: '', sub: '¡Te adelantaste! Esperá un segundo…' };
        return { s: 'armed', label: '¡YA!', sub: '¡Tocá el botón!' };
      case 'answering':
        if (w?.pid === pid) return { s: 'won', label: '', sub: '¡Te toca responder!' };
        if (alreadyAnswered()) return { s: 'off', label: '', sub: `Ya respondiste · ahora responde ${w?.name ?? '…'}` };
        if (pos) return queuedState(pos);
        if (pressedRound === st.round) return { s: 'pressed', label: '¡Listo!', sub: 'Anotándote en la fila…' };
        if (blocked) return { s: 'off', label: '', sub: '¡Te adelantaste! Esperá un segundo…' };
        return { s: 'armed', calm: true, label: 'FILA', sub: `Responde ${w?.name ?? '…'} · tocá para anotarte en la fila` };
      case 'judging':
        if (w?.pid === pid) return { s: 'won', label: '', sub: 'El administrador está puntuando…' };
        if (pos) return queuedState(pos);
        return { s: 'off', label: '', sub: `${w?.name ?? 'Alguien'} terminó de responder` };
      default:
        return { s: 'off', label: '', sub: 'Esperá a que empiece la ronda' };
    }
  }

  function onPress(e) {
    e.preventDefault();
    unlockAudio();
    screenAwake.on();
    const t = eventTime(e);
    const b = buttonState();
    if (b.s === 'armed') {
      pressedRound = st.round;
      // Se manda el momento exacto del toque según el reloj de este celular;
      // el admin lo pasa a su reloj para comparar quién tocó primero.
      net?.send({ t: 'buzz', round: st.round, at: t });
      vibrate(30);
      render();
    } else if (b.s === 'off' && connState === 'online' && st && !alreadyAnswered()) {
      // Tocar cuando no se puede bloquea el botón un segundo: así no sirve tocar sin parar.
      falseStartUntil = performance.now() + FALSE_START_MS;
      clearTimeout(falseTimer);
      falseTimer = setTimeout(render, FALSE_START_MS + 20);
      buzzer.classList.remove('shake');
      void buzzer.offsetWidth;
      buzzer.classList.add('shake');
    }
  }

  const onKey = (e) => {
    if ((e.key === ' ' || e.key === 'Enter') && !e.repeat && document.activeElement?.tagName !== 'INPUT') {
      onPress(e);
    }
  };
  addEventListener('keydown', onKey);

  // ---------- Dibujo ----------

  function render() {
    if (disposed || ended) return;
    const me = st?.players.find((p) => p.pid === pid);
    roomEl.textContent = st?.room || `Sala ${code}`;
    nameEl.textContent = myName;
    scoreEl.textContent = me ? `${fmtScore(me.score)} pts` : '—';
    roundEl.hidden = !st || st.phase === 'idle';
    roundEl.textContent = st ? `Ronda ${st.round} · vale ${st.roundPoints} pts` : '';

    const b = buttonState();
    lastBtn = b.s;
    buzzer.dataset.state = b.s;
    buzzer.classList.toggle('calm', Boolean(b.calm));
    // Anillo: en el botón verde, el tiempo para responder; en el rojo, el tiempo para tocar.
    const showRing = b.s === 'won' || (b.s === 'armed' && st?.phase === 'armed');
    if (showRing) {
      if (!ring.svg.isConnected) buzzer.prepend(ring.svg);
    } else {
      ring.svg.remove();
    }
    if (b.s !== 'won') label.textContent = b.label;
    if (showRing) updateRing();
    statusEl.textContent = b.sub;

    banner.hidden = connState === 'online';
    banner.textContent = everConnected ? (hostMissing ? 'Esperando al administrador…' : 'Reconectando…') : 'Conectando a la sala…';

    if (st && me) {
      const pos = st.players.findIndex((p) => p.pid === pid) + 1;
      posBtn.hidden = false;
      posBtn.textContent = `Vas ${pos}° de ${st.players.length} · ${showTable ? 'ocultar tabla' : 'ver tabla'}`;
    } else {
      posBtn.hidden = true;
    }
    tableEl.hidden = !showTable || !st;
    if (showTable && st) {
      tableEl.replaceChildren(...st.players.map((p, i) => h('li', { class: ['row', p.online ? '' : 'offline', p.pid === pid ? 'me' : ''].join(' ') },
        h('div', { class: 'row-main' },
          h('span', { class: 'rank' }, i + 1),
          h('span', { class: `dot ${p.online ? 'ok' : 'off'}` }),
          h('span', { class: 'name' }, p.pid === pid ? `${p.name} (vos)` : p.name),
          h('span', { class: 'score' }, fmtScore(p.score))))));
    }
  }

  function updateRing() {
    if (!st) return;
    let rem;
    let total;
    if (st.phase === 'armed') {
      rem = Math.max(0, pressDeadline - performance.now());
      total = st.pressTotalMs;
    } else {
      rem = st.phase === 'answering' ? Math.max(0, deadline - performance.now()) : st.remainingMs;
      total = st.totalMs;
      label.textContent = String(Math.ceil(rem / 1000));
    }
    ring.fg.style.strokeDashoffset = String(100 * (1 - rem / total));
  }

  function frame() {
    if (disposed) return;
    if (st && ring.svg.isConnected) updateRing();
    // Se terminó el tiempo para tocar en este celular: apagar el botón.
    if (st?.phase === 'armed' && lastBtn === 'armed' && performance.now() >= pressDeadline) render();
    raf = requestAnimationFrame(frame);
  }

  function showResult(r) {
    const ok = r.correct ?? r.delta > 0;
    const pts = r.delta === 0 ? 'sin puntos' : `${signed(r.delta)} pts`;
    if (r.pid !== pid) {
      toast(ok ? `${r.name} acertó: ${pts}` : `${r.name}: ${pts}`);
      return;
    }
    const kind = ok ? 'good' : r.delta < 0 ? 'bad' : 'neutral';
    const big = r.delta === 0 ? 'Sin puntos' : signed(r.delta);
    const small = ok ? '¡Correcto!' : r.delta < 0 ? 'Incorrecto' : 'Tu respuesta';
    if (ok) { sfx.right(); vibrate([40, 40, 40]); } else if (r.delta < 0) { sfx.wrong(); vibrate(300); }
    const el = h('div', { class: `flash ${kind}`, 'aria-hidden': 'true' },
      h('div', { class: 'flash-box' }, h('div', { class: 'flash-small' }, small), h('div', {}, big)));
    document.body.append(el);
    setTimeout(() => el.remove(), 1900);
  }

  // ---------- Mensajes ----------

  function onMessage(msg) {
    lastMsgAt = performance.now();
    switch (msg.t) {
      case 'ping':
        net?.send({ t: 'pong', t0: msg.t0, tc: performance.now() });
        break;
      case 'welcome':
        if (msg.name) myName = msg.name;
        render();
        break;
      case 'state':
        onState(msg);
        break;
      case 'closed':
        end('El administrador cerró la sala.');
        break;
      case 'kicked':
        end('El administrador te sacó de la sala.');
        break;
      case 'error':
        if (msg.text) toast(String(msg.text));
        break;
      default:
        break;
    }
  }

  function onState(s) {
    const prev = st;
    st = s;
    const now = performance.now();
    if (s.phase === 'armed') pressDeadline = now + s.pressRemainingMs;
    if (s.phase === 'answering') deadline = now + s.remainingMs;

    // Ronda nueva: aviso con sonido y vibración.
    if ((s.phase === 'armed' || s.phase === 'answering') && armedRound !== s.round) {
      armedRound = s.round;
      if (s.phase === 'armed' && falseStartUntil <= now) {
        vibrate(40);
        sfx.armed();
      }
    }

    if (s.phase === 'answering' && s.winner?.pid === pid && turnSeen !== s.turn) {
      turnSeen = s.turn;
      vibrate([80, 50, 160]);
      sfx.buzz();
    }

    const seq = s.lastResult?.seq ?? 0;
    if (prev && lastResultSeq !== null && seq !== lastResultSeq && s.lastResult) showResult(s.lastResult);
    lastResultSeq = seq;

    const sseq = s.summary?.seq ?? 0;
    if (prev && summarySeq !== null && sseq !== summarySeq && s.summary?.reason === 'noone') toast('Nadie tocó a tiempo');
    summarySeq = sseq;

    render();
  }

  // ---------- Conexión ----------

  async function connect() {
    if (disposed || ended) return;
    clearTimeout(retryTimer);
    const old = net;
    net = null;
    old?.close();
    const n = new ClientNet(code, {
      message: (m) => { if (n === net) onMessage(m); },
      close: () => { if (n === net) dropped(); },
    });
    net = n;
    connState = everConnected ? 'reconnecting' : 'connecting';
    render();
    try {
      await n.connect();
      if (n !== net || disposed) return;
      everConnected = true;
      hostMissing = false;
      attempts = 0;
      connState = 'online';
      lastMsgAt = performance.now();
      n.send({ t: 'hello', v: PROTOCOL, pid, name: myName });
      render();
    } catch (err) {
      if (n !== net || disposed) return;
      net = null;
      if (!everConnected) {
        if (err?.type === 'peer-unavailable') {
          onFail(`No encontramos la sala ${code}. Revisá el código o pedile al administrador que abra la sala.`);
          return;
        }
        if (err?.type === 'no-library' || err?.type === 'browser-incompatible') {
          onFail('Este navegador no permite la conexión. Probá con Chrome o Safari actualizados.');
          return;
        }
        if (attempts >= 2) {
          onFail('No pudimos conectarnos. Revisá que tengas internet e intentá de nuevo.');
          return;
        }
      }
      hostMissing = err?.type === 'peer-unavailable';
      dropped();
    }
  }

  function dropped() {
    if (disposed || ended) return;
    const old = net;
    net = null;
    old?.close();
    connState = 'reconnecting';
    render();
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, Math.min(1000 * ++attempts, 5000));
  }

  function end(text) {
    ended = true;
    clearTimeout(retryTimer);
    const old = net;
    net = null;
    old?.close();
    screenAwake.off();
    root.replaceChildren(h('div', { class: 'screen ended' },
      h('div', { class: 'stage-error' },
        h('p', { class: 'big' }, text),
        st && h('p', { class: 'muted' }, `Terminaste con ${fmtScore(st.players.find((p) => p.pid === pid)?.score ?? 0)} puntos.`),
        h('a', { class: 'btn btn-secondary', href: '#/' }, 'Volver al inicio'))));
  }

  const watchdog = setInterval(() => {
    if (connState === 'online' && performance.now() - lastMsgAt > WATCHDOG_MS) dropped();
  }, 2000);

  const onVisible = () => {
    if (document.visibilityState !== 'visible' || disposed || ended) return;
    if (connState !== 'online' || performance.now() - lastMsgAt > WATCHDOG_MS) {
      attempts = 0;
      connect();
    }
  };
  document.addEventListener('visibilitychange', onVisible);

  render();
  raf = requestAnimationFrame(frame);
  connect();

  return () => {
    disposed = true;
    clearTimeout(retryTimer);
    clearTimeout(falseTimer);
    clearInterval(watchdog);
    cancelAnimationFrame(raf);
    document.removeEventListener('visibilitychange', onVisible);
    removeEventListener('keydown', onKey);
    const old = net;
    net = null;
    old?.close();
    screenAwake.off();
  };
}
