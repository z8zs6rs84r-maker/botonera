// Pantalla del administrador: crea la sala, maneja las rondas y los puntajes.
// Este celular es el que decide quién tocó primero.

import {
  h, local, randomCode, qrSvg, joinUrl, displayHost, screenAwake, sfx, unlockAudio,
  vibrate, openSheet, toast, stepper, makeRing, sleep, fmtSecs, signed, fmtScore,
} from './util.js';
import { HostGame, DEFAULT_CONFIG, PHASE, arbitrationWindow, clamp } from './game.js';
import { HostNet, PROTOCOL } from './net.js';
import { ClockSync } from './clock.js';

const PING_EVERY = 1500;
const POINTS_STEP = 5; // los puntos se ajustan de a 5
const OFFLINE_AFTER = 6000;

export function mountAdmin(root, arg) {
  const saved = local.get('host');
  if (arg !== 'nueva' && saved?.code) {
    return runHost(root, HostGame.fromJSON(saved), true);
  }

  let stop = null;
  const form = configForm(local.get('config', DEFAULT_CONFIG));
  root.replaceChildren(h('div', { class: 'screen setup' },
    h('a', { class: 'back', href: '#/' }, '← Volver'),
    h('h1', {}, 'Crear sala'),
    h('form', {
      class: 'form',
      onsubmit: (e) => {
        e.preventDefault();
        unlockAudio();
        const config = form.read();
        local.set('config', config);
        const game = new HostGame({ code: randomCode(), config });
        history.replaceState(null, '', '#/admin');
        stop = runHost(root, game, false);
      },
    },
    form.el,
    h('button', { class: 'btn btn-go', type: 'submit' }, 'Crear sala'))));
  return () => stop?.();
}

function field(label, control, help) {
  return h('div', { class: 'field' },
    h('span', { class: 'label' }, label),
    control,
    help && h('span', { class: 'help' }, help));
}

function configForm(cfg) {
  const c = { ...DEFAULT_CONFIG, ...cfg };
  const name = h('input', { class: 'input', type: 'text', maxlength: 30, value: c.roomName, placeholder: 'Botonera', autocomplete: 'off', 'aria-label': 'Nombre de la sala' });
  const answer = stepper({ value: c.answerSecs, min: 3, max: 300, step: 5, suffix: 's', label: 'Segundos para responder' });
  const press = stepper({ value: c.pressSecs, min: 3, max: 120, step: 5, suffix: 's', label: 'Segundos para tocar' });
  const right = stepper({ value: c.pointsRight, min: 5, max: 1000, step: 5, suffix: 'pts', label: 'Puntos por ronda' });
  const wrong = stepper({ value: c.pointsWrong, min: 0, max: 1000, step: 5, suffix: 'pts', label: 'Puntos por error' });
  const el = h('div', { class: 'form-fields' },
    field('Nombre de la sala', name),
    field('Tiempo para responder', answer.el, 'Corre dentro del botón verde de quien está respondiendo.'),
    field('Tiempo para tocar el botón', press.el, 'Si nadie toca en ese tiempo, la ronda termina. Lo podés cambiar en cada ronda.'),
    field('Puntos por ronda', right.el, 'Lo que suma una respuesta correcta. Lo podés cambiar en cada ronda.'),
    field('Puntos que resta un error', wrong.el, 'Poné 0 si no querés restar.'));
  return {
    el,
    read: () => ({
      roomName: name.value.trim() || DEFAULT_CONFIG.roomName,
      answerSecs: answer.get(),
      pressSecs: press.get(),
      pointsRight: right.get(),
      pointsWrong: wrong.get(),
    }),
  };
}

function runHost(root, game, resumed) {
  let net = null;
  let netStatus = 'connecting';
  let disposed = false;
  let roomClosed = false; // tras cerrar la sala no se vuelve a guardar nada
  const connByPid = new Map();
  const pidByConn = new Map();
  const lastSeen = new Map();
  const clocks = new Map(); // pid -> ClockSync: el reloj de cada jugador respecto del admin
  let windowTimer = null;
  let beepKey = '';
  let raf = 0;
  let expanded = null; // jugador con acciones abiertas en la tabla
  // Puntos que muestran los botones Correcto / Incorrecto del turno actual (se ajustan con ±5).
  let judge = { turn: -1, right: 0, wrong: 0 };
  let timerEls = null;

  // ---------- Estructura de la pantalla ----------

  const title = h('h1', { class: 'room-title' });
  const status = h('div', { class: 'status' });
  const codeBtn = h('button', { class: 'code-chip', type: 'button', onclick: showQr, 'aria-label': 'Mostrar código para unirse' });
  const menuBtn = h('button', { class: 'icon-btn', type: 'button', onclick: showMenu, 'aria-label': 'Menú' }, '⋯');
  const stage = h('section', { class: 'stage' });
  const board = h('ol', { class: 'board' });
  root.replaceChildren(h('div', { class: 'screen admin' },
    h('header', { class: 'topbar' }, h('div', { class: 'topbar-main' }, title, status), codeBtn, menuBtn),
    stage,
    h('section', { class: 'board-wrap' }, h('h2', {}, 'Puntajes'), board)));

  // ---------- Red ----------

  const handlers = {
    status(s) {
      netStatus = s;
      renderStatus();
    },
    message(conn, msg) {
      if (msg.t === 'hello') return onHello(conn, msg);
      const pid = pidByConn.get(conn);
      if (!pid) return;
      lastSeen.set(pid, performance.now());
      if (game.setOnline(pid, true)) changed();
      if (msg.t === 'pong') {
        const t1 = performance.now();
        game.setRtt(pid, t1 - Number(msg.t0));
        clocks.get(pid)?.add(Number(msg.t0), Number(msg.tc), t1);
      } else if (msg.t === 'buzz') {
        onBuzz(pid, msg);
      }
    },
    disconnect(conn) {
      const pid = pidByConn.get(conn);
      pidByConn.delete(conn);
      if (pid && connByPid.get(pid) === conn) {
        connByPid.delete(pid);
        if (game.setOnline(pid, false)) changed();
      }
    },
  };

  function sendTo(conn, msg) {
    if (!conn?.open) return;
    try { conn.send(msg); } catch { /* conexión muriendo */ }
  }

  function onHello(conn, msg) {
    const pid = String(msg.pid || '').slice(0, 40);
    if (!pid) return;
    if (msg.v !== PROTOCOL) {
      sendTo(conn, { t: 'error', text: 'La app está desactualizada. Recargá la página.' });
    }
    const prev = connByPid.get(pid);
    if (prev && prev !== conn) {
      pidByConn.delete(prev);
      try { prev.close(); } catch { /* nada */ }
    }
    const p = game.join(pid, msg.name);
    connByPid.set(pid, conn);
    pidByConn.set(conn, pid);
    lastSeen.set(pid, performance.now());
    // Conexión nueva: el reloj del jugador pudo cambiar (por ejemplo, si recargó la página).
    const clock = new ClockSync();
    clocks.set(pid, clock);
    sendTo(conn, { t: 'welcome', pid, name: p.name });
    // Unos pings seguidos para sincronizar el reloj enseguida.
    for (let i = 0; i < 4; i++) {
      setTimeout(() => sendTo(conn, { t: 'ping', t0: performance.now() }), i * 200);
    }
    changed();
  }

  // Momento del toque en el reloj del admin. Si el reloj del jugador todavía no
  // está sincronizado, se estima con la mitad del tiempo de ida y vuelta.
  function pressTime(pid, clientAt) {
    const arrival = performance.now();
    const clock = clocks.get(pid);
    if (clock?.ready && Number.isFinite(clientAt)) return clock.toHost(clientAt);
    return arrival - (game.players.get(pid)?.rtt ?? 0) / 2;
  }

  function onBuzz(pid, msg) {
    const r = game.buzz(pid, Number(msg.round), pressTime(pid, Number(msg.at)));
    if (!r) return;
    if (game.phase !== PHASE.ARMED) {
      changed(); // se anotó en la fila mientras otro responde
      return;
    }
    if (game.allEligibleBuzzed()) {
      decideNow();
    } else if (r === 'first') {
      const rtts = [...game.players.values()].filter((p) => p.online).map((p) => p.rtt);
      windowTimer = setTimeout(decideNow, arbitrationWindow(rtts));
    }
  }

  function decideNow() {
    clearTimeout(windowTimer);
    windowTimer = null;
    if (game.decide()) {
      sfx.buzz();
      vibrate(120);
    }
    changed();
  }

  async function openNet() {
    netStatus = 'connecting';
    renderStatus();
    for (let attempt = 0; !disposed; attempt++) {
      const candidate = new HostNet(game.code, handlers);
      try {
        await candidate.open();
        if (disposed) { candidate.close(); return; }
        net = candidate;
        netStatus = 'online';
        changed();
        return;
      } catch (err) {
        if (disposed) return;
        if (err?.type === 'no-library' || err?.type === 'browser-incompatible') {
          fatal('Este navegador no permite la conexión entre celulares. Probá con Chrome o Safari actualizados.');
          return;
        }
        if (err?.type === 'unavailable-id' && !resumed && game.players.size === 0) {
          game.code = randomCode(); // código ocupado por otra sala: elegimos otro
          continue;
        }
        // Sala recuperada: el servidor puede tardar unos segundos en soltar el código.
        netStatus = 'retrying';
        renderStatus();
        await sleep(Math.min(2000 + attempt * 1000, 6000));
      }
    }
  }

  function persist() {
    if (!roomClosed) local.set('host', game.toJSON());
  }

  function changed() {
    if (disposed || roomClosed) return;
    net?.broadcast(game.publicState());
    persist();
    render();
  }

  // ---------- Acciones del admin ----------

  function act(fn) {
    unlockAudio();
    screenAwake.on();
    fn();
    changed();
  }

  function startRound() {
    act(() => {
      if (game.startRound()) sfx.armed();
    });
  }

  function endRound() {
    clearTimeout(windowTimer);
    windowTimer = null;
    act(() => game.endRound());
  }

  function stopTimer() {
    act(() => game.stopTimer());
  }

  // Correcto: termina la ronda. Incorrecto: pasa al siguiente de la fila (o termina).
  function award(delta, correct) {
    unlockAudio();
    const r = game.award(delta, { correct });
    if (!r) return;
    if (correct) sfx.right();
    else if (delta < 0) sfx.wrong();
    if (r.outcome === 'next') {
      setTimeout(() => sfx.buzz(), 450);
      toast(`Ahora responde ${game.players.get(game.winner)?.name ?? ''}`);
    }
    changed();
  }

  // Relojes: tiempo para tocar y tiempo para responder.
  const ticker = setInterval(() => {
    if (disposed || roomClosed) return;
    if (game.phase === PHASE.ANSWERING) {
      const sec = Math.ceil(game.remaining() / 1000);
      const key = `${game.turn}:${sec}`;
      if (sec <= 5 && sec > 0 && key !== beepKey) {
        beepKey = key;
        sfx.tick();
      }
    }
    const ev = game.tick();
    if (ev === 'answer-timeout') {
      sfx.timeUp();
      vibrate(250);
      changed();
    } else if (ev === 'press-timeout') {
      sfx.timeUp();
      changed();
    }
  }, 100);

  function kick(pid) {
    const p = game.players.get(pid);
    if (!p || !confirm(`¿Quitar a ${p.name} de la sala?`)) return;
    const conn = connByPid.get(pid);
    if (conn) {
      sendTo(conn, { t: 'kicked' });
      pidByConn.delete(conn);
      connByPid.delete(pid);
      setTimeout(() => { try { conn.close(); } catch { /* nada */ } }, 300);
    }
    game.remove(pid);
    expanded = null;
    changed();
  }

  function closeRoom() {
    if (!confirm('¿Cerrar la sala? Se desconecta a todos y se borran los puntajes.')) return;
    roomClosed = true;
    clearTimeout(windowTimer);
    net?.broadcast({ t: 'closed' });
    local.del('host');
    setTimeout(() => { location.hash = '#/'; }, 300);
  }

  // ---------- Dibujo ----------

  function render() {
    title.textContent = game.config.roomName;
    codeBtn.replaceChildren(h('span', { class: 'code-label' }, 'Código'), h('b', {}, game.code));
    renderStatus();
    renderStage();
    renderBoard();
  }

  function renderStatus() {
    const n = game.onlineCount();
    const text = {
      connecting: 'Abriendo la sala…',
      retrying: 'Abriendo la sala… (reintentando)',
      reconnecting: `Sin internet, reintentando · ${n} conectados`,
      online: n === 1 ? '1 jugador conectado' : `${n} jugadores conectados`,
    }[netStatus] ?? '';
    status.replaceChildren(h('span', { class: `dot ${netStatus === 'online' ? 'ok' : 'warn'}` }), text);
  }

  function renderStage() {
    timerEls = null;
    const builders = {
      [PHASE.IDLE]: idleStage,
      [PHASE.ARMED]: armedStage,
      [PHASE.ANSWERING]: answeringStage,
      [PHASE.JUDGING]: judgingStage,
    };
    stage.dataset.phase = game.phase;
    stage.replaceChildren(builders[game.phase]());
  }

  function qrBox() {
    const svg = netStatus === 'online' || game.players.size ? qrSvg(joinUrl(game.code)) : null;
    const box = h('div', { class: 'qr' });
    if (svg) box.innerHTML = svg;
    else box.append(h('div', { class: 'qr-wait' }, 'Preparando…'));
    return box;
  }

  function summaryBanner(s) {
    const last = s.log[s.log.length - 1];
    const titles = {
      correct: `¡${last?.name} acertó!`,
      exhausted: 'Nadie acertó',
      noone: 'Nadie tocó a tiempo',
      ended: 'Ronda terminada',
      cancelled: 'Ronda cancelada',
    };
    const kind = { correct: 'good', exhausted: 'bad', noone: 'bad' }[s.reason] ?? 'neutral';
    return h('div', { class: `result ${kind}` },
      h('div', {}, `Ronda ${s.round} · ${titles[s.reason]}`),
      s.log.length > 0 && h('div', { class: 'result-log' },
        s.log.map((e) => `${e.name} ${e.delta === 0 ? '0' : signed(e.delta)}`).join(' · ')));
  }

  function nextRoundCard() {
    const pts = stepper({
      value: game.next.points, min: 5, max: 1000, step: 5, suffix: 'pts', label: 'Puntos de la próxima ronda',
      onChange: (v) => { game.setNext({ points: v }); persist(); },
    });
    const press = stepper({
      value: game.next.pressSecs, min: 3, max: 120, step: 5, suffix: 's', label: 'Segundos para tocar en la próxima ronda',
      onChange: (v) => { game.setNext({ pressSecs: v }); persist(); },
    });
    return h('div', { class: 'next-round' },
      h('div', { class: 'next-field' }, h('span', { class: 'label' }, 'Vale'), pts.el),
      h('div', { class: 'next-field' }, h('span', { class: 'label' }, 'Tiempo para tocar'), press.el));
  }

  function idleStage() {
    if (game.players.size === 0) {
      return h('div', { class: 'join-card' },
        h('p', { class: 'lead' }, 'Escaneen este código con la cámara del celular para unirse'),
        qrBox(),
        h('p', { class: 'muted' }, 'O entren a ', h('b', {}, displayHost()), ' y pongan el código ', h('b', { class: 'code-inline' }, game.code)));
    }
    const online = game.onlineCount();
    return h('div', { class: 'stage-idle' },
      game.summary && summaryBanner(game.summary),
      h('p', { class: 'label' }, `Ronda ${game.round + 1}`),
      nextRoundCard(),
      h('button', { class: 'btn btn-go btn-huge', type: 'button', onclick: startRound }, '▶ Iniciar ronda'),
      h('p', { class: 'hint' }, online
        ? 'Hacé la pregunta y tocá «Iniciar ronda»: se prende el botón rojo en todos los celulares.'
        : 'No hay jugadores conectados ahora. Esperá a que vuelvan a entrar.'));
  }

  function timerBlock(kind) {
    const ring = makeRing();
    const secs = h('span', { class: 'timer-secs' });
    const box = h('div', { class: `timer timer-${kind}`, role: 'timer' }, ring.svg, secs);
    timerEls = { box, secs, fg: ring.fg };
    updateTimer();
    return box;
  }

  function pointsPill() {
    return h('span', { class: 'pill' }, `Vale ${game.roundPoints} pts`);
  }

  function armedStage() {
    const n = game.eligible().length;
    return h('div', { class: 'stage-armed' },
      h('p', { class: 'big' }, '¡Botones activos!'),
      pointsPill(),
      timerBlock('press'),
      h('p', { class: 'muted' }, n === 1 ? 'Esperando que toque 1 jugador…' : `Esperando que alguien toque… (${n} pueden tocar)`),
      h('button', { class: 'btn btn-ghost', type: 'button', onclick: endRound }, 'Cancelar ronda'));
  }

  function winnerName() {
    return game.players.get(game.winner)?.name ?? '—';
  }

  function queueLine() {
    const names = game.queue().map((b) => game.players.get(b.pid)?.name ?? '');
    if (!names.length) {
      return h('p', { class: 'queue-line muted' },
        game.phase === PHASE.ANSWERING ? 'Nadie más tocó todavía' : 'Nadie más en la fila');
    }
    return h('div', { class: 'queue-line' },
      h('span', { class: 'muted' }, 'En la fila:'),
      names.map((n, i) => h('span', { class: 'q-chip' }, `${i + 2}° ${n}`)));
  }

  function answeringStage() {
    return h('div', { class: 'stage-answer' },
      h('p', { class: 'label' }, game.turn > 0 && game.roundLog.length ? `Responde (${game.roundLog.length + 1}° de la fila)` : 'Responde'),
      h('p', { class: 'winner-name' }, winnerName()),
      h('div', { class: 'meta-line' },
        pointsPill(),
        game.winnerDelay != null && h('span', { class: 'muted small' }, `Tocó a los ${fmtSecs(game.winnerDelay)} s`)),
      timerBlock('answer'),
      queueLine(),
      h('button', { class: 'btn btn-stop', type: 'button', onclick: stopTimer }, '✋ Ya respondió · detener tiempo'));
  }

  function judgingStage() {
    // Cada turno arranca con el valor de la ronda y la resta de la sala.
    if (judge.turn !== game.turn) {
      judge = { turn: game.turn, right: game.roundPoints, wrong: game.config.pointsWrong };
    }
    const nextName = game.nextInLine();
    const after = nextName ? `pasa a ${nextName}` : 'termina la ronda';

    const rightAmt = h('span', { class: 'judge-amount' });
    const wrongAmt = h('span', { class: 'judge-amount' });
    const adj = (text, aria, onclick) => h('button', { class: 'chip adj', type: 'button', 'aria-label': aria, onclick }, text);
    // +5 / −5 cambian el número que muestra el botón (en Incorrecto, +5 resta menos y −5 resta más).
    const rightUp = adj('+5', 'Correcto: 5 puntos más', () => bump('right', POINTS_STEP));
    const rightDown = adj('−5', 'Correcto: 5 puntos menos', () => bump('right', -POINTS_STEP));
    const wrongUp = adj('+5', 'Incorrecto: restar 5 puntos menos', () => bump('wrong', -POINTS_STEP));
    const wrongDown = adj('−5', 'Incorrecto: restar 5 puntos más', () => bump('wrong', POINTS_STEP));

    function paint() {
      rightAmt.textContent = `${signed(judge.right)} pts`;
      wrongAmt.textContent = `${signed(-judge.wrong)} pts`;
      rightDown.disabled = judge.right <= 0;
      rightUp.disabled = judge.right >= 1000;
      wrongUp.disabled = judge.wrong <= 0;
      wrongDown.disabled = judge.wrong >= 1000;
    }
    function bump(key, d) {
      judge[key] = clamp(judge[key] + d, 0, 1000);
      paint();
    }
    paint();

    return h('div', { class: 'stage-judge' },
      h('p', { class: game.timedOut ? 'label alert' : 'label' },
        game.timedOut ? '¡Se acabó el tiempo!' : `Tiempo detenido · quedaban ${Math.ceil(game.remainingAtStop / 1000)} s`),
      h('p', { class: 'winner-name' }, winnerName()),
      queueLine(),
      h('div', { class: 'judge-grid' },
        h('div', { class: 'judge-col' },
          rightUp,
          h('button', { class: 'btn btn-right', type: 'button', onclick: () => award(judge.right, true) },
            '✔ Correcto', rightAmt, h('small', {}, 'termina la ronda')),
          rightDown),
        h('div', { class: 'judge-col' },
          wrongUp,
          h('button', { class: 'btn btn-wrong', type: 'button', onclick: () => award(-judge.wrong, false) },
            '✘ Incorrecto', wrongAmt, h('small', {}, after)),
          wrongDown)),
      h('div', { class: 'judge-secondary' },
        h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => award(0, false) },
          'Sin puntos', h('small', {}, after)),
        h('button', { class: 'btn btn-ghost', type: 'button', onclick: endRound },
          'Terminar ronda', h('small', {}, 'nadie más responde'))));
  }

  function updateTimer() {
    if (!timerEls) return;
    const press = game.phase === PHASE.ARMED;
    const rem = press ? game.pressRemaining() : game.remaining();
    const total = press ? game.pressSecs * 1000 : game.config.answerSecs * 1000;
    timerEls.secs.textContent = String(Math.ceil(rem / 1000));
    timerEls.fg.style.strokeDashoffset = String(100 * (1 - rem / total));
    timerEls.box.classList.toggle('low', rem <= Math.min(5000, total / 3));
  }

  function renderBoard() {
    const list = game.sortedPlayers();
    if (!list.length) {
      board.replaceChildren(h('li', { class: 'empty' }, 'Todavía no hay jugadores.'));
      return;
    }
    board.replaceChildren(...list.map((p, i) => {
      const open = expanded === p.pid;
      return h('li', { class: ['row', p.online ? '' : 'offline', game.winner === p.pid ? 'is-winner' : ''].join(' ') },
        h('button', {
          class: 'row-main', type: 'button', 'aria-expanded': String(open),
          onclick: () => { expanded = open ? null : p.pid; renderBoard(); },
        },
        h('span', { class: 'rank' }, i + 1),
        h('span', { class: `dot ${p.online ? 'ok' : 'off'}`, title: p.online ? 'Conectado' : 'Desconectado' }),
        h('span', { class: 'name' }, p.name),
        h('span', { class: 'score' }, fmtScore(p.score))),
        open && h('div', { class: 'row-actions' },
          [-POINTS_STEP, POINTS_STEP].map((d) => h('button', {
            class: 'chip', type: 'button', onclick: () => { game.adjust(p.pid, d); changed(); },
          }, signed(d))),
          h('button', { class: 'chip danger', type: 'button', onclick: () => kick(p.pid) }, 'Quitar')));
    }));
  }

  function frame() {
    if (disposed) return;
    if (game.phase === PHASE.ANSWERING || game.phase === PHASE.ARMED) updateTimer();
    raf = requestAnimationFrame(frame);
  }

  // ---------- Hojas ----------

  function showQr() {
    openSheet('Unirse a la sala', () => {
      const url = joinUrl(game.code);
      return h('div', { class: 'qr-sheet' },
        qrBox(),
        h('p', { class: 'code-big' }, game.code),
        h('p', { class: 'muted small break' }, url),
        h('div', { class: 'row-buttons' },
          h('button', {
            class: 'btn btn-secondary', type: 'button',
            onclick: async () => {
              try { await navigator.clipboard.writeText(url); toast('Enlace copiado'); } catch { toast('No se pudo copiar'); }
            },
          }, 'Copiar enlace'),
          navigator.share && h('button', {
            class: 'btn btn-secondary', type: 'button',
            onclick: () => navigator.share({ title: game.config.roomName, text: `Unite a la sala ${game.code}`, url }).catch(() => {}),
          }, 'Compartir')));
    });
  }

  function showMenu() {
    openSheet('Menú', (close) => {
      const item = (text, fn, cls = '') => h('button', {
        class: `btn btn-secondary menu-item ${cls}`, type: 'button', onclick: () => { close(); fn(); },
      }, text);
      return h('div', { class: 'menu' },
        item('Mostrar código QR', showQr),
        item('Ajustes del juego', showSettings),
        item('Reiniciar puntajes', () => {
          if (confirm('¿Poner todos los puntajes en 0?')) { game.resetScores(); changed(); }
        }),
        item('Cerrar sala', closeRoom, 'danger'));
    });
  }

  function showSettings() {
    openSheet('Ajustes del juego', (close) => {
      const form = configForm(game.config);
      return h('form', {
        class: 'form',
        onsubmit: (e) => {
          e.preventDefault();
          game.updateConfig(form.read());
          local.set('config', game.config);
          close();
          changed();
          toast('Ajustes guardados');
        },
      }, form.el, h('button', { class: 'btn btn-go', type: 'submit' }, 'Guardar'));
    });
  }

  function fatal(text) {
    stage.replaceChildren(h('div', { class: 'stage-error' },
      h('p', { class: 'big' }, 'No se pudo abrir la sala'),
      h('p', { class: 'muted' }, text),
      h('a', { class: 'btn btn-secondary', href: '#/' }, 'Volver al inicio')));
  }

  // ---------- Arranque ----------

  const pingTimer = setInterval(() => {
    const t = performance.now();
    net?.broadcast({ t: 'ping', t0: t });
    let dirty = false;
    for (const pid of connByPid.keys()) {
      if (t - (lastSeen.get(pid) ?? 0) > OFFLINE_AFTER && game.setOnline(pid, false)) dirty = true;
    }
    if (dirty) changed();
  }, PING_EVERY);

  const onBeforeUnload = (e) => {
    if (game.players.size) { e.preventDefault(); e.returnValue = ''; }
  };
  addEventListener('beforeunload', onBeforeUnload);

  render();
  raf = requestAnimationFrame(frame);
  openNet();

  return () => {
    disposed = true;
    clearTimeout(windowTimer);
    clearInterval(ticker);
    clearInterval(pingTimer);
    cancelAnimationFrame(raf);
    removeEventListener('beforeunload', onBeforeUnload);
    net?.close();
    screenAwake.off();
  };
}
