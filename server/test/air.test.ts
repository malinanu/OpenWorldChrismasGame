import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { AIRFIELD, DOWN_TIME, FLY_COST, PLANES, getPlane, noseDir, shotHits } from '../src/air.ts';
import { SIGNUP_TOKENS } from '../src/tokens.ts';
import { connectPlayer, startServer } from './helpers.ts';

let s: Awaited<ReturnType<typeof startServer>>;
before(async () => (s = await startServer()));
after(async () => s.stop());

const player = (name: string) => connectPlayer(s, name);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
type P = Awaited<ReturnType<typeof player>>;
const pos = async (p: P, x: number, y: number, z: number, yaw = 0, pitch = 0) => {
  p.send({ t: 'state', x, y, z, yaw, a: 'idle', pi: pitch, ro: 0 });
  await wait(60);
};
/** Board on the apron, then jump to a spot in the sky (boarding allows the move to the runway). */
const board = async (p: P, plane: string, x: number, y: number, z: number, yaw = 0) => {
  await pos(p, AIRFIELD.x, 0, AIRFIELD.z);
  p.send({ t: 'fly', p: plane });
  await p.wait((m) => m.t === 'pilot' && m.id === p.id && m.p === plane);
  await pos(p, x, y, z, yaw);
};
const fire = (p: P, o: number[], d: number[]) => p.send({ t: 'fire', o, d });

test('the shot maths', () => {
  assert.equal(shotHits([0, 0, 0], [0, 0, 1], [0, 0, 50], 3, 100), 50, 'straight ahead');
  assert.equal(shotHits([0, 0, 0], [0, 0, 1], [2, 0, 50], 3, 100), 50, 'a little to the side still hits');
  assert.equal(shotHits([0, 0, 0], [0, 0, 1], [5, 0, 50], 3, 100), null, 'too far to the side');
  assert.equal(shotHits([0, 0, 0], [0, 0, 1], [0, 0, -50], 3, 100), null, 'behind');
  assert.equal(shotHits([0, 0, 0], [0, 0, 1], [0, 0, 150], 3, 100), null, 'out of range');
  const n = noseDir(Math.PI / 2, 0);
  assert.ok(Math.abs(n[0] - 1) < 1e-9 && Math.abs(n[2]) < 1e-9, 'yaw π/2 faces +x');
  assert.ok(noseDir(0, 0.5)[1] > 0.4, 'pitch up points up');
  for (const p of PLANES) {
    const dps = p.damage / p.interval;
    assert.ok(dps > 25 && dps < 50, `${p.id} damage per second ${dps.toFixed(1)}`);
  }
});

test('boarding only on the apron, and a pilot can fly fast and high', async () => {
  const far = await player('walker');
  const welcome = await far.wait((m) => m.t === 'welcome');
  assert.equal(welcome.air.planes.length, PLANES.length, 'the client gets the plane table');
  await pos(far, 0, 0, 0);
  far.send({ t: 'fly', p: 'robin' });
  await wait(150);
  assert.ok(!far.msgs.some((m) => m.t === 'pilot'), 'not at the airfield: refused');
  far.ws.close();
  const a = await player('pia');
  await pos(a, AIRFIELD.x, 0, AIRFIELD.z);
  a.send({ t: 'fly', p: 'jumbo' });
  await wait(150);
  assert.ok(!a.msgs.some((m) => m.t === 'pilot'), 'no such plane: refused');
  a.send({ t: 'fly', p: 'robin' });
  const pilot = await a.wait((m) => m.t === 'pilot' && m.id === a.id);
  assert.equal(pilot.hp, getPlane('robin')!.hp);
  // To the runway, then 4 m up and 5 m along in 0.1 s: fine for a plane.
  await pos(a, AIRFIELD.runwayX, 0, -40);
  await pos(a, AIRFIELD.runwayX, 4, -35);
  await wait(150);
  const snap = [...a.msgs].reverse().find((m) => m.t === 'snap');
  const me = snap.p.find((r: any[]) => r[0] === a.id);
  assert.equal(me[3], -35, 'the move was accepted');
  assert.equal(me[10], 1, 'the snapshot says which plane');
  assert.equal(me[13], getPlane('robin')!.hp, 'and its health');
  // Climbing out.
  a.send({ t: 'fly', p: null });
  await a.wait((m) => m.t === 'pilot' && m.id === a.id && m.p === null);
  a.ws.close();
});

test('taking off costs a token; with none left the player stays on foot', async () => {
  const balance = async (id: number) => Number(((await s.pool.query('SELECT tokens FROM users WHERE id = ?', [id])) as any)[0][0].tokens);
  const a = await player('tia');
  const welcome = await a.wait((m) => m.t === 'welcome');
  assert.equal(welcome.air.cost, FLY_COST, 'the client is told what a flight costs');
  assert.equal(await balance(a.id), SIGNUP_TOKENS, 'a new account starts with the free tokens');
  await pos(a, AIRFIELD.x, 0, AIRFIELD.z);
  a.send({ t: 'fly', p: 'hawk' });
  await a.wait((m) => m.t === 'pilot' && m.id === a.id && m.p === 'hawk');
  assert.equal((await a.wait((m) => m.t === 'tokens')).n, SIGNUP_TOKENS - FLY_COST);
  const ledger = ((await s.pool.query("SELECT delta, reason, ref FROM token_ledger WHERE user_id = ? ORDER BY id DESC LIMIT 1", [a.id])) as any)[0][0];
  assert.deepEqual([ledger.delta, ledger.reason, ledger.ref], [-FLY_COST, 'flight', 'hawk']);
  // Asking again while already flying is ignored: no second charge.
  a.send({ t: 'fly', p: 'robin' });
  await wait(150);
  assert.equal(await balance(a.id), SIGNUP_TOKENS - FLY_COST, 'no second charge');
  a.send({ t: 'fly', p: null });
  await a.wait((m) => m.t === 'pilot' && m.id === a.id && m.p === null);

  await s.pool.query('UPDATE users SET tokens = 0 WHERE id = ?', [a.id]);
  const pilots = a.msgs.filter((m) => m.t === 'pilot' && m.p).length;
  await pos(a, AIRFIELD.x, 0, AIRFIELD.z);
  a.send({ t: 'fly', p: 'robin' });
  const err = await a.wait((m) => m.t === 'fly_err');
  assert.deepEqual([err.code, err.need, err.have], ['no_tokens', FLY_COST, 0]);
  await wait(150);
  assert.equal(a.msgs.filter((m) => m.t === 'pilot' && m.p).length, pilots, 'not let on board');
  a.ws.close();
});

test('shooting: a hit in front, misses to the side and behind, and the rate of fire is enforced', async () => {
  const a = await player('ace');
  const b = await player('bob');
  await board(a, 'robin', 0, 80, 0, 0); // facing +z
  await board(b, 'hawk', 0, 80, 60, 0);
  await pos(b, 0, 80, 60);
  await pos(b, 0, 80, 60);
  a.msgs.length = 0;
  fire(a, [0, 80, 2], [0, 0, 1]);
  const hit = await a.wait((m) => m.t === 'airhit');
  assert.equal(hit.to, b.id);
  assert.equal(hit.d, getPlane('robin')!.damage);
  assert.equal(hit.hp, getPlane('hawk')!.hp - getPlane('robin')!.damage);
  await b.wait((m) => m.t === 'shot' && m.id === a.id);

  a.msgs.length = 0;
  fire(a, [0, 80, 2], [0, 0, 1]);
  fire(a, [0, 80, 2], [0, 0, 1]); // too soon after the last
  await wait(300);
  assert.equal(a.msgs.filter((m) => m.t === 'airhit').length, 1, 'one shot per interval');

  a.msgs.length = 0;
  b.msgs.length = 0;
  await wait(120);
  fire(a, [0, 80, 2], [Math.sin(0.5), 0, Math.cos(0.5)]); // 29° off the nose
  await wait(120);
  fire(a, [0, 80, 2], [0.2, 0, Math.sqrt(1 - 0.04)]); // within the aim slack, but misses b
  await wait(120);
  fire(a, [30, 80, 2], [0, 0, 1]); // not from a's guns
  await wait(300);
  assert.ok(!a.msgs.some((m) => m.t === 'airhit'), 'no hits');
  assert.equal(a.msgs.filter((m) => m.t === 'shot').length, 0, 'the shooter does not get their own shots back');
  assert.equal(b.msgs.filter((m) => m.t === 'shot' && m.id === a.id).length, 1, 'the off-nose and far-away shots were refused');

  // Ground players can't shoot, and planes don't get hit by snowballs.
  a.ws.close();
  b.ws.close();
});

test('shot down: the pilot is out for a while, and a crash after a hit counts for the attacker', async () => {
  const a = await player('red');
  const b = await player('blue');
  await board(a, 'hawk', 0, 90, 0, 0);
  await board(b, 'robin', 0, 90, 40, 0);
  for (let i = 0; i < 2; i++) await pos(b, 0, 90, 40);
  const shots = Math.ceil(getPlane('robin')!.hp / getPlane('hawk')!.damage);
  for (let i = 0; i < shots; i++) {
    fire(a, [0, 90, 2], [0, 0, 1]);
    await pos(a, 0, 90, 0);
    await wait(100);
    await pos(b, 0, 90, 40);
  }
  const down = await b.wait((m) => m.t === 'downed' && m.id === b.id, 4000);
  assert.equal(down.by, a.id);
  assert.equal(down.p, 'robin');
  // Can't board again straight away.
  await pos(b, AIRFIELD.x, 0, AIRFIELD.z);
  b.send({ t: 'fly', p: 'robin' });
  await wait(200);
  assert.ok(!b.msgs.some((m) => m.t === 'pilot' && m.id === b.id && m.p === 'robin' && b.msgs.indexOf(m) > b.msgs.indexOf(down)), 'still down');
  await wait(DOWN_TIME * 1000);
  b.msgs.length = 0;
  await board(b, 'robin', 0, 90, 40);
  for (let i = 0; i < 2; i++) await pos(b, 0, 90, 40);
  a.msgs.length = 0;
  fire(a, [0, 90, 2], [0, 0, 1]);
  await a.wait((m) => m.t === 'airhit' && m.to === b.id);
  b.send({ t: 'crash' });
  const crash = await a.wait((m) => m.t === 'downed' && m.id === b.id && m.crash === 1);
  assert.equal(crash.by, a.id, 'crashing while being shot at counts for the shooter');
  // A crash with nobody chasing counts for no one.
  a.send({ t: 'crash' });
  const own = await b.wait((m) => m.t === 'downed' && m.id === a.id);
  assert.equal(own.by, null);
  a.ws.close();
  b.ws.close();
});
