import type { IncomingMessage, Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  AFK_SECONDS,
  type ArenaId,
  arenaIndex,
  facing,
  fightCost,
  fightTables,
  getArena,
  getWeapon,
  insideArena,
  KO_TIME,
  LEAVE_MARGIN,
  LIVES,
  MAX_HP,
  REGEN_DELAY,
  REGEN_RATE,
  SHIELD_TIME,
  spawnPoints,
  swingHits,
  type Weapon,
  weaponIndex,
} from './arena.ts';
import { AIM_SLACK, airTables, CEILING, DOWN_TIME, FLY_COST, getPlane, HIT_SLACK, MUZZLE_SLACK, nearAirfield, noseDir, type Plane, planeIndex, REWIND, shotHits } from './air.ts';
import type { Auth, User } from './auth.ts';
import type { Progress } from './progress.ts';
import type { Tokens } from './tokens.ts';

/**
 * The shared village over WebSocket (`/ws?token=…`).
 *
 * Players are grouped into rooms of up to ROOM_SIZE. Each client sends its state ~10×/s; the
 * server broadcasts a snapshot of the room 10×/s. Snowballs are simulated here (same ballistic
 * maths as the client) and only the server decides hits, so a modified client can't fake them.
 *
 * Fight zones (src/arena.ts): a player standing inside the boxing ring or the sword arena can join
 * with a weapon, then swing at the others inside. The server checks reach, arc, cooldown, guard
 * and health; the clients only draw it.
 *
 * The airfield (src/air.ts): a player on the apron can board a plane and fly. Shots are checked
 * against the server's copy of every plane (including where each was a moment ago, which is what
 * the shooter saw); hits land after the shell's flight time.
 *
 * Client → server: {t:'state',x,y,z,yaw,a,busy,pi?,ro?} · {t:'throw',o:[x,y,z],v:[x,y,z]}
 *                  · {t:'arena',a:'boxing'|'sword'|null,w} · {t:'attack'}
 *                  · {t:'fly',p:planeId|null} · {t:'fire',o:[x,y,z],d:[x,y,z]} · {t:'crash'}
 * Server → client: welcome · join · leave · snap · throw · hit
 *                  · fighter · swing · melee · ko · respawn
 *                  · pilot · shot · airhit · downed · fly_err (no tokens to take off)
 */

export const ROOM_SIZE = 30;
const SNAP_HZ = 10;
const SIM_HZ = 30;
export const GRAVITY = 20;
const BALL_LIFE = 1.6;
const BALL_RADIUS = 0.25;
/** Player hit capsule: from the feet + 0.2 m to + 1.7 m, this thick. */
const BODY_RADIUS = 0.5;
const MAX_THROW_SPEED = 36;
const THROW_COOLDOWN = 0.45;
const MAX_RUN_SPEED = 30;
const ANIMS = new Set(['idle', 'walk', 'run', 'jump', 'scoop', 'throw', 'cheer', 'guard']);
const clock = () => performance.now() / 1000;

interface PlayerState {
  x: number;
  y: number;
  z: number;
  yaw: number;
  a: string;
  /** In a mini-game: shown as busy and can't be hit. */
  busy: boolean;
  at: number;
  /** Flying: the nose's pitch and the wings' roll (radians). */
  pitch: number;
  roll: number;
}

interface Conn {
  ws: WebSocket;
  user: User;
  room: Room;
  state: PlayerState | null;
  lastThrow: number;
  alive: boolean;
  /** Fight zone state: which arena and weapon, and the fight bookkeeping (clock seconds). */
  arena: ArenaId | null;
  weapon: Weapon | null;
  hp: number;
  lastAttack: number;
  lastHurt: number;
  koUntil: number;
  shieldUntil: number;
  swings: number;
  /** Knock-outs left on this paid entry. */
  lives: number;
  /** Waiting for the token payment to go through (no second join meanwhile). */
  paying: boolean;
  /** The airfield: the plane being flown, its health, the last shot, and shot down until. */
  plane: Plane | null;
  php: number;
  lastShot: number;
  downUntil: number;
  /** Counts flights, so a shell fired at an earlier flight doesn't hit the next one. */
  sortie: number;
  /** Who hit this plane last and when (a crash while being chased counts for them). */
  lastHitBy: { c: Conn; at: number } | null;
  /** Recent positions (flying), to test shots against where a plane was a moment ago. */
  trail: { x: number; y: number; z: number; at: number }[];
}

interface Ball {
  k: number;
  from: Conn;
  p: [number, number, number];
  v: [number, number, number];
  age: number;
}

interface Room {
  id: number;
  players: Map<number, Conn>;
  balls: Ball[];
}

const finite = (...n: unknown[]) => n.every((v) => typeof v === 'number' && Number.isFinite(v));
const r2 = (n: number) => Math.round(n * 100) / 100;
const profile = (u: User) => ({ id: u.id, name: u.username, char: u.characterId });

export class Realtime {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 2048 });
  private readonly rooms: Room[] = [];
  private readonly byUser = new Map<number, Conn>();
  private nextRoom = 1;
  private nextBall = 1;
  private timers: NodeJS.Timeout[] = [];
  private readonly auth: Auth;
  private readonly progress: Progress;

  private readonly tokens: Tokens;

  constructor(auth: Auth, progress: Progress, tokens: Tokens) {
    this.auth = auth;
    this.progress = progress;
    this.tokens = tokens;
  }

  /** A balance changed outside the game (a pack was bought): tell the player if they're here. */
  tokensChanged(userId: number, n: number) {
    const c = this.byUser.get(userId);
    if (c) this.send(c, { t: 'tokens', n });
  }

  attach(server: Server) {
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname !== '/ws') return socket.destroy();
      void this.auth.userForToken(url.searchParams.get('token')).then(
        (user) => {
          if (!user || !user.username) {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            return socket.destroy();
          }
          this.wss.handleUpgrade(req, socket, head, (ws) => this.join(ws, user, req));
        },
        () => socket.destroy(),
      );
    });
    this.timers.push(
      setInterval(() => this.snapshot(), 1000 / SNAP_HZ),
      setInterval(() => this.simulate(1 / SIM_HZ), 1000 / SIM_HZ),
      setInterval(() => this.heartbeat(), 20_000),
    );
  }

  close() {
    this.timers.forEach(clearInterval);
    for (const c of this.byUser.values()) {
      c.ws.close(1001, 'server shutting down');
      // A client that never answers the close would keep the server from stopping.
      setTimeout(() => c.ws.terminate(), 500).unref();
    }
    this.wss.close();
  }

  /** Counts for health checks and the future admin panel. */
  get info() {
    return { players: this.byUser.size, rooms: this.rooms.map((r) => ({ id: r.id, players: r.players.size })) };
  }

  /** A player renamed or picked another character: refresh them for everyone in their room. */
  updateProfile(user: User) {
    const c = this.byUser.get(user.id);
    if (!c) return;
    c.user = user;
    this.broadcast(c.room, { t: 'join', p: profile(user) });
  }

  // ---------------------------------------------------------------- connections

  private join(ws: WebSocket, user: User, _req: IncomingMessage) {
    // One connection per account: a new tab or device replaces the old one.
    const old = this.byUser.get(user.id);
    if (old) {
      this.leave(old);
      old.ws.close(4000, 'replaced');
    }
    const room = this.rooms.find((r) => r.players.size < ROOM_SIZE) ?? this.newRoom();
    const conn: Conn = { ws, user, room, state: null, lastThrow: 0, alive: true, arena: null, weapon: null, hp: MAX_HP, lastAttack: 0, lastHurt: 0, koUntil: 0, shieldUntil: 0, swings: 0, lives: 0, paying: false, plane: null, php: 0, lastShot: 0, downUntil: 0, sortie: 0, lastHitBy: null, trail: [] };
    room.players.set(user.id, conn);
    this.byUser.set(user.id, conn);
    this.send(conn, { t: 'welcome', id: user.id, room: room.id, players: [...room.players.values()].map((c) => profile(c.user)), fight: fightTables(), air: airTables() });
    this.broadcast(room, { t: 'join', p: profile(user) }, user.id);

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (msg.t === 'state') this.onState(conn, msg);
      else if (msg.t === 'throw') this.onThrow(conn, msg);
      else if (msg.t === 'arena') void this.onArena(conn, msg).catch(() => this.send(conn, { t: 'arena_err', code: 'server' }));
      else if (msg.t === 'attack') this.onAttack(conn);
      else if (msg.t === 'fly') void this.onFly(conn, msg).catch(() => this.send(conn, { t: 'fly_err', code: 'server' }));
      else if (msg.t === 'fire') this.onFire(conn, msg);
      else if (msg.t === 'crash') this.onCrash(conn);
    });
    ws.on('pong', () => (conn.alive = true));
    ws.on('close', () => this.byUser.get(user.id) === conn && this.leave(conn));
    ws.on('error', () => ws.terminate());
  }

  private leave(conn: Conn) {
    const { room, user } = conn;
    if (room.players.get(user.id) !== conn) return;
    room.players.delete(user.id);
    this.byUser.delete(user.id);
    this.broadcast(room, { t: 'leave', id: user.id });
    if (room.players.size === 0) this.rooms.splice(this.rooms.indexOf(room), 1);
  }

  private newRoom(): Room {
    const room: Room = { id: this.nextRoom++, players: new Map(), balls: [] };
    this.rooms.push(room);
    return room;
  }

  private heartbeat() {
    for (const c of this.byUser.values()) {
      if (!c.alive) {
        c.ws.terminate();
        continue;
      }
      c.alive = false;
      c.ws.ping();
    }
  }

  // ---------------------------------------------------------------- messages

  private onState(c: Conn, m: Record<string, unknown>) {
    const { x, y, z, yaw } = m;
    if (!finite(x, y, z, yaw)) return;
    const [px, py, pz] = [x as number, y as number, z as number];
    const plane = c.plane;
    if (Math.abs(px) > 300 || Math.abs(pz) > 300 || py < -30 || py > (plane ? CEILING + 20 : 120)) return;
    const now = clock();
    const prev = c.state;
    // Faster than anyone can run (or the plane can fly) means a modified client; ignore it (a long gap allows a respawn).
    if (prev && now - prev.at < 3) {
      const moved = plane ? Math.hypot(px - prev.x, py - prev.y, pz - prev.z) : Math.hypot(px - prev.x, pz - prev.z);
      if (moved > (plane ? plane.maxSpeed * 1.4 : MAX_RUN_SPEED) * (now - prev.at) + (plane ? 8 : 4)) return;
    }
    const a = typeof m.a === 'string' && ANIMS.has(m.a) ? m.a : 'idle';
    const angle = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(-Math.PI, Math.min(Math.PI, v)) : 0);
    c.state = { x: px, y: py, z: pz, yaw: yaw as number, a, busy: m.busy === true, at: now, pitch: plane ? angle(m.pi) : 0, roll: plane ? angle(m.ro) : 0 };
    if (plane) {
      c.trail.push({ x: px, y: py, z: pz, at: now });
      if (c.trail.length > 10) c.trail.shift();
    }
  }

  private onThrow(c: Conn, m: Record<string, unknown>) {
    const o = m.o as number[];
    const v = m.v as number[];
    if (!Array.isArray(o) || !Array.isArray(v) || o.length !== 3 || v.length !== 3 || !finite(...o, ...v)) return;
    const s = c.state;
    const now = clock();
    if (!s || s.busy || c.arena || c.plane || now - c.lastThrow < THROW_COOLDOWN) return;
    // The ball must start at the thrower's hand and not be faster than an arm can throw.
    if (Math.hypot(o[0] - s.x, o[2] - s.z) > 2.5 || o[1] - s.y < -0.5 || o[1] - s.y > 3) return;
    if (Math.hypot(v[0], v[1], v[2]) > MAX_THROW_SPEED) return;
    c.lastThrow = now;
    const ball: Ball = { k: this.nextBall++, from: c, p: [o[0], o[1], o[2]], v: [v[0], v[1], v[2]], age: 0 };
    c.room.balls.push(ball);
    this.broadcast(c.room, { t: 'throw', id: c.user.id, k: ball.k, o: o.map(r2), v: v.map(r2) }, c.user.id);
  }

  // ---------------------------------------------------------------- fight zones

  /**
   * Join a fight zone with a weapon, or leave it with `a: null`. Joining costs tokens (more for a
   * premium weapon) and lasts LIVES knock-outs; changing weapon means leaving and paying again.
   */
  private async onArena(c: Conn, m: Record<string, unknown>) {
    if (m.a === null || m.a === undefined) return this.leaveArena(c);
    const arena = getArena(m.a);
    const weapon = getWeapon(m.w);
    const s = c.state;
    if (!arena || !weapon || weapon.arena !== arena.id || !s || s.busy || c.paying || c.plane) return;
    if (!insideArena(arena, s.x, s.z, 1)) return;
    if (c.arena) return; // already fighting: leave first
    const cost = fightCost(weapon);
    c.paying = true;
    let balance: number | null;
    try {
      balance = await this.tokens.spend(c.user.id, cost, 'fight', `${arena.id}:${weapon.id}`);
    } finally {
      c.paying = false;
    }
    if (balance === null) {
      this.send(c, { t: 'arena_err', code: 'no_tokens', need: cost, have: await this.tokens.balance(c.user.id) });
      return;
    }
    this.send(c, { t: 'tokens', n: balance });
    // Gone while paying (closed the tab): the token is spent, like walking out.
    if (this.byUser.get(c.user.id) !== c) return;
    c.arena = arena.id;
    c.weapon = weapon;
    c.hp = MAX_HP;
    c.lives = LIVES;
    c.lastHurt = 0;
    c.koUntil = 0;
    c.shieldUntil = clock() + 1;
    this.broadcast(c.room, { t: 'fighter', id: c.user.id, a: arena.id, w: weapon.id, hp: MAX_HP, lives: LIVES });
  }

  private leaveArena(c: Conn, why?: 'out') {
    if (!c.arena) return;
    c.arena = null;
    c.weapon = null;
    c.hp = MAX_HP;
    c.koUntil = 0;
    c.lives = 0;
    this.broadcast(c.room, { t: 'fighter', id: c.user.id, a: null, w: null, hp: MAX_HP, ...(why ? { why } : {}) });
  }

  /** A swing: everyone sees it; whoever is inside its reach and arc takes the hit. */
  private onAttack(c: Conn) {
    const s = c.state;
    const w = c.weapon;
    const now = clock();
    if (!s || !w || !c.arena || s.busy || c.koUntil > now) return;
    // The client waits a full cooldown; the server allows a little less for network jitter.
    if (now - c.lastAttack < w.cooldown * 0.85) return;
    c.lastAttack = now;
    c.swings++;
    this.broadcast(c.room, { t: 'swing', id: c.user.id, w: w.id, n: c.swings }, c.user.id);
    for (const target of c.room.players.values()) {
      const ts = target.state;
      if (target === c || target.arena !== c.arena || !ts || target.koUntil > now || target.shieldUntil > now) continue;
      if (Math.abs(ts.y - s.y) > 1.5 || !swingHits(s, ts, w)) continue;
      this.hurt(c, target, w, now);
    }
  }

  private hurt(from: Conn, to: Conn, w: Weapon, now: number) {
    const fs = from.state!;
    const ts = to.state!;
    // Guarding cuts the damage (by the guarder's weapon) and cancels the shove, but only against
    // swings from the front.
    const blocked = ts.a === 'guard' && facing(ts, fs);
    const d = Math.max(1, Math.round(w.damage * (blocked ? 1 - (to.weapon?.guard ?? 0.7) : 1)));
    to.hp = Math.max(0, to.hp - d);
    to.lastHurt = now;
    const dx = ts.x - fs.x;
    const dz = ts.z - fs.z;
    const len = Math.hypot(dx, dz) || 1;
    const k = blocked ? 0 : w.knock;
    this.broadcast(from.room, {
      t: 'melee',
      from: from.user.id,
      to: to.user.id,
      w: w.id,
      d,
      hp: Math.round(to.hp),
      kb: [r2((dx / len) * k), r2((dz / len) * k)],
      blk: blocked ? 1 : 0,
      at: [r2(ts.x), r2(ts.y + 1.1), r2(ts.z)],
    });
    if (to.hp <= 0) {
      to.koUntil = now + KO_TIME;
      to.lives = Math.max(0, to.lives - 1);
      this.broadcast(from.room, { t: 'ko', from: from.user.id, to: to.user.id, w: w.id, lives: to.lives });
      void this.progress.recordKo(from.user.id, to.user.id).catch(() => {});
    }
  }

  /** Every tick: fighters who left the ring or went quiet are dropped, knocked-out ones get back up, the rest heal. */
  private fightTick(dt: number) {
    const now = clock();
    for (const c of this.byUser.values()) {
      if (!c.arena) continue;
      const arena = getArena(c.arena)!;
      const s = c.state;
      if (!s || s.busy || now - s.at > AFK_SECONDS || !insideArena(arena, s.x, s.z, LEAVE_MARGIN)) {
        this.leaveArena(c);
        continue;
      }
      if (c.hp <= 0) {
        // Back up for another round, or out of the fight when the paid lives are used up.
        if (now >= c.koUntil) c.lives > 0 ? this.getUp(c, arena, now) : this.leaveArena(c, 'out');
      } else if (c.hp < MAX_HP && now - c.lastHurt > REGEN_DELAY) {
        c.hp = Math.min(MAX_HP, c.hp + REGEN_RATE * dt);
      }
    }
  }

  /** Back on their feet at the spot farthest from the other fighters, protected for a moment. */
  private getUp(c: Conn, arena: NonNullable<ReturnType<typeof getArena>>, now: number) {
    const others = [...c.room.players.values()].filter((o) => o !== c && o.arena === arena.id && o.hp > 0 && o.state);
    let best = spawnPoints(arena)[0];
    let bestD = -1;
    for (const p of spawnPoints(arena)) {
      const d = Math.min(99, ...others.map((o) => Math.hypot(o.state!.x - p[0], o.state!.z - p[1])));
      if (d > bestD) {
        best = p;
        bestD = d;
      }
    }
    c.hp = MAX_HP;
    c.lastHurt = 0;
    c.shieldUntil = now + SHIELD_TIME;
    // Move the server's copy too, so the client's jump to the spot isn't taken for cheating.
    if (c.state) Object.assign(c.state, { x: best[0], z: best[1], at: now });
    this.broadcast(c.room, { t: 'respawn', id: c.user.id, at: [r2(best[0]), r2(best[1])], yaw: r2(Math.atan2(arena.x - best[0], arena.z - best[1])) });
  }

  // ---------------------------------------------------------------- the airfield

  /**
   * Board a plane on the apron (`p`: its id), or climb out after landing (`p: null`). Taking off
   * costs FLY_COST tokens; without them the answer is `fly_err` and the player stays on foot.
   */
  private async onFly(c: Conn, m: Record<string, unknown>) {
    const s = c.state;
    if (m.p === null || m.p === undefined) {
      if (!c.plane) return;
      c.plane = null;
      c.trail = [];
      this.broadcast(c.room, { t: 'pilot', id: c.user.id, p: null });
      return;
    }
    const plane = getPlane(m.p);
    if (!plane || !s || s.busy || c.arena || c.plane || c.paying || c.downUntil > clock() || !nearAirfield(s.x, s.z, 3)) return;
    c.paying = true;
    let balance: number | null;
    try {
      balance = await this.tokens.spend(c.user.id, FLY_COST, 'flight', plane.id);
    } finally {
      c.paying = false;
    }
    if (balance === null) {
      this.send(c, { t: 'fly_err', code: 'no_tokens', need: FLY_COST, have: await this.tokens.balance(c.user.id) });
      return;
    }
    this.send(c, { t: 'tokens', n: balance });
    // Gone while paying (closed the tab): the token is spent, like walking out of a fight.
    if (this.byUser.get(c.user.id) !== c || c.plane || c.arena) return;
    c.plane = plane;
    c.php = plane.hp;
    c.lastShot = 0;
    c.sortie++;
    c.lastHitBy = null;
    c.trail = [];
    if (c.state) c.state.at = -Infinity; // the client moves the player to the runway: not a cheat (0 would still be "recent" on a freshly started server)
    this.broadcast(c.room, { t: 'pilot', id: c.user.id, p: plane.id, hp: plane.hp });
  }

  /** One shot along `d` from `o`. Checked against where the shooter is, then against every other plane. */
  private onFire(c: Conn, m: Record<string, unknown>) {
    const o = m.o as number[];
    const d = m.d as number[];
    const s = c.state;
    const plane = c.plane;
    const now = clock();
    if (!plane || !s || c.downUntil > now || !Array.isArray(o) || !Array.isArray(d) || o.length !== 3 || d.length !== 3 || !finite(...o, ...d)) return;
    if (now - c.lastShot < plane.interval * 0.8) return;
    const len = Math.hypot(d[0], d[1], d[2]);
    if (len < 0.9 || len > 1.1) return;
    const dir = d.map((v) => v / len);
    // From the plane's guns (where it should be by now), roughly along its nose.
    const [ex, ey, ez] = this.seenAt(c, now)[0];
    if (Math.hypot(o[0] - ex, o[1] - ey, o[2] - ez) > MUZZLE_SLACK) return;
    const nose = noseDir(s.yaw, s.pitch);
    if (dir[0] * nose[0] + dir[1] * nose[1] + dir[2] * nose[2] < Math.cos((AIM_SLACK * Math.PI) / 180)) return;
    c.lastShot = now;
    this.broadcast(c.room, { t: 'shot', id: c.user.id, o: o.map(r2), d: dir.map((v) => Math.round(v * 1000) / 1000) }, c.user.id);
    // The nearest plane on the shot's line, where it is now or where the shooter saw it.
    let best: { target: Conn; along: number; at: number[] } | null = null;
    for (const target of c.room.players.values()) {
      const tp = target.plane;
      const ts = target.state;
      if (target === c || !tp || !ts || target.downUntil > now) continue;
      for (const at of this.seenAt(target, now)) {
        const along = shotHits(o, dir, at, tp.hitRadius + HIT_SLACK, plane.range);
        if (along !== null && (!best || along < best.along)) best = { target, along, at };
      }
    }
    if (!best) return;
    const { target, along } = best;
    const sortie = target.sortie;
    const hitAt = [o[0] + dir[0] * along, o[1] + dir[1] * along, o[2] + dir[2] * along];
    // The shell takes a moment to get there.
    setTimeout(() => {
      if (target.sortie !== sortie || !target.plane || target.downUntil > clock() || c.room.players.get(target.user.id) !== target) return;
      this.airHit(c, target, plane, hitAt);
    }, (along / plane.shellSpeed) * 1000).unref();
  }

  /** Where a plane is now (from its last two positions) and where it was REWIND seconds ago. */
  private seenAt(c: Conn, now: number): number[][] {
    const s = c.state!;
    const t = c.trail;
    const out: number[][] = [];
    if (t.length >= 2) {
      const [a, b] = [t[t.length - 2], t[t.length - 1]];
      const k = Math.min(0.3, now - b.at) / Math.max(0.02, b.at - a.at);
      out.push([b.x + (b.x - a.x) * k, b.y + (b.y - a.y) * k, b.z + (b.z - a.z) * k]);
      const past = t.reduce((p, q) => (Math.abs(q.at - (now - REWIND)) < Math.abs(p.at - (now - REWIND)) ? q : p));
      out.push([past.x, past.y, past.z]);
    } else out.push([s.x, s.y, s.z]);
    return out;
  }

  private airHit(from: Conn, to: Conn, plane: Plane, at: number[]) {
    to.php = Math.max(0, to.php - plane.damage);
    to.lastHitBy = { c: from, at: clock() };
    this.broadcast(to.room, { t: 'airhit', from: from.user.id, to: to.user.id, d: plane.damage, hp: Math.round(to.php), at: at.map(r2) });
    if (to.php <= 0) this.downed(to, from);
  }

  /** Flew into the ground or a house. If someone hit them in the last few seconds, it's their win. */
  private onCrash(c: Conn) {
    if (!c.plane) return;
    const by = c.lastHitBy && clock() - c.lastHitBy.at < 6 && c.room.players.get(c.lastHitBy.c.user.id) === c.lastHitBy.c ? c.lastHitBy.c : null;
    this.downed(c, by, true);
  }

  private downed(c: Conn, by: Conn | null, crash = false) {
    const s = c.state;
    const plane = c.plane;
    if (!plane) return;
    c.plane = null;
    c.php = 0;
    c.trail = [];
    c.lastHitBy = null;
    c.downUntil = clock() + DOWN_TIME;
    if (s) s.at = -Infinity; // they walk back in at the airfield: not a cheat
    this.broadcast(c.room, { t: 'downed', id: c.user.id, by: by?.user.id ?? null, p: plane.id, crash: crash ? 1 : 0, at: s ? [r2(s.x), r2(s.y), r2(s.z)] : null });
  }

  // ---------------------------------------------------------------- simulation

  private simulate(dt: number) {
    this.fightTick(dt);
    for (const room of this.rooms) {
      if (!room.balls.length) continue;
      const floor = Math.min(...[...room.players.values()].map((c) => c.state?.y ?? 0)) - 2;
      room.balls = room.balls.filter((b) => {
        b.age += dt;
        b.v[1] -= GRAVITY * dt;
        for (let i = 0; i < 3; i++) b.p[i] += b.v[i] * dt;
        if (b.age > BALL_LIFE || b.p[1] < floor) return false;
        for (const target of room.players.values()) {
          const s = target.state;
          if (target === b.from || !s || s.busy || target.arena || target.plane) continue; // fighters and pilots aren't hit by snowballs
          // Distance from the ball to the player's vertical capsule.
          const cy = Math.min(Math.max(b.p[1], s.y + 0.2), s.y + 1.7);
          if (Math.hypot(b.p[0] - s.x, b.p[1] - cy, b.p[2] - s.z) < BODY_RADIUS + BALL_RADIUS) {
            this.broadcast(room, { t: 'hit', from: b.from.user.id, to: target.user.id, k: b.k, at: b.p.map(r2) });
            void this.progress.recordHit(b.from.user.id, target.user.id).catch(() => {});
            return false;
          }
        }
        return true;
      });
    }
  }

  private snapshot() {
    for (const room of this.rooms) {
      const p = [...room.players.values()]
        .filter((c) => c.state)
        .map((c) => {
          const s = c.state!;
          // After the old fields: arena (0 = none), weapon (0 = none), health. A knocked-out fighter shows as 'ko'.
          // Then the airfield: plane (0 = on foot), pitch, roll and the plane's health.
          const ko = c.arena !== null && c.hp <= 0;
          return [c.user.id, r2(s.x), r2(s.y), r2(s.z), r2(s.yaw), ko ? 'ko' : s.a, s.busy ? 1 : 0, arenaIndex(c.arena), weaponIndex(c.weapon), Math.round(c.hp), planeIndex(c.plane), r2(s.pitch), r2(s.roll), Math.round(c.php)];
        });
      if (p.length) this.broadcast(room, { t: 'snap', p });
    }
  }

  private send(c: Conn, msg: unknown) {
    if (c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify(msg));
  }

  private broadcast(room: Room, msg: unknown, except?: number) {
    const data = JSON.stringify(msg);
    for (const c of room.players.values()) if (c.user.id !== except && c.ws.readyState === c.ws.OPEN) c.ws.send(data);
  }
}
