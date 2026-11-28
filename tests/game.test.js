import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HostGame, PHASE, PRESS_GRACE_MS, arbitrationWindow, cleanName } from '../js/game.js';
import { ClockSync } from '../js/clock.js';

function setup(config = {}, names = ['Ana', 'Beto', 'Caro']) {
  let t = 0;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const game = new HostGame({ code: 'ABCD', config: { answerSecs: 10, pressSecs: 8, pointsRight: 10, pointsWrong: 5, ...config }, now: clock.now });
  names.forEach((n) => game.join(n.toLowerCase(), n));
  return { game, clock };
}

const queueNames = (game) => game.publicState().queue.map((q) => q.name);
const winnerName = (game) => game.publicState().winner?.name;

test('gana el que tocó primero aunque su toque llegue después', () => {
  const { game, clock } = setup();
  game.startRound();
  clock.advance(500);
  assert.equal(game.buzz('ana', 1, 420), 'first'); // llega primero, pero tocó a los 420 ms
  clock.advance(90);
  assert.equal(game.buzz('beto', 1, 300), 'ok');   // llega después (más lag), pero tocó a los 300 ms
  assert.equal(game.decide().pid, 'beto');
  assert.equal(game.phase, PHASE.ANSWERING);
  assert.equal(game.publicState().winner.delay, 300);
  assert.deepEqual(queueNames(game), ['Ana']);
});

test('si tocan en el mismo milisegundo, gana el que llegó antes', () => {
  const { game, clock } = setup();
  game.startRound();
  clock.advance(300);
  game.buzz('beto', 1, 250);
  game.buzz('ana', 1, 250);
  assert.equal(game.decide().pid, 'beto');
});

test('un toque no puede ser anterior al inicio de la ronda ni posterior a su llegada', () => {
  const { game, clock } = setup();
  clock.advance(1000);
  game.startRound();
  clock.advance(200);
  game.buzz('ana', 1, 10);      // reloj mal sincronizado: dice que tocó antes de empezar
  game.buzz('beto', 1, 99_999); // dice que tocó en el futuro
  const [a, b] = game.buzzes;
  assert.deepEqual([a.at, b.at], [1000, 1200]);
});

test('reloj sincronizado: el celular que tocó primero gana aunque su mensaje llegue último', () => {
  // Celular: su reloj va 1000 ms adelantado y la red tarda 120 ms por tramo.
  // PC: su reloj va 300 ms atrasado y la red tarda 2 ms por tramo.
  const phone = new ClockSync();
  const pc = new ClockSync();
  phone.add(0, 0 + 120 + 1000, 240);
  pc.add(0, 0 + 2 - 300, 4);
  assert.equal(phone.offset(), 1000);
  assert.equal(pc.offset(), -300);

  const { game, clock } = setup({}, ['Celu', 'PC']);
  clock.advance(1000);
  game.startRound();                 // la ronda empieza a los 1000 ms del admin
  // El celular toca a los 1500 ms y la PC a los 1550 ms (hora real del admin).
  clock.advance(552);                // 1552: llega primero el de la PC
  assert.equal(game.buzz('pc', 1, pc.toHost(1550 - 300)), 'first');
  clock.advance(68);                 // 1620: llega el del celular
  assert.equal(game.buzz('celu', 1, phone.toHost(1500 + 1000)), 'ok');
  assert.equal(game.decide().pid, 'celu');
  assert.deepEqual(queueNames(game), ['PC']);
});

test('la sincronización se queda con la medición más rápida', () => {
  const c = new ClockSync(3);
  assert.equal(c.ready, false);
  assert.equal(c.toHost(500), null);
  c.add(0, 5000 + 150, 400);  // viaje lento y desparejo: estimación con error
  c.add(1000, 6000 + 10, 1020); // viaje rápido: estimación buena
  c.add(2000, 7000 + 90, 2100);
  assert.equal(c.offset(), 5000);
  assert.equal(c.toHost(5500), 500);
  c.add(3000, 0, 2000);       // medición imposible (vuelve antes de salir): se ignora
  assert.equal(c.samples.length, 3);
});

test('ignora toques fuera de ronda, de otra ronda o repetidos', () => {
  const { game } = setup();
  assert.equal(game.buzz('ana', 0, 100), null); // no hay ronda activa
  game.startRound();
  assert.equal(game.buzz('ana', 99, 100), null); // ronda equivocada
  assert.equal(game.buzz('x', 1, 100), null);    // jugador desconocido
  assert.equal(game.buzz('ana', 1, 100), 'first');
  assert.equal(game.buzz('ana', 1, 50), null);   // segundo toque
});

test('si nadie toca en el tiempo para tocar, la ronda termina', () => {
  const { game, clock } = setup();
  game.setNext({ pressSecs: 5 });
  game.startRound();
  clock.advance(5000);
  assert.equal(game.tick(), null); // margen para toques en camino
  clock.advance(PRESS_GRACE_MS);
  assert.equal(game.tick(), 'press-timeout');
  assert.equal(game.phase, PHASE.IDLE);
  assert.equal(game.summary.reason, 'noone');
  assert.equal(game.buzz('ana', 1, 100), null);
});

test('un toque en camino dentro del margen todavía cuenta', () => {
  const { game, clock } = setup();
  game.setNext({ pressSecs: 5 });
  game.startRound();
  clock.advance(5000 + PRESS_GRACE_MS - 1);
  assert.equal(game.buzz('ana', 1, 4990), 'first');
  clock.advance(10);
  assert.equal(game.tick(), null); // hay un toque: no termina por tiempo
  assert.equal(game.decide().pid, 'ana');
});

test('el tiempo para responder corre y al terminar pasa a puntuar', () => {
  const { game, clock } = setup({ answerSecs: 5 });
  game.startRound();
  game.buzz('ana', 1, 200);
  game.decide();
  clock.advance(4000);
  assert.equal(game.tick(), null);
  assert.equal(game.remaining(), 1000);
  clock.advance(1000);
  assert.equal(game.tick(), 'answer-timeout');
  assert.equal(game.phase, PHASE.JUDGING);
  assert.equal(game.timedOut, true);
});

test('el admin puede detener el tiempo antes y queda congelado', () => {
  const { game, clock } = setup({ answerSecs: 10 });
  game.startRound();
  game.buzz('ana', 1, 200);
  game.decide();
  clock.advance(3500);
  assert.ok(game.stopTimer());
  clock.advance(5000);
  assert.equal(game.phase, PHASE.JUDGING);
  assert.equal(game.remaining(), 6500);
});

test('correcto siempre termina la ronda, aunque haya fila', () => {
  const { game } = setup();
  game.startRound();
  game.buzz('ana', 1, 100);
  game.buzz('beto', 1, 200);
  game.decide();
  game.stopTimer();
  const r = game.award(10);
  assert.equal(r.outcome, 'end');
  assert.equal(game.phase, PHASE.IDLE);
  assert.equal(game.summary.reason, 'correct');
  assert.equal(game.players.get('ana').score, 10);
  assert.equal(game.players.get('beto').score, 0);
});

test('el monto se puede ajustar sin cambiar si fue correcto o incorrecto', () => {
  const { game } = setup();
  game.startRound();
  game.buzz('ana', 1, 100);
  game.buzz('beto', 1, 200);
  game.decide();
  game.stopTimer();
  assert.equal(game.award(-10, { correct: false }).outcome, 'next'); // error que resta 10
  assert.equal(winnerName(game), 'Beto');
  game.stopTimer();
  const r = game.award(0, { correct: true }); // correcto aunque le bajen los puntos a 0
  assert.equal(r.outcome, 'end');
  assert.equal(game.summary.reason, 'correct');
  assert.deepEqual([game.players.get('ana').score, game.players.get('beto').score], [-10, 0]);
});

test('si responde solo y nadie más toca, al terminar su respuesta termina la ronda', () => {
  const { game } = setup();
  game.startRound();
  game.buzz('ana', 1, 100);
  game.decide();
  game.stopTimer();
  const r = game.award(-5);
  assert.equal(r.outcome, 'end');
  assert.equal(game.phase, PHASE.IDLE);
  assert.equal(game.summary.reason, 'exhausted');
  assert.equal(game.buzz('beto', 1, 100), null); // ya no se puede tocar
});

test('incorrecto pasa al siguiente de la fila, en orden', () => {
  const { game, clock } = setup({ answerSecs: 10 });
  game.startRound();
  clock.advance(600);
  game.buzz('caro', 1, 500);
  game.buzz('ana', 1, 200);
  game.buzz('beto', 1, 350);
  assert.ok(game.allEligibleBuzzed());
  game.decide();
  assert.equal(winnerName(game), 'Ana');
  assert.deepEqual(queueNames(game), ['Beto', 'Caro']);

  clock.advance(10_000);
  game.tick();
  assert.equal(game.award(-5).outcome, 'next');
  assert.equal(winnerName(game), 'Beto');
  assert.equal(game.phase, PHASE.ANSWERING);
  assert.equal(game.remaining(), 10_000); // tiempo completo para el siguiente

  game.stopTimer();
  assert.equal(game.award(0).outcome, 'next'); // pasar sin restar
  assert.equal(winnerName(game), 'Caro');

  game.stopTimer();
  assert.equal(game.award(-5).outcome, 'end');
  assert.equal(game.phase, PHASE.IDLE);
  assert.deepEqual(game.summary.log.map((e) => `${e.name}${e.delta}`), ['Ana-5', 'Beto0', 'Caro-5']);
});

test('se puede tocar mientras otro responde para anotarse en la fila', () => {
  const { game, clock } = setup();
  game.startRound();
  game.buzz('ana', 1, 100);
  game.decide();
  clock.advance(2000);
  assert.equal(game.buzz('caro', 1, 2000), 'ok'); // se anota mientras Ana responde
  clock.advance(500);
  assert.equal(game.buzz('beto', 1, 2400), 'ok'); // tocó después que Caro
  assert.deepEqual(queueNames(game), ['Caro', 'Beto']);
  game.stopTimer();
  assert.equal(game.buzz('beto', 1, 2500), null); // terminado el tiempo de respuesta ya no se puede
  game.award(-5);
  assert.equal(winnerName(game), 'Caro');
});

test('no se puede tocar mientras el admin puntúa', () => {
  const { game } = setup();
  game.startRound();
  game.buzz('ana', 1, 100);
  game.decide();
  game.stopTimer();
  assert.equal(game.buzz('beto', 1, 100), null);
  game.award(-5);
  assert.equal(game.phase, PHASE.IDLE);
});

test('cada ronda puede valer distinto y tener otro tiempo para tocar', () => {
  const { game } = setup();
  game.setNext({ points: 20, pressSecs: 15 });
  game.startRound();
  let s = game.publicState();
  assert.equal(s.roundPoints, 20);
  assert.equal(s.pressTotalMs, 15_000);
  game.buzz('ana', 1, 100);
  game.decide();
  game.award(s.roundPoints);
  assert.equal(game.players.get('ana').score, 20);
  assert.equal(game.summary.points, 20);

  game.setNext({ points: 5 });
  game.startRound();
  s = game.publicState();
  assert.equal(s.roundPoints, 5);
  assert.equal(s.pressTotalMs, 15_000); // el tiempo para tocar quedó como estaba
});

test('el admin puede terminar la ronda en cualquier momento', () => {
  const { game } = setup();
  game.startRound();
  assert.ok(game.endRound());
  assert.equal(game.summary.reason, 'cancelled');
  game.startRound();
  game.buzz('ana', 2, 100);
  game.buzz('beto', 2, 200);
  game.decide();
  game.stopTimer();
  game.award(-5);
  assert.equal(winnerName(game), 'Beto');
  assert.ok(game.endRound()); // Beto no llega a responder
  assert.equal(game.summary.reason, 'ended');
  assert.equal(game.phase, PHASE.IDLE);
});

test('si se quita a quien responde, pasa el siguiente', () => {
  const { game } = setup();
  game.startRound();
  game.buzz('ana', 1, 100);
  game.buzz('beto', 1, 200);
  game.decide();
  game.remove('ana');
  assert.equal(winnerName(game), 'Beto');
  game.remove('beto');
  assert.equal(game.phase, PHASE.IDLE);
});

test('nombres repetidos y reconexión con el mismo nombre', () => {
  const { game } = setup({}, ['Ana']);
  assert.equal(game.join('b', ' ana ').name, 'ana 2');
  game.adjust('ana', 30);
  game.setOnline('ana', false);
  const back = game.join('a2', 'Ana'); // volvió desde otra pestaña
  assert.equal(back.score, 30);
  assert.equal(game.players.has('ana'), false);
  assert.equal(game.players.size, 2);
  assert.equal(cleanName('   muy     largo nombre de jugador   '), 'muy largo nombre de ');
});

test('ventana de arbitraje según la demora de red', () => {
  assert.equal(arbitrationWindow([]), 150);
  assert.equal(arbitrationWindow([20, 25]), 120);
  assert.equal(arbitrationWindow([20, 220]), 280);
  assert.equal(arbitrationWindow([10, 5000]), 600);
});

test('guardar y recuperar la sala', () => {
  const { game } = setup({ roomName: 'Trivia' }, ['Ana']);
  game.adjust('ana', 7);
  game.setNext({ points: 25, pressSecs: 6 });
  const copy = HostGame.fromJSON(JSON.parse(JSON.stringify(game.toJSON())));
  assert.equal(copy.code, 'ABCD');
  assert.equal(copy.config.roomName, 'Trivia');
  assert.deepEqual(copy.next, { points: 25, pressSecs: 6 });
  assert.equal(copy.players.get('ana').score, 7);
  assert.equal(copy.players.get('ana').online, false);
});
