// Conexión entre celulares con WebRTC (librería PeerJS).
// El celular del administrador es el anfitrión: cada jugador se conecta
// directo a él. El servidor público de PeerJS solo se usa para que los
// celulares se encuentren; los mensajes del juego viajan entre ellos.

export const PROTOCOL = 3;
const PREFIX = 'botonera-v1-';

export function peerIdFor(code) {
  return PREFIX + String(code).toUpperCase();
}

function netError(type, message) {
  return Object.assign(new Error(message), { type });
}

function newPeer(id) {
  if (typeof window.Peer !== 'function') {
    throw netError('no-library', 'No se cargó la librería de conexión.');
  }
  const opts = { debug: 1 };
  return id ? new window.Peer(id, opts) : new window.Peer(opts);
}

export class HostNet {
  constructor(code, handlers = {}) {
    this.code = code;
    this.h = handlers;
    this.peer = null;
    this.conns = new Set();
    this.closed = false;
    this.retryTimer = null;
  }

  open(timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.close();
        reject(err);
      };
      const timer = setTimeout(() => fail(netError('timeout', 'No se pudo abrir la sala a tiempo.')), timeoutMs);
      let peer;
      try {
        peer = newPeer(peerIdFor(this.code));
      } catch (e) {
        fail(e.type ? e : netError('browser-incompatible', e.message));
        return;
      }
      this.peer = peer;
      peer.on('open', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        } else {
          this.h.status?.('online');
        }
      });
      peer.on('connection', (conn) => this.accept(conn));
      peer.on('disconnected', () => {
        // Se cortó el contacto con el servidor de encuentro. Las conexiones
        // ya abiertas siguen funcionando; reintentamos para que puedan entrar más.
        if (this.closed) return;
        this.h.status?.('reconnecting');
        this.scheduleReconnect();
      });
      peer.on('error', (err) => {
        if (!settled) fail(err);
      });
    });
  }

  scheduleReconnect() {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      const p = this.peer;
      if (this.closed || !p || p.destroyed || !p.disconnected) return;
      try { p.reconnect(); } catch { /* reintenta abajo */ }
      this.scheduleReconnect();
    }, 2500);
  }

  accept(conn) {
    conn.on('open', () => {
      if (this.closed) { conn.close(); return; }
      this.conns.add(conn);
      this.h.connect?.(conn);
    });
    conn.on('data', (data) => {
      if (data && typeof data === 'object') this.h.message?.(conn, data);
    });
    conn.on('close', () => {
      if (this.conns.delete(conn)) this.h.disconnect?.(conn);
    });
    conn.on('error', () => { /* llega 'close' después */ });
  }

  send(conn, msg) {
    if (!conn?.open) return;
    try { conn.send(msg); } catch { /* conexión muriendo */ }
  }

  broadcast(msg) {
    for (const c of this.conns) this.send(c, msg);
  }

  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    for (const c of this.conns) { try { c.close(); } catch { /* nada */ } }
    this.conns.clear();
    try { this.peer?.destroy(); } catch { /* nada */ }
  }
}

export class ClientNet {
  constructor(code, handlers = {}) {
    this.code = code;
    this.h = handlers;
    this.peer = null;
    this.conn = null;
    this.closed = false;
  }

  connect(timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          this.close();
          reject(err);
        } else {
          resolve();
        }
      };
      const timer = setTimeout(() => finish(netError('timeout', 'Tiempo de espera agotado.')), timeoutMs);
      let peer;
      try {
        peer = newPeer();
      } catch (e) {
        finish(e.type ? e : netError('browser-incompatible', e.message));
        return;
      }
      this.peer = peer;
      peer.on('open', () => {
        if (this.closed) return;
        const conn = peer.connect(peerIdFor(this.code), { reliable: true, serialization: 'json' });
        this.conn = conn;
        conn.on('open', () => finish());
        conn.on('data', (d) => {
          if (d && typeof d === 'object') this.h.message?.(d);
        });
        conn.on('close', () => {
          if (!settled) finish(netError('closed', 'Se cerró la conexión.'));
          else this.lost();
        });
        conn.on('error', (err) => {
          if (!settled) finish(err);
        });
      });
      // Después de conectados, los errores del servidor de encuentro no
      // afectan la conexión directa; los cortes reales los detecta 'close'
      // o el vigilante de mensajes del jugador.
      peer.on('error', (err) => {
        if (!settled) finish(err);
      });
    });
  }

  lost() {
    if (this.closed) return;
    this.close();
    this.h.close?.();
  }

  send(msg) {
    const c = this.conn;
    if (!c?.open) return;
    try { c.send(msg); } catch { /* conexión muriendo */ }
  }

  close() {
    this.closed = true;
    try { this.conn?.close(); } catch { /* nada */ }
    try { this.peer?.destroy(); } catch { /* nada */ }
  }
}
