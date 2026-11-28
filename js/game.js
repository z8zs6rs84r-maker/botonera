// Lógica central del juego. Corre solo en el celular del administrador.
// No toca la pantalla ni la red: recibe eventos (alguien se une, alguien toca)
// y expone el estado que después se manda a todos los celulares.
//
// Reglas de una ronda:
// - El admin elige cuánto vale la ronda y cuánto tiempo hay para tocar.
// - Si nadie toca en ese tiempo, la ronda termina.
// - El que tocó primero responde. Mientras responde, los demás pueden tocar
//   para anotarse en la fila (en el orden en que tocan).
// - "Primero" es el momento real del toque, pasado al reloj del admin
//   (ver clock.js): no importa cuál mensaje llega antes por la red.
// - Correcto: suma y termina la ronda.
// - Incorrecto: resta y pasa al siguiente de la fila. Si nadie más tocó,
//   la ronda termina.

export const PHASE = Object.freeze({
  IDLE: 'idle',           // esperando que el admin inicie la ronda
  ARMED: 'armed',         // botones rojos activos, nadie respondiendo todavía
  ANSWERING: 'answering', // alguien responde: botón verde y corre su tiempo
  JUDGING: 'judging',     // terminó su tiempo (o el admin lo detuvo): el admin puntúa
});

export const DEFAULT_CONFIG = Object.freeze({
  roomName: 'Botonera',
  answerSecs: 15, // tiempo para responder
  pressSecs: 10,  // tiempo para tocar (valor inicial; se puede cambiar en cada ronda)
  pointsRight: 10, // lo que vale una ronda (valor inicial; se puede cambiar en cada ronda)
  pointsWrong: 5,  // lo que resta un error
});

// Toques que todavía vienen viajando por la red cuando se termina el tiempo para tocar.
export const PRESS_GRACE_MS = 400;

const MAX_NAME = 20;

export function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

export const clampPoints = (n) => clamp(Math.round(Number(n) || 0), 1, 1000);
export const clampPressSecs = (n) => clamp(Math.round(Number(n) || 0), 3, 120);

export function cleanName(name) {
  return String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
}

// Cuánto esperar, después del primer toque que llega, a que lleguen los demás.
// Un jugador con más demora de red recibe la ronda más tarde y su toque también
// llega más tarde: la diferencia total entre dos jugadores es la diferencia de
// sus tiempos de ida y vuelta (RTT). Esperamos eso más un margen.
export function arbitrationWindow(rtts) {
  const vals = rtts.filter((n) => Number.isFinite(n) && n >= 0);
  if (!vals.length) return 150;
  const spread = Math.max(...vals) - Math.min(...vals);
  return clamp(Math.round(spread + 80), 120, 600);
}

function sanitizeConfig(cfg) {
  const c = { ...DEFAULT_CONFIG, ...cfg };
  return {
    roomName: String(c.roomName || DEFAULT_CONFIG.roomName).trim().slice(0, 30) || DEFAULT_CONFIG.roomName,
    answerSecs: clamp(Math.round(Number(c.answerSecs) || DEFAULT_CONFIG.answerSecs), 3, 300),
    pressSecs: clampPressSecs(c.pressSecs || DEFAULT_CONFIG.pressSecs),
    pointsRight: clampPoints(c.pointsRight || DEFAULT_CONFIG.pointsRight),
    pointsWrong: clamp(Math.round(Number(c.pointsWrong) || 0), 0, 1000),
  };
}

export class HostGame {
  constructor({ code, config = {}, now = () => performance.now() } = {}) {
    this.code = code;
    this.config = sanitizeConfig(config);
    this.now = now;
    this.players = new Map(); // pid -> { pid, name, score, online, rtt }

    // Valores elegidos para la próxima ronda.
    this.next = { points: this.config.pointsRight, pressSecs: this.config.pressSecs };

    this.phase = PHASE.IDLE;
    this.round = 0;
    this.turn = 0;            // sube cada vez que alguien pasa a responder
    this.roundPoints = this.next.points;
    this.pressSecs = this.next.pressSecs;
    this.pressEndsAt = 0;
    this.roundStartAt = 0;
    this.buzzes = [];         // toques de esta ronda: { pid, at, arrival, order }
    this.excluded = new Set(); // ya respondieron en esta ronda
    this.windowOpen = false;  // esperando que lleguen los toques casi simultáneos
    this.winner = null;       // quien está respondiendo
    this.winnerDelay = null;  // a los cuántos ms de empezar la ronda tocó
    this.answerEndsAt = 0;
    this.remainingAtStop = 0;
    this.timedOut = false;
    this.roundLog = [];       // puntos dados en esta ronda
    this.lastResult = null;
    this.resultSeq = 0;
    this.summary = null;      // resumen de la última ronda terminada
    this.summarySeq = 0;
  }

  // ---------- Jugadores ----------

  join(pid, rawName) {
    const name = cleanName(rawName) || 'Jugador';
    let p = this.players.get(pid);
    if (!p) {
      // Alguien desconectado vuelve con el mismo nombre desde otra pestaña:
      // le devolvemos su lugar y su puntaje.
      const lost = [...this.players.values()].find(
        (q) => !q.online && q.name.toLowerCase() === name.toLowerCase(),
      );
      if (lost) {
        this.renamePid(lost.pid, pid);
        p = lost;
      } else {
        p = { pid, name: '', score: 0, online: true, rtt: null };
        this.players.set(pid, p);
      }
    }
    p.name = this.uniqueName(name, pid);
    p.online = true;
    return p;
  }

  renamePid(oldPid, newPid) {
    const p = this.players.get(oldPid);
    this.players.delete(oldPid);
    p.pid = newPid;
    this.players.set(newPid, p);
    if (this.excluded.delete(oldPid)) this.excluded.add(newPid);
    if (this.winner === oldPid) this.winner = newPid;
    for (const b of this.buzzes) if (b.pid === oldPid) b.pid = newPid;
    if (this.lastResult?.pid === oldPid) this.lastResult = { ...this.lastResult, pid: newPid };
  }

  uniqueName(name, pid) {
    const taken = (n) => [...this.players.values()].some(
      (q) => q.pid !== pid && q.name.toLowerCase() === n.toLowerCase(),
    );
    if (!taken(name)) return name;
    for (let i = 2; ; i++) {
      const candidate = `${name.slice(0, MAX_NAME - String(i).length - 1)} ${i}`;
      if (!taken(candidate)) return candidate;
    }
  }

  // Devuelve true si cambió algo.
  setOnline(pid, online) {
    const p = this.players.get(pid);
    if (!p || p.online === online) return false;
    p.online = online;
    return true;
  }

  remove(pid) {
    if (!this.players.delete(pid)) return false;
    this.buzzes = this.buzzes.filter((b) => b.pid !== pid);
    this.excluded.delete(pid);
    if (this.winner === pid) this.advance();
    return true;
  }

  setRtt(pid, sample) {
    const p = this.players.get(pid);
    if (!p || !Number.isFinite(sample) || sample < 0) return;
    p.rtt = p.rtt == null ? sample : Math.round(p.rtt * 0.7 + sample * 0.3);
  }

  onlineCount() {
    let n = 0;
    for (const p of this.players.values()) if (p.online) n++;
    return n;
  }

  // Jugadores conectados que todavía pueden tocar en esta ronda.
  eligible() {
    return [...this.players.values()].filter(
      (p) => p.online && !this.excluded.has(p.pid) && p.pid !== this.winner && !this.hasBuzzed(p.pid),
    );
  }

  sortedPlayers() {
    return [...this.players.values()].sort(
      (a, b) => b.score - a.score || a.name.localeCompare(b.name, 'es'),
    );
  }

  // ---------- Rondas ----------

  setNext({ points, pressSecs } = {}) {
    if (points != null) this.next.points = clampPoints(points);
    if (pressSecs != null) this.next.pressSecs = clampPressSecs(pressSecs);
  }

  startRound() {
    if (this.phase !== PHASE.IDLE) return false;
    this.round++;
    this.roundPoints = this.next.points;
    this.pressSecs = this.next.pressSecs;
    this.roundStartAt = this.now();
    this.pressEndsAt = this.roundStartAt + this.pressSecs * 1000;
    this.buzzes = [];
    this.excluded.clear();
    this.windowOpen = false;
    this.winner = null;
    this.winnerDelay = null;
    this.timedOut = false;
    this.roundLog = [];
    this.phase = PHASE.ARMED;
    return true;
  }

  // El admin termina la ronda (o la cancela antes de que alguien toque).
  endRound() {
    if (this.phase === PHASE.IDLE) return false;
    this.finish(this.roundLog.length ? 'ended' : 'cancelled');
    return true;
  }

  finish(reason) {
    this.summary = {
      seq: ++this.summarySeq,
      round: this.round,
      points: this.roundPoints,
      reason, // 'correct' | 'exhausted' | 'noone' | 'ended' | 'cancelled'
      log: [...this.roundLog],
    };
    this.phase = PHASE.IDLE;
    this.winner = null;
    this.winnerDelay = null;
    this.buzzes = [];
    this.windowOpen = false;
  }

  hasBuzzed(pid) {
    return this.buzzes.some((b) => b.pid === pid);
  }

  // La fila: quienes tocaron y todavía no respondieron, en el orden real en que tocaron.
  queue() {
    return this.buzzes
      .filter((b) => b.pid !== this.winner && !this.excluded.has(b.pid))
      .sort((a, b) => a.at - b.at || a.order - b.order);
  }

  // Registra un toque. `pressAt` es el momento del toque ya pasado al reloj del
  // admin (si no se sabe, se usa el momento en que llegó).
  // Devuelve 'first' si es el primer toque de la ronda (hay que abrir la
  // ventana de arbitraje), 'ok' si se anotó, o null si se ignora.
  buzz(pid, round, pressAt) {
    if (round !== this.round) return null;
    const t = this.now();
    if (this.phase === PHASE.ARMED) {
      if (t > this.pressEndsAt + PRESS_GRACE_MS) return null;
    } else if (this.phase !== PHASE.ANSWERING) {
      return null; // solo se puede tocar al principio o mientras alguien responde
    }
    if (!this.players.has(pid) || this.excluded.has(pid) || pid === this.winner || this.hasBuzzed(pid)) return null;
    // Nadie pudo tocar antes de que empezara la ronda ni después de que llegó su mensaje.
    const at = Number.isFinite(pressAt) ? clamp(pressAt, this.roundStartAt, t) : t;
    this.buzzes.push({ pid, at, arrival: t, order: this.buzzes.length });
    if (this.phase === PHASE.ARMED && !this.windowOpen) {
      this.windowOpen = true;
      return 'first';
    }
    return 'ok';
  }

  allEligibleBuzzed() {
    return this.phase === PHASE.ARMED && this.buzzes.length > 0 && this.eligible().length === 0;
  }

  // Cierra la ventana de arbitraje: responde el primero de la fila.
  decide() {
    if (this.phase !== PHASE.ARMED) return null;
    const first = this.queue()[0];
    if (!first) {
      this.windowOpen = false;
      return null;
    }
    this.serve(first);
    return first;
  }

  serve(b) {
    this.winner = b.pid;
    this.winnerDelay = b.at - this.roundStartAt;
    this.excluded.add(b.pid);
    this.turn++;
    this.windowOpen = false;
    this.timedOut = false;
    this.phase = PHASE.ANSWERING;
    this.answerEndsAt = this.now() + this.config.answerSecs * 1000;
  }

  // Pasa al siguiente de la fila, o termina la ronda si no hay nadie.
  advance() {
    this.winner = null;
    this.winnerDelay = null;
    const next = this.queue()[0];
    if (next) {
      this.serve(next);
      return 'next';
    }
    this.finish('exhausted');
    return 'end';
  }

  remaining() {
    if (this.phase === PHASE.ANSWERING) return Math.max(0, this.answerEndsAt - this.now());
    if (this.phase === PHASE.JUDGING) return this.remainingAtStop;
    return 0;
  }

  pressRemaining() {
    return this.phase === PHASE.ARMED ? Math.max(0, this.pressEndsAt - this.now()) : 0;
  }

  // Revisa los relojes. Devuelve 'answer-timeout' si se terminó el tiempo para
  // responder, 'press-timeout' si nadie tocó a tiempo, o null.
  tick() {
    const t = this.now();
    if (this.phase === PHASE.ANSWERING && t >= this.answerEndsAt) {
      this.toJudging(true);
      return 'answer-timeout';
    }
    if (this.phase === PHASE.ARMED && !this.windowOpen && !this.buzzes.length
        && t >= this.pressEndsAt + PRESS_GRACE_MS) {
      this.finish('noone');
      return 'press-timeout';
    }
    return null;
  }

  // El admin indica que el jugador ya respondió.
  stopTimer() {
    if (this.phase !== PHASE.ANSWERING) return false;
    this.toJudging(false);
    return true;
  }

  toJudging(timedOut) {
    this.remainingAtStop = timedOut ? 0 : Math.max(0, this.answerEndsAt - this.now());
    this.timedOut = timedOut;
    this.phase = PHASE.JUDGING;
  }

  // Qué pasa si quien responde no suma puntos: el nombre del siguiente o null (termina la ronda).
  nextInLine() {
    const b = this.queue()[0];
    return b ? this.players.get(b.pid)?.name ?? null : null;
  }

  // Puntúa a quien está respondiendo con `delta` puntos (puede ser negativo).
  // Correcto: termina la ronda. Incorrecto: pasa al siguiente de la fila (o termina).
  award(delta, { correct = Number(delta) > 0 } = {}) {
    if (this.phase !== PHASE.JUDGING && this.phase !== PHASE.ANSWERING) return null;
    const d = Math.round(Number(delta) || 0);
    const p = this.players.get(this.winner);
    if (p) p.score += d;
    const name = p?.name ?? '';
    this.roundLog.push({ name, delta: d, correct });
    this.lastResult = { seq: ++this.resultSeq, pid: this.winner, name, delta: d, correct, round: this.round };
    if (correct) {
      this.finish('correct');
      this.lastResult.outcome = 'end';
    } else {
      this.lastResult.outcome = this.advance();
    }
    return this.lastResult;
  }

  adjust(pid, delta) {
    const p = this.players.get(pid);
    if (!p) return false;
    p.score += Math.round(Number(delta) || 0);
    return true;
  }

  resetScores() {
    for (const p of this.players.values()) p.score = 0;
    this.lastResult = null;
    this.summary = null;
  }

  updateConfig(cfg) {
    const before = this.config;
    this.config = sanitizeConfig({ ...this.config, ...cfg });
    if (this.config.pointsRight !== before.pointsRight) this.next.points = this.config.pointsRight;
    if (this.config.pressSecs !== before.pressSecs) this.next.pressSecs = this.config.pressSecs;
  }

  // ---------- Estado público y guardado ----------

  publicState() {
    const w = this.winner ? this.players.get(this.winner) : null;
    return {
      t: 'state',
      room: this.config.roomName,
      phase: this.phase,
      round: this.round,
      turn: this.turn,
      roundPoints: this.roundPoints,
      penalty: this.config.pointsWrong,
      pressRemainingMs: Math.round(this.pressRemaining()),
      pressTotalMs: this.pressSecs * 1000,
      winner: w ? { pid: w.pid, name: w.name, delay: this.winnerDelay } : null,
      remainingMs: Math.round(this.remaining()),
      totalMs: this.config.answerSecs * 1000,
      timedOut: this.timedOut,
      excluded: [...this.excluded],
      queue: this.queue().map((b) => ({ pid: b.pid, name: this.players.get(b.pid)?.name ?? '' })),
      players: this.sortedPlayers().map(({ pid, name, score, online }) => ({ pid, name, score, online })),
      lastResult: this.lastResult,
      summary: this.summary,
    };
  }

  toJSON() {
    return {
      v: 2,
      code: this.code,
      config: this.config,
      next: this.next,
      round: this.round,
      turn: this.turn,
      resultSeq: this.resultSeq,
      summarySeq: this.summarySeq,
      players: [...this.players.values()].map(({ pid, name, score }) => ({ pid, name, score })),
    };
  }

  static fromJSON(data, now) {
    const g = new HostGame({ code: data.code, config: data.config, ...(now ? { now } : {}) });
    g.setNext(data.next ?? {});
    g.round = Number(data.round) || 0;
    g.turn = Number(data.turn) || 0;
    g.resultSeq = Number(data.resultSeq) || 0;
    g.summarySeq = Number(data.summarySeq) || 0;
    for (const p of data.players ?? []) {
      if (!p?.pid) continue;
      g.players.set(p.pid, { pid: p.pid, name: cleanName(p.name) || 'Jugador', score: Number(p.score) || 0, online: false, rtt: null });
    }
    return g;
  }
}
