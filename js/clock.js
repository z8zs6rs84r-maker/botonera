// Sincronización de relojes entre el celular de un jugador y el del administrador.
//
// Cada celular tiene su propio reloj. Para saber quién tocó primero hay que
// pasar el momento del toque al reloj del administrador. Para eso el admin
// manda pings: anota cuándo salió (t0) y cuándo volvió la respuesta (t1), y el
// jugador contesta con la hora de su reloj (tc). Si el viaje de ida tarda lo
// mismo que el de vuelta, el reloj del jugador marcaba tc cuando el del admin
// marcaba (t0 + t1) / 2. El error máximo es la mitad del tiempo de ida y
// vuelta, así que nos quedamos con la medición más rápida de las últimas.

export class ClockSync {
  constructor(size = 12) {
    this.size = size;
    this.samples = [];
  }

  // t0: hora del admin al mandar el ping · tc: hora del jugador al contestar ·
  // t1: hora del admin al recibir la respuesta.
  add(t0, tc, t1) {
    const rtt = t1 - t0;
    if (!Number.isFinite(rtt) || rtt < 0 || rtt > 10_000 || !Number.isFinite(tc)) return;
    this.samples.push({ rtt, offset: tc - (t0 + t1) / 2 });
    if (this.samples.length > this.size) this.samples.shift();
  }

  reset() {
    this.samples = [];
  }

  get ready() {
    return this.samples.length > 0;
  }

  best() {
    let best = null;
    for (const s of this.samples) if (!best || s.rtt < best.rtt) best = s;
    return best;
  }

  // Diferencia entre el reloj del jugador y el del admin (jugador − admin).
  offset() {
    return this.best()?.offset ?? null;
  }

  // Pasa una hora del reloj del jugador al reloj del admin.
  toHost(clientTime) {
    const o = this.offset();
    return o == null ? null : clientTime - o;
  }
}
