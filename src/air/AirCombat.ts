import * as THREE from 'three';
import { assets } from '../core/AssetLoader';
import { audio } from '../core/Audio';
import { haptic, isTouchDevice, type Input } from '../core/Input';
import type { FollowCamera } from '../game/FollowCamera';
import type { Player } from '../game/Player';
import { hpBar, nameTag } from '../game/RemotePlayer';
import type { SnowballFight } from '../game/SnowballFight';
import { FloatText } from '../fight/FloatText';
import { ft } from '../fight/strings';
import { t } from '../i18n/ui';
import type { AirHit, LocalState, Multiplayer, Snapshot } from '../net/Multiplayer';
import { wallet } from '../net/wallet';
import type { Hud } from '../ui/hud';
import type { TouchControls } from '../ui/touch';
import { Burst } from '../vfx/Burst';
import type { Effects } from '../vfx/Effects';
import type { World } from '../world/World';
import { Aircraft, pilotClips } from './Aircraft';
import { buildAirfield, type AirfieldSite } from './Airfield';
import { GiftBalloons } from './Balloons';
import { AIRFIELD, airPips, CEILING, DOWN_TIME, FLY_COST, LOOKS, noseDir, plane, planeAt, PLANES, SKY_EDGE, type PlaneDef, type PlaneId, type PlaneLook } from './planes';
import { at, planeDesc, planeName } from './strings';
import { Tracers } from './Tracers';

interface Flight {
  def: PlaneDef;
  look: PlaneLook;
  craft: Aircraft;
  pos: THREE.Vector3;
  yaw: number;
  pitch: number;
  roll: number;
  speed: number;
  /** Balloon: climb rate; its cannon's aim up or down. */
  vy: number;
  aim: number;
  ground: boolean;
  hp: number;
  online: boolean;
  cooldown: number;
  gun: number;
  throttle: number;
  /** Smoothed control intent, -1..1 (x: turn right, y: climb), and the mouse/drag stick that springs back to centre. */
  ix: number;
  iy: number;
  mx: number;
  my: number;
}

interface Wreck {
  craft: Aircraft;
  vel: THREE.Vector3;
  spin: THREE.Vector3;
  landed: boolean;
  /** Seconds left before it's cleared away (after landing). */
  life: number;
}

interface RemoteAir {
  craft: Aircraft;
  id: PlaneId;
  tag: THREE.Sprite;
  bar: ReturnType<typeof hpBar>;
  barHp: number;
  prev: THREE.Vector3;
  vel: THREE.Vector3;
}

/** Rendered this far behind the newest snapshot (as for people on foot). */
const DELAY_MS = 110;
/** Aiming help: a plane this close to the gunsight (radians) gets the shots. */
const LOCK_CONE = 0.11;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const angleTo = (from: number, to: number) => Math.atan2(Math.sin(to - from), Math.cos(to - from));
/** Eases `a` toward `b` at `rate` per second, the same whatever the frame rate. */
const damp = (a: number, b: number, rate: number, dt: number) => a + (b - a) * (1 - Math.exp(-rate * dt));
const clamp = THREE.MathUtils.clamp;
/** Analogue sticks: small pushes give small corrections, a full push the full turn. */
const curve = (v: number) => Math.sign(v) * Math.abs(v) ** 1.4;
const tmp = new THREE.Vector3();
const tmp2 = new THREE.Vector3();

/**
 * Easy flying. The stick (or keys, or mouse) asks for a lean and a climb or dive angle, not a rate:
 * let go and the plane levels out by itself. It never stalls, and near the ground, a hill or a roof
 * it lifts its nose for you, so any touchdown is a landing.
 */
const FLY = {
  /** Steepest climb and dive the stick asks for (rad). */
  climb: 0.55,
  dive: 0.6,
  /** How quickly the plane follows the stick: lean, nose, and the keys' ease-in (per second). */
  rollRate: 3.5,
  pitchRate: 2.4,
  inputRate: 7,
  /** Mouse or look-drag as a stick: pixels to stick travel, and how fast it springs back (per second). */
  mouseGain: 0.0045,
  mouseReturn: 2.6,
  /** Below this height the plane holds its wings nearly level and glides in gently (m). */
  lowAlt: 14,
  /** Look this many seconds ahead for rising ground and things in the way. */
  ahead: [0.6, 1.2, 2] as const,
};

/**
 * The airfield: pick an aircraft on the apron, roll down the runway, fly and dogfight. The local
 * flight model is arcade-simple; Jolt ray casts along the flight path find the ground, houses and
 * trees. The server decides every hit on other planes; the practice gift balloons are ours alone.
 */
export class AirCombat {
  readonly group = new THREE.Group();
  site!: AirfieldSite;
  private tracers = new Tracers();
  private balloons!: GiftBalloons;
  private flames!: Burst;
  private smoke!: Burst;
  private sparks!: Burst;
  private confetti!: Burst;
  private floats = new FloatText();
  private mp: Multiplayer | null = null;
  private flight: Flight | null = null;
  private wrecks: Wreck[] = [];
  private remotes = new Map<number, RemoteAir>();
  private hiddenUntil = new Map<number, number>();
  private picking = false;
  private kills = 0;
  /** Waiting to walk back in at the airfield after going down (game time), or 0. */
  private respawnAt = 0;
  private watch: Wreck | null = null;
  private reticle = document.createElement('div');
  private barKey = '';
  private time = 0;
  private shake = 0;
  private warnAt = -Infinity;
  private camSnap = true;
  /** The chase camera's eased heading, nose angle and bank. */
  private camYaw = 0;
  private camPitch = 0;
  private camRoll = 0;
  private later: { at: number; fn: () => void }[] = [];

  constructor(
    private readonly world: World,
    private readonly player: Player,
    private readonly hud: Hud,
    private readonly fight: SnowballFight,
    private readonly cam: FollowCamera,
    private readonly opts: { touch?: TouchControls; signedIn: () => boolean; openShop: () => void; effects?: Effects },
  ) {
    this.reticle.className = 'air-reticle hidden';
    hud.root.append(this.reticle);
  }

  async load() {
    const groundY = (x: number, z: number) => this.world.groundY(x, z);
    const [site, smoke, sparkle, glow] = await Promise.all([
      buildAirfield({ scene: this.world.scene, physics: this.world.physics, groundY }),
      assets.texture('vfx/smoke.png'),
      assets.texture('vfx/sparkle.png'),
      assets.texture('vfx/glow.png'),
    ]);
    this.site = site;
    this.balloons = new GiftBalloons(groundY);
    this.flames = new Burst(glow, 500, true, 3);
    this.smoke = new Burst(smoke, 700, false, 1.5);
    this.sparks = new Burst(sparkle, 400, true, -6);
    this.confetti = new Burst(sparkle, 300, true, -5);
    this.tracers.onTrail = (p) => this.smoke.emit(p, 1, { color: '#d8d8d8', speed: 0.3, up: 0.2, size: 1.2, life: 0.6 });
    this.group.add(this.tracers.group, this.balloons.group, this.flames.points, this.smoke.points, this.sparks.points, this.confetti.points, this.floats.group);
  }

  /** Flying, or watching the wreck before walking back in: the player and camera are ours. */
  get flying() {
    return !!this.flight || this.respawnAt > 0;
  }

  /** Where to show the player on the map. */
  get mapPosition() {
    return this.flight?.pos ?? this.player.position;
  }

  /** While flying, what our state messages say (the plane's position and attitude). */
  localState(): LocalState | null {
    const f = this.flight;
    if (!f) return null;
    const r = (n: number) => +n.toFixed(2);
    return { x: r(f.pos.x), y: r(f.pos.y), z: r(f.pos.z), yaw: r(f.yaw), a: 'idle', busy: false, pi: r(f.look.balloon ? f.aim : f.pitch), ro: r(f.roll) };
  }

  goOnline(mp: Multiplayer) {
    this.mp = mp;
    mp.on('shot', (id, o, d) => this.onRemoteShot(id, o, d));
    mp.on('airhit', (m) => this.onAirHit(m));
    mp.on('downed', (m) => this.onDowned(m.id, m.by, !!m.crash, m.at));
    mp.on('status', (on) => {
      if (!on && this.flight) this.flight.online = false;
    });
    mp.on('leave', (id) => this.dropRemote(id));
    // Taking off costs tokens: without enough, the server says no and we step back onto the apron.
    mp.on('flyError', (m) => {
      const f = this.flight;
      if (!f?.online) return;
      this.cancelFlight();
      if (m.code === 'no_tokens') {
        this.hud.toast(ft('notEnough', { need: m.need ?? FLY_COST, have: m.have ?? 0 }), 4000);
        if (wallet.payments) setTimeout(() => this.opts.openShop(), 600);
      }
    });
  }

  /** Returns true while it shows its own prompt. */
  update(dt: number, input: Input | null, active: boolean, pr: number): boolean {
    this.time += dt;
    this.later = this.later.filter((l) => (l.at <= this.time ? (l.fn(), false) : true));
    this.tracers.update(dt);
    this.balloons.update(dt, this.time);
    this.flames.update(dt, pr);
    this.smoke.update(dt, pr);
    this.sparks.update(dt, pr);
    this.confetti.update(dt, pr);
    this.floats.update(dt);
    this.site.windsock.rotation.y = 0.6 + Math.sin(this.time * 0.4) * 0.35;
    this.site.windsock.rotation.z = -0.15 + Math.sin(this.time * 1.7) * 0.08;
    this.updateRemotes(dt);
    this.updateWrecks(dt);

    const f = this.flight;
    if (f) {
      if (active && input) this.fly(f, dt, input);
      else audio.engineSet(0.1, 0, 0.3);
      if (this.flight !== f) return false; // crashed this frame: the wreck takes over
      f.craft.setPose(f.pos, f.yaw, f.look.balloon ? 0 : f.pitch, f.roll);
      f.craft.update(dt, f.throttle);
      if (f.hp < f.def.hp * 0.5 && Math.random() < dt * 20) this.smoke.emit(f.craft.centre(tmp), 1, { color: '#555a60', speed: 0.6, up: 1, size: 2.4, life: 1.4 });
      this.flightCamera(f, dt);
      this.drawBar(f);
      this.drawReticle(f);
      if (active && f.ground && f.speed < 4) {
        this.hud.showPrompt(isTouchDevice ? `<span class="play">${at('exitChip')}</span>` : at('pressExit'));
        if (input?.justPressed('interact')) this.climbOut();
        return true;
      }
      return false;
    }
    if (this.respawnAt > 0) {
      this.wreckCamera(dt);
      if (this.time >= this.respawnAt) this.walkBackIn();
      return false;
    }
    // On foot: the apron prompt.
    const p = this.player.position;
    const near = Math.hypot(p.x - AIRFIELD.x, p.z - AIRFIELD.z) < AIRFIELD.r;
    if (Math.hypot(p.x - AIRFIELD.x, p.z - AIRFIELD.z) < 100) void this.site.parkFleet();
    if (Math.hypot(p.x - AIRFIELD.x, p.z - AIRFIELD.z) < AIRFIELD.r + 25) {
      void pilotClips();
      this.opts.effects?.warm();
    }
    if (near && active && !this.picking) {
      const place = `✈️ ${at('airfield')}`;
      this.hud.showPrompt(isTouchDevice ? `<span class="play">${at('flyChip')}</span> ${place}` : at('pressFly', { place }));
      if (input?.justPressed('interact')) {
        this.hud.hidePrompt();
        void this.pick(input);
      }
      return true;
    }
    return false;
  }

  // ------------------------------------------------------------------ boarding

  private async pick(input: Input) {
    this.picking = true;
    input.unlockPointer();
    const online = !!this.mp?.connected && this.opts.signedIn();
    const tokens = wallet.tokens ?? 0;
    const poor = online && tokens < FLY_COST;
    const tickets = PLANES.map((p) => {
      const look = LOOKS[p.id];
      const pp = airPips(p, look);
      const bar = (label: string, n: number) => `<span class="wp-stat"><small>${label}</small><i>${'●'.repeat(n)}<em>${'●'.repeat(5 - n)}</em></i></span>`;
      return `<button type="button" class="wp-ticket ${poor ? 'poor' : ''}" data-p="${p.id}" ${poor ? 'aria-disabled="true"' : ''}>
          <span class="wp-ico">${look.emoji}</span>
          <span class="wp-main"><b>${planeName(p.id)}</b><small>${planeDesc(p.id)}</small>
            <span class="wp-stats">${bar(at('statSpeed'), pp.speed)}${bar(at('statAgility'), pp.agility)}${bar(at('statArmour'), pp.armour)}${bar(at('statFirepower'), pp.firepower)}</span></span>
          ${online ? `<span class="wp-cost">🪙 ${FLY_COST}</span>` : ''}
        </button>`;
    }).join('');
    const note = online
      ? `<p class="wp-wallet"><span>🪙 ${ft('balance', { n: tokens })}</span><span>✈️ ${at('perFlight', { n: FLY_COST })}</span></p>`
      : `<p class="wp-note">${at(this.opts.signedIn() ? 'offlineNote' : 'practiceNote')}</p>`;
    const shop = online && wallet.payments ? `<button type="button" class="ghost" data-shop>🪙 ${ft('buyTokens')}</button>` : '';
    const name = at('airfield');
    const html = `<div class="passport weapon-pick"><div class="pp-cover"><span class="pp-flake">✈️</span> ${name.toUpperCase()} <span class="pp-flake">✈️</span></div>
      <div class="pp-page"><h3 class="pp-sub">${at('pickTitle')}</h3>
        <p class="wp-lead">${at('pickLead', { s: DOWN_TIME })}</p>${note}
        <div class="wp-list">${tickets}</div>
        <div class="row">${shop}<button type="button" class="ghost" data-cancel>${at('pickBack')}</button><button type="button" data-ok hidden></button></div>
      </div></div>`;
    let chosen: string | null = null;
    try {
      await this.hud.showCard(html, (card) => {
        const ok = card.querySelector<HTMLButtonElement>('[data-ok]')!;
        card.querySelectorAll<HTMLButtonElement>('[data-p]').forEach((b) =>
          b.addEventListener('click', () => {
            if (b.classList.contains('poor')) {
              this.hud.toast(ft('notEnough', { need: FLY_COST, have: tokens }), 2600);
              return;
            }
            chosen = b.dataset.p!;
            ok.click();
          }),
        );
        card.querySelector('[data-shop]')?.addEventListener('click', () => {
          chosen = 'shop';
          ok.click();
        });
      });
    } catch {
      chosen = null;
    } finally {
      this.picking = false;
    }
    if (chosen === 'shop') return this.opts.openShop();
    input.lockPointer();
    const def = plane(chosen);
    const p = this.player.position;
    if (!def || Math.hypot(p.x - AIRFIELD.x, p.z - AIRFIELD.z) > AIRFIELD.r + 2 || this.flight) return;
    this.board(def, online && !!this.mp?.connected);
  }

  private board(def: PlaneDef, online: boolean) {
    const look = LOOKS[def.id];
    const craft = new Aircraft(def.id, this.player.characterId);
    this.group.add(craft.object);
    const start = this.site.start.clone();
    if (look.balloon) start.set(AIRFIELD.runwayX - 3, this.world.groundY(AIRFIELD.runwayX - 3, AIRFIELD.z), AIRFIELD.z);
    // Someone else waiting on the runway: line up beside them instead of inside them.
    for (const lane of [0, 5, -5, 9]) {
      const x = start.x + lane;
      const busy = [...this.remotes.values()].some((r) => Math.hypot(r.craft.object.position.x - x, r.craft.object.position.z - start.z) < 6 && r.craft.object.position.y - start.y < 3);
      if (!busy) {
        start.set(x, this.world.groundY(x, start.z), start.z);
        break;
      }
    }
    this.flight = { def, look, craft, pos: start, yaw: 0, pitch: 0, roll: 0, speed: 0, vy: 0, aim: 0, ground: true, hp: def.hp, online, cooldown: 0.4, gun: 0, throttle: 0.2, ix: 0, iy: 0, mx: 0, my: 0 };
    craft.setPose(start, 0, 0, 0);
    if (online) this.mp?.fly(def.id);
    this.player.object.visible = false;
    this.hud.root.classList.add('flying');
    this.opts.touch?.setFlyMode(true);
    this.reticle.classList.remove('hidden');
    this.barKey = '';
    this.camSnap = true;
    audio.engineStart(look.engineHz);
    audio.sfx('go');
    this.hud.toast(`${look.emoji} ${at('takeoff', { plane: planeName(def.id) })}`, 2400);
    if (!look.balloon) setTimeout(() => this.flight?.ground && this.hud.toast(at('hintGround'), 4200), 2500);
  }

  /** Landed and stopped: step out beside the plane. */
  private climbOut() {
    const f = this.flight;
    if (!f) return;
    const side = new THREE.Vector3(Math.cos(f.yaw), 0, -Math.sin(f.yaw)).multiplyScalar(f.look.size + 1.5);
    const p = f.pos.clone().add(side);
    p.y = this.world.groundY(p.x, p.z);
    if (f.online) this.mp?.fly(null);
    this.endFlight();
    f.craft.dispose();
    this.player.teleport(p);
    this.player.faceTowards(f.yaw);
    this.player.object.visible = true;
    this.cam.snapBehind(f.yaw);
    this.hud.hidePrompt();
  }

  /** The server wouldn't let us take off: put the plane away and stand back on the apron. */
  private cancelFlight() {
    const f = this.flight;
    if (!f) return;
    this.endFlight();
    f.craft.dispose();
    const home = this.site.home.clone();
    home.y = this.world.groundY(home.x, home.z);
    this.player.teleport(home);
    this.player.faceTowards(Math.PI / 2);
    this.player.object.visible = true;
    this.cam.snapBehind(Math.PI / 2);
    this.hud.hidePrompt();
  }

  private endFlight() {
    this.flight = null;
    audio.engineStop();
    this.hud.root.classList.remove('flying');
    this.opts.touch?.setFlyMode(false);
    this.reticle.classList.add('hidden');
    this.hud.setGameBar(null);
    this.cam.camera.up.set(0, 1, 0);
  }

  // ------------------------------------------------------------------ flying

  /**
   * What the player asks for this frame, smoothed: keys ease in and out instead of snapping, and the
   * mouse (or a drag on a phone, or the right stick) works as a stick that springs back to centre,
   * so uneven mouse or touch events can't shake the plane.
   */
  private steer(f: Flight, mv: { x: number; y: number }, input: Input, dt: number) {
    const k = FLY.mouseGain * this.cam.sensitivity;
    const back = Math.exp(-FLY.mouseReturn * dt);
    f.mx = clamp(f.mx * back + input.look.x * k, -1, 1);
    f.my = clamp(f.my * back + input.look.y * k * (this.cam.invertY ? -1 : 1), -1, 1);
    const tx = clamp(curve(mv.x) + f.mx, -1, 1);
    const ty = clamp(curve(mv.y) - f.my, -1, 1);
    f.ix = damp(f.ix, tx, FLY.inputRate, dt);
    f.iy = damp(f.iy, ty, FLY.inputRate, dt);
  }

  /**
   * The lowest the nose may point: a gentle glide near the ground (that's how you land), steeper
   * dives only with room to pull out, and a climb over rising ground or anything in the way ahead.
   */
  private pitchFloor(f: Flight, gy: (x: number, z: number) => number) {
    const g0 = gy(f.pos.x, f.pos.z);
    const alt = f.pos.y - g0;
    let floor = -THREE.MathUtils.lerp(0.1, FLY.dive, clamp((alt - 4) / 45, 0, 1));
    const sx = Math.sin(f.yaw);
    const sz = Math.cos(f.yaw);
    for (const t of FLY.ahead) {
      const d = Math.max(10, f.speed * t);
      const g = gy(f.pos.x + sx * d, f.pos.z + sz * d);
      if (g > g0 + 0.5) floor = Math.max(floor, Math.atan2(g + 4 - f.pos.y, d));
    }
    // A roof, tree or wall straight ahead: climb over it.
    const reach = Math.max(12, f.speed * 1.4);
    const ahead = tmp2.set(sx * Math.cos(f.pitch), Math.sin(f.pitch), sz * Math.cos(f.pitch)).multiplyScalar(reach).add(f.pos);
    if (this.obstacle(f.pos, ahead, f.look.size) !== null) floor = Math.max(floor, 0.5);
    return Math.min(floor, 0.75);
  }

  private fly(f: Flight, dt: number, input: Input) {
    const L = f.look;
    const mv = input.move();
    const boost = input.isDown('sprint');
    const gy = (x: number, z: number) => this.world.groundY(x, z);
    const prev = f.pos.clone();
    let next: THREE.Vector3;
    this.steer(f, mv, input, dt);

    if (L.balloon) {
      f.vy = damp(f.vy, mv.y * 6, 1.5, dt);
      if (f.ground && mv.y <= 0.1) f.vy = 0;
      if (f.ground && mv.y > 0.1) f.ground = false;
      const target = f.ground ? 0 : boost ? f.def.maxSpeed : f.look.cruise;
      f.speed += clamp(target - f.speed, -L.accel * dt, L.accel * dt);
      f.yaw -= f.ix * L.turnRate * dt;
      f.roll = damp(f.roll, f.ix * L.bank + Math.sin(this.time * 0.9) * 0.02, 2, dt);
      f.pitch = 0;
      // The cannon aims up and down with the mouse (or a drag); the stick's up/down is the burner.
      const k = 0.0028 * this.cam.sensitivity;
      f.aim = clamp(f.aim - input.look.y * k * (this.cam.invertY ? -1 : 1), -0.45, 0.35);
      f.throttle = f.ground ? 0.15 : boost ? 1 : 0.55;
      next = f.pos.clone().add(new THREE.Vector3(Math.sin(f.yaw) * f.speed, f.vy, Math.cos(f.yaw) * f.speed).multiplyScalar(dt));
      const g = gy(next.x, next.z);
      if (next.y <= g) {
        next.y = g;
        if (f.vy < 0) {
          f.vy = 0;
          f.ground = true;
        }
      }
      // Bumping into a roof or a tree just stops the ship (it's a balloon).
      if (this.obstacle(prev, next, L.size) !== null) {
        next.set(prev.x, Math.max(prev.y, next.y), prev.z);
        f.speed = 0;
      }
    } else if (f.ground) {
      const push = Math.max(boost ? 1 : 0, mv.y);
      if (push > 0.1) f.speed += L.accel * (boost ? 1.3 : 1) * push * dt;
      else if (mv.y < -0.1) f.speed = Math.max(0, f.speed - 16 * dt);
      else f.speed = Math.max(0, f.speed - 6 * dt); // wheel brakes and drag: rolls to a stop
      f.yaw -= f.ix * 0.9 * dt * Math.min(1, f.speed / 6);
      f.pitch = damp(f.pitch, f.speed > L.minSpeed * 0.8 ? 0.1 : 0, 3, dt);
      f.roll = damp(f.roll, 0, 6, dt);
      f.throttle = push > 0.1 ? 1 : 0.2;
      next = f.pos.clone().add(new THREE.Vector3(Math.sin(f.yaw), 0, Math.cos(f.yaw)).multiplyScalar(f.speed * dt));
      next.y = gy(next.x, next.z);
      const hit = this.obstacle(prev, next, L.size);
      if (hit !== null) {
        if (f.speed > 14) return this.goDown(null, true);
        next.copy(prev);
        f.speed = 0;
      }
      // Lifts off only under throttle, so a plane that has just landed rolls out instead of bouncing up.
      if (f.speed >= L.minSpeed && push > 0.1) {
        f.ground = false;
        f.pitch = 0.18;
        f.iy = Math.max(f.iy, 0.4); // a gentle climb away from the runway even if the stick is let go
        audio.sfx('whoosh', 0.7);
      }
    } else {
      const alt = f.pos.y - gy(f.pos.x, f.pos.z);
      // Lean to turn: the stick sets how far to bank and the turn follows the bank. Let go: wings level.
      const low = clamp(alt / FLY.lowAlt, 0.35, 1);
      f.roll = damp(f.roll, f.ix * L.bank * low, FLY.rollRate, dt);
      f.yaw -= (f.roll / L.bank) * L.turnRate * 1.2 * dt;
      // The stick sets a climb or dive angle; let go and the nose comes back to level.
      const slow = clamp((f.speed - L.minSpeed) / Math.max(1, L.cruise - L.minSpeed), 0.25, 1);
      let want = f.iy >= 0 ? f.iy * FLY.climb * slow : f.iy * FLY.dive;
      if (f.pos.y > CEILING - 8) want = Math.min(want, -0.15);
      const floor = this.pitchFloor(f, gy);
      want = Math.max(want, floor);
      f.pitch = damp(f.pitch, want, f.pitch < floor ? FLY.pitchRate * 2 : FLY.pitchRate, dt);
      // Cruise by itself; BOOST for top speed. Climbing slows you a little, diving speeds you up,
      // but never below a safe flying speed: no stalls.
      const target = boost ? f.def.maxSpeed : L.cruise;
      f.speed += clamp(target - f.speed, -L.accel * 0.6 * dt, L.accel * dt);
      f.speed -= Math.sin(f.pitch) * 9.8 * 0.35 * dt;
      f.speed = clamp(f.speed, L.minSpeed * 1.05, f.def.maxSpeed * 1.1);
      f.throttle = boost ? 1 : 0.65;
      const vel = new THREE.Vector3(...noseDir(f.yaw, f.pitch)).multiplyScalar(f.speed);
      next = f.pos.clone().addScaledVector(vel, dt);
      const g = gy(next.x, next.z);
      if (next.y <= g + 0.05) {
        // Touching down. The assists keep the wings level and the sink gentle near the ground,
        // so this is nearly always a landing; only a steep, banked arrival is a crash.
        const gentle = Math.abs(f.roll) < 0.7 && vel.y > -12;
        if (!gentle) return this.goDown(null, true);
        next.y = g;
        f.ground = true;
        f.pitch = 0;
        f.iy = 0;
        this.hud.toast(at('landed'), 1800);
        audio.sfx('step', 0.6);
      } else if (this.obstacle(prev, next, L.size) !== null) {
        return this.goDown(null, true);
      }
    }

    // The edge of the map and the ceiling turn you back.
    const edge = Math.max(Math.abs(next.x), Math.abs(next.z));
    if (edge > SKY_EDGE && !f.ground) {
      f.yaw += angleTo(f.yaw, Math.atan2(-next.x, -next.z)) * Math.min(1, dt * 1.6);
      this.warn(at('turnBack'));
    }
    if (next.y > CEILING) {
      if (L.balloon) f.vy = Math.min(f.vy, -1);
      else f.pitch = Math.min(f.pitch, -0.2);
      next.y = Math.min(next.y, CEILING + 2);
      this.warn(at('tooHigh'));
    }
    f.pos.copy(next);

    // Guns.
    f.cooldown -= dt;
    const firing = input.isDown('fire') || input.isDown('jump');
    if (firing && f.cooldown <= 0) {
      this.shoot(f);
      f.cooldown = Math.max(0, f.cooldown + f.def.interval);
    } else if (!firing) f.cooldown = Math.max(0, f.cooldown);
    audio.engineSet(f.throttle, Math.min(1, f.speed / 60), 1);
  }

  /** Distance to a house, tree or wall on the way from `a` to `b` (not the ground), or null. */
  private obstacle(a: THREE.Vector3, b: THREE.Vector3, size: number): number | null {
    const from = a.clone();
    from.y += size * 0.45;
    const d = b.clone().sub(a);
    const len = d.length();
    if (len < 1e-4) return null;
    d.divideScalar(len);
    const hit = this.world.physics.castRay(from, d, len + size * 0.6);
    if (hit === null) return null;
    const p = from.addScaledVector(d, hit);
    return p.y - this.world.groundY(p.x, p.z) > 0.7 ? hit : null;
  }

  private warn(text: string) {
    if (this.time - this.warnAt < 3.5) return;
    this.warnAt = this.time;
    this.hud.toast(text, 2200);
    audio.sfx('warn');
  }

  /** Where the guns point: along the nose (or the galleon's cannon aim). */
  private aimDir(f: Flight) {
    return new THREE.Vector3(...noseDir(f.yaw, f.look.balloon ? f.aim : f.pitch));
  }

  /** A target near the gunsight: another plane's centre (or a practice balloon). */
  private lockTarget(f: Flight, from: THREE.Vector3, dir: THREE.Vector3): THREE.Vector3 | null {
    let best: THREE.Vector3 | null = null;
    let bestA = LOCK_CONE;
    const consider = (p: THREE.Vector3) => {
      const v = p.clone().sub(from);
      const d = v.length();
      if (d < 4 || d > f.def.range) return;
      const a = v.angleTo(dir);
      if (a < bestA) {
        bestA = a;
        best = p;
      }
    };
    for (const r of this.remotes.values()) consider(r.craft.centre(new THREE.Vector3()));
    for (const p of this.balloons.positions()) consider(p.clone());
    return best;
  }

  private shoot(f: Flight) {
    const ball = !!f.look.balloon;
    const muzzle = f.craft.muzzle(f.gun++);
    const dir = this.aimDir(f);
    const centre = f.craft.centre(new THREE.Vector3());
    const target = this.lockTarget(f, centre, dir);
    // Both guns meet a little ahead of the nose, or on the locked target.
    const d = (target ?? centre.clone().addScaledVector(dir, 120)).clone().sub(muzzle).normalize();
    const stopAt = this.world.physics.castRay(muzzle, d, f.def.range);
    this.tracers.fire(muzzle, d, f.def.shellSpeed, f.def.range, ball, stopAt, (p, hit) => hit && this.impact(p));
    this.muzzleFlash(muzzle, d, ball);
    audio.sfx(ball ? 'cannon' : 'gun', 0.9 + Math.random() * 0.2, ball ? 1 : 0.55);
    if (ball) this.shake = Math.max(this.shake, 0.35);
    if (f.online) this.mp?.fire(muzzle.toArray().map((n) => +n.toFixed(2)), d.toArray().map((n) => +n.toFixed(3)));
    const b = this.balloons.test(muzzle, d, Math.min(f.def.range, stopAt ?? f.def.range), 0.8);
    if (b) this.later.push({ at: this.time + b.along / f.def.shellSpeed, fn: () => this.popBalloon(b.i) });
  }

  private muzzleFlash(at: THREE.Vector3, d: THREE.Vector3, ball: boolean) {
    const p = at.clone().addScaledVector(d, 0.4);
    this.sparks.emit(p, ball ? 10 : 3, { color: ['#fff4b0', '#ffb347'], speed: ball ? 6 : 3, up: 0, size: ball ? 1.6 : 0.8, life: 0.08 });
    if (ball) this.smoke.emit(p, 8, { color: '#e8e8e8', speed: 2, up: 0.5, size: 2.2, life: 0.9 });
  }

  /** A shell struck the ground or a wall. */
  private impact(p: THREE.Vector3) {
    if (p.distanceTo(this.cam.camera.position) > 220) return;
    this.sparks.emit(p, 6, { color: ['#fff4b0', '#ffb347'], speed: 4, up: 1, size: 0.6, life: 0.25 });
    this.smoke.emit(p, 3, { color: '#ffffff', speed: 1.5, up: 1, size: 1.2, life: 0.6 });
  }

  private popBalloon(i: number) {
    const p = this.balloons.pop(i);
    if (!p) return;
    this.confetti.emit(p, 60, { color: ['#ff4d4d', '#ffd25a', '#5affb0', '#6fb6ff', '#ff7ad9'], speed: 9, up: 2, size: 1.1, life: 1.2 });
    this.opts.effects?.play('hit', p, 0, 2);
    audio.sfx('pop', 0.9 + Math.random() * 0.2);
    this.floats.spawn(p.clone().setY(p.y + 2.5), '🎁', '#ffd84a', true);
    if (this.balloons.popped % 5 === 0) this.hud.toast(at('balloonPop', { n: this.balloons.popped }), 1800);
  }

  // ------------------------------------------------------------------ going down

  /** Shot down (`by`) or crashed: the plane breaks up and falls; back at the airfield soon. */
  private goDown(by: number | null, crash: boolean, fromServer = false) {
    const f = this.flight;
    if (!f) return;
    if (f.online && !fromServer) this.mp?.crash();
    const vel = new THREE.Vector3(...noseDir(f.yaw, f.pitch)).multiplyScalar(crash ? 0 : f.speed * 0.6);
    const wreck: Wreck = { craft: f.craft, vel, spin: new THREE.Vector3((Math.random() - 0.5) * 2, (Math.random() - 0.5) * 1.5, (Math.random() - 0.5) * 4), landed: false, life: 6 };
    this.wrecks.push(wreck);
    this.watch = wreck;
    this.explode(f.craft.centre(new THREE.Vector3()), !crash);
    if (crash) this.land(wreck);
    this.endFlight();
    this.respawnAt = this.time + DOWN_TIME;
    haptic([60, 40, 120]);
    const name = by !== null ? esc(this.mp?.players.get(by)?.name ?? t('someone')) : '';
    this.hud.toast(by !== null ? at('downedYou', { name }) : at('crashed'), 3200);
  }

  private walkBackIn() {
    this.respawnAt = 0;
    this.watch = null;
    const home = this.site.home.clone();
    home.x += (Math.random() - 0.5) * 4;
    home.z += (Math.random() - 0.5) * 6;
    home.y = this.world.groundY(home.x, home.z);
    this.player.teleport(home);
    this.player.faceTowards(Math.PI / 2);
    this.player.object.visible = true;
    this.cam.snapBehind(Math.PI / 2);
    this.hud.toast(at('backAtField'), 2400);
  }

  private explode(p: THREE.Vector3, midAir: boolean) {
    const dist = p.distanceTo(this.cam.camera.position);
    this.flames.emit(p, midAir ? 60 : 90, { color: ['#ffd25a', '#ff8a2a', '#ff4a2a'], speed: midAir ? 9 : 7, up: 3, size: 3, life: 0.7 });
    this.smoke.emit(p, 40, { color: ['#3a3a3a', '#5a5a5a'], speed: 4, up: 3, size: 4, life: 2.2 });
    this.sparks.emit(p, 40, { color: ['#fff4b0', '#ffb347'], speed: 14, up: 4, size: 1, life: 0.6 });
    if (dist < 260) this.opts.effects?.play('ko', p, 0, 3);
    audio.sfx('explode', 0.9 + Math.random() * 0.2, Math.max(0, 1 - dist / 320));
    if (dist < 40) this.shake = Math.max(this.shake, 0.8);
  }

  private land(w: Wreck) {
    w.landed = true;
    w.vel.set(0, 0, 0);
    const p = w.craft.object.position;
    p.y = this.world.groundY(p.x, p.z);
    w.craft.body.rotation.x = Math.max(-0.4, Math.min(0.4, w.craft.body.rotation.x));
    w.craft.body.rotation.z = 0.5;
  }

  private updateWrecks(dt: number) {
    this.wrecks = this.wrecks.filter((w) => {
      const o = w.craft.object;
      if (!w.landed) {
        w.vel.y -= 14 * dt;
        o.position.addScaledVector(w.vel, dt);
        w.craft.body.rotation.x += w.spin.x * dt;
        w.craft.body.rotation.y += w.spin.y * dt;
        w.craft.body.rotation.z += w.spin.z * dt;
        if (Math.random() < dt * 40) {
          const c = w.craft.centre(tmp);
          this.flames.emit(c, 2, { color: ['#ffd25a', '#ff7a2a'], speed: 1.5, up: 1, size: 2.2, life: 0.4 });
          this.smoke.emit(c, 1, { color: '#3a3a3a', speed: 0.8, up: 1.5, size: 3, life: 1.8 });
        }
        if (o.position.y <= this.world.groundY(o.position.x, o.position.z)) {
          this.land(w);
          this.explode(o.position.clone().setY(o.position.y + 1), false);
        }
        return true;
      }
      w.life -= dt;
      if (Math.random() < dt * 12) this.smoke.emit(o.position.clone().setY(o.position.y + 1.5), 1, { color: '#4a4a4a', speed: 0.6, up: 2, size: 3, life: 2 });
      if (w.life < 1) o.scale.setScalar(Math.max(0.01, w.life));
      if (w.life > 0) return true;
      w.craft.dispose();
      return false;
    });
  }

  // ------------------------------------------------------------------ camera, HUD

  /**
   * The chase camera. It sits a fixed distance behind and above the plane every frame, so the
   * plane never wobbles or drifts in the frame; only the camera's heading, nose angle and bank
   * follow the plane's, eased in, which keeps turns smooth without lagging behind at speed.
   */
  private flightCamera(f: Flight, dt: number) {
    const L = f.look;
    const c = this.cam.camera;
    const pitch = L.balloon ? f.aim * 0.5 : f.pitch;
    if (this.camSnap) {
      this.camYaw = f.yaw;
      this.camPitch = pitch;
      this.camRoll = f.roll;
    } else {
      this.camYaw += angleTo(this.camYaw, f.yaw) * (1 - Math.exp(-dt * 4.5));
      this.camPitch = damp(this.camPitch, pitch, 3.5, dt);
      this.camRoll = damp(this.camRoll, f.roll, 3, dt);
    }
    this.camSnap = false;
    const back = tmp2.set(...noseDir(this.camYaw, L.balloon ? 0 : this.camPitch * 0.55));
    const want = c.position.copy(f.pos).addScaledVector(back, -L.camDist);
    want.y += L.camHeight;
    want.y = Math.max(want.y, this.world.groundY(want.x, want.z) + 1.2);
    const look = tmp.copy(f.pos).addScaledVector(tmp2.set(...noseDir(this.camYaw, this.camPitch)), 30);
    // Look over the plane rather than at it, so it sits low in the frame and the gunsight
    // (120 m ahead) floats above the pilot's head instead of covering it.
    look.y += L.camHeight * (L.balloon ? 0.9 : 1.15);
    if (this.shake > 0) {
      this.shake = Math.max(0, this.shake - dt * 1.8);
      c.position.add(tmp2.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(this.shake * 0.6));
    }
    // A touch of the plane's bank in the horizon.
    c.up.set(-Math.cos(this.camYaw) * Math.sin(this.camRoll) * 0.25, 1, Math.sin(this.camYaw) * Math.sin(this.camRoll) * 0.25).normalize();
    c.lookAt(look);
    const portrait = c.aspect < 1;
    const fov = (portrait ? 72 : 60) + Math.min(1, f.speed / 60) * 14;
    if (Math.abs(c.fov - fov) > 0.05) {
      c.fov = damp(c.fov, fov, 3, dt);
      c.updateProjectionMatrix();
    }
  }

  private wreckCamera(dt: number) {
    const w = this.watch;
    const c = this.cam.camera;
    if (!w) return;
    const p = w.craft.object.position;
    const want = p.clone().add(new THREE.Vector3(14, 9, 14));
    want.y = Math.max(want.y, this.world.groundY(want.x, want.z) + 2);
    c.position.lerp(want, 1 - Math.exp(-dt * 2));
    c.up.set(0, 1, 0);
    c.lookAt(p);
  }

  private drawReticle(f: Flight) {
    const p = f.craft.centre(new THREE.Vector3()).addScaledVector(this.aimDir(f), 120).project(this.cam.camera);
    if (p.z > 1) return this.reticle.classList.add('hidden');
    this.reticle.classList.remove('hidden');
    const r = this.hud.root.getBoundingClientRect();
    this.reticle.style.transform = `translate(${((p.x + 1) / 2) * r.width}px, ${((1 - p.y) / 2) * r.height}px)`;
    const lock = !!this.lockTarget(f, f.craft.centre(new THREE.Vector3()), this.aimDir(f));
    this.reticle.classList.toggle('lock', lock);
  }

  private drawBar(f: Flight) {
    const hp = Math.max(0, Math.round(f.hp));
    const kmh = Math.round((f.speed * 3.6) / 5) * 5;
    const alt = Math.max(0, Math.round((f.pos.y - this.world.groundY(f.pos.x, f.pos.z)) / 5) * 5);
    const hint = isTouchDevice ? at('hintTouch') : f.look.balloon ? at('hintBalloon') : at('hintDesk');
    const key = `${f.def.id}|${hp}|${kmh}|${alt}|${this.kills}|${this.balloons.popped}|${f.online}|${wallet.tokens}`;
    if (key === this.barKey) return;
    this.barKey = key;
    const pct = (hp / f.def.hp) * 100;
    const lvl = pct > 50 ? 'ok' : pct > 25 ? 'mid' : 'low';
    const tok = f.online && wallet.tokens !== null ? `<span class="fb-tok">🪙 ${wallet.tokens}</span>` : '';
    const extra = f.online ? `<span class="fb-kos">💥 ${this.kills}</span>${tok}` : `<span class="fb-practice">${at('practice')}</span><span class="fb-kos">🎁 ${this.balloons.popped}</span>`;
    this.hud.setGameBar(`<span class="fb-w">${f.look.emoji} ${esc(planeName(f.def.id))}</span>
      <span class="fb-hp ${lvl}"><i style="width:${pct}%"></i><b>${at('hull')} ${hp}</b></span>
      <span class="fa-num">🧭 ${at('kmh', { n: kmh })}</span><span class="fa-num">⛰️ ${at('metres', { n: alt })}</span>${extra}
      <span class="log fb-hint">${hint}</span>`);
  }

  // ------------------------------------------------------------------ everyone else

  private updateRemotes(dt: number) {
    if (!this.mp) return;
    const now = performance.now();
    for (const [id, r] of this.fight.remotes) {
      const info = this.mp.players.get(id);
      const snaps = info?.snaps ?? [];
      const last = snaps.at(-1);
      const def = last && last.plane ? planeAt(last.plane) : undefined;
      r.hidden = !!def || (this.hiddenUntil.get(id) ?? 0) > now;
      let ra = this.remotes.get(id);
      if (!def) {
        if (ra) this.dropRemote(id);
        continue;
      }
      if (!ra || ra.id !== def.id) {
        if (ra) this.dropRemote(id);
        const craft = new Aircraft(def.id, info?.char ?? null);
        const tag = nameTag(info?.name ?? '');
        const bar = hpBar();
        const top = LOOKS[def.id].balloon ? 11.5 : 4.2;
        tag.position.y = top;
        bar.sprite.position.y = top + 0.6;
        craft.object.add(tag, bar.sprite);
        this.group.add(craft.object);
        ra = { craft, id: def.id, tag, bar, barHp: -1, prev: new THREE.Vector3(last!.x, last!.y, last!.z), vel: new THREE.Vector3() };
        this.remotes.set(id, ra);
      }
      const s = sample(snaps);
      if (!s) continue;
      const look = LOOKS[def.id];
      ra.vel.copy(s.pos).sub(ra.prev).divideScalar(Math.max(dt, 1e-3));
      ra.prev.copy(s.pos);
      ra.craft.setPose(s.pos, s.yaw, look.balloon ? 0 : s.pitch, s.roll);
      ra.craft.update(dt, 0.8);
      const php = Math.round(last!.php);
      if (php !== ra.barHp) {
        ra.barHp = php;
        ra.bar.draw(php, def.hp);
      }
      const dist = s.pos.distanceTo(this.cam.camera.position);
      ra.tag.visible = ra.bar.sprite.visible = dist < 260;
      if (php < def.hp * 0.5 && Math.random() < dt * 14) this.smoke.emit(ra.craft.centre(tmp), 1, { color: '#555a60', speed: 0.6, up: 1, size: 2.4, life: 1.4 });
    }
  }

  private dropRemote(id: number) {
    const ra = this.remotes.get(id);
    if (!ra) return;
    ra.craft.dispose();
    this.remotes.delete(id);
  }

  private onRemoteShot(id: number, o: number[], d: number[]) {
    const ra = this.remotes.get(id);
    const def = ra ? plane(ra.id) : undefined;
    if (!def) return;
    const from = new THREE.Vector3(o[0], o[1], o[2]);
    const dir = new THREE.Vector3(d[0], d[1], d[2]).normalize();
    const dist = from.distanceTo(this.cam.camera.position);
    if (dist > 400) return;
    const ball = !!LOOKS[def.id].balloon;
    const stopAt = this.world.physics.castRay(from, dir, def.range);
    this.tracers.fire(from, dir, def.shellSpeed, def.range, ball, stopAt, (p, hit) => hit && this.impact(p));
    this.muzzleFlash(from, dir, ball);
    audio.sfx(ball ? 'cannon' : 'gun', 0.85 + Math.random() * 0.2, Math.max(0, 1 - dist / 300) * (ball ? 1 : 0.45));
  }

  private onAirHit(m: AirHit) {
    const me = this.mp?.myId;
    const p = new THREE.Vector3(...m.at);
    const dist = p.distanceTo(this.cam.camera.position);
    const color = m.to === me ? '#ff5a5a' : m.from === me ? '#ffd84a' : '#ffffff';
    if (dist < 300) {
      this.floats.spawn(p, `-${m.d}`, color, m.d >= 20);
      this.sparks.emit(p, 12, { color: ['#fff4b0', '#ffb347'], speed: 6, up: 1, size: 0.8, life: 0.3 });
      this.smoke.emit(p, 3, { color: '#606060', speed: 1, up: 0.5, size: 1.6, life: 0.8 });
      if (dist < 160) this.opts.effects?.play('hit', p, 0, 1.6);
      audio.sfx('clank', 0.85 + Math.random() * 0.3, Math.max(0, 1 - dist / 200));
    }
    if (m.to === me && this.flight) {
      this.flight.hp = m.hp;
      this.shake = Math.max(this.shake, m.d >= 20 ? 0.6 : 0.25);
      haptic(m.d >= 20 ? [40, 20, 60] : 12);
    } else if (m.from === me) haptic(8);
  }

  private onDowned(id: number, by: number | null, crash: boolean, atPos: [number, number, number] | null) {
    const me = this.mp?.myId;
    const name = (n: number) => esc(this.mp?.players.get(n)?.name ?? t('someone'));
    if (id === me) {
      if (this.flight) this.goDown(by, crash, true);
    } else {
      this.hiddenUntil.set(id, performance.now() + (DOWN_TIME + 1.5) * 1000);
      const ra = this.remotes.get(id);
      if (ra) {
        // Their plane becomes a falling wreck; a fresh one is made if they fly again.
        ra.tag.removeFromParent();
        ra.bar.sprite.removeFromParent();
        this.remotes.delete(id);
        const w: Wreck = { craft: ra.craft, vel: ra.vel.clone().multiplyScalar(0.6), spin: new THREE.Vector3((Math.random() - 0.5) * 2, (Math.random() - 0.5) * 1.5, (Math.random() - 0.5) * 4), landed: false, life: 6 };
        this.wrecks.push(w);
        this.explode(ra.craft.centre(new THREE.Vector3()), !crash);
        if (crash) this.land(w);
      } else if (atPos) this.explode(new THREE.Vector3(...atPos), !crash);
    }
    if (by === me && id !== me) {
      this.kills++;
      audio.sfx('star');
      this.hud.toast(at('youDowned', { name: name(id) }), 2600);
    } else if (id !== me && (this.flight || Math.hypot(this.player.position.x - AIRFIELD.x, this.player.position.z - AIRFIELD.z) < 120)) {
      this.hud.toast(`💥 ${by !== null ? at('downFeed', { from: name(by), to: name(id) }) : at('crashFeed', { name: name(id) })}`, 2000);
    }
  }
}

/** Interpolated position and attitude from a remote player's snapshots. */
function sample(snaps: Snapshot[]): { pos: THREE.Vector3; yaw: number; pitch: number; roll: number } | null {
  const renderAt = performance.now() - DELAY_MS;
  let a = snaps[0];
  let b = snaps[0];
  for (let i = 0; i < snaps.length - 1; i++) {
    if (snaps[i].t <= renderAt && snaps[i + 1].t >= renderAt) {
      a = snaps[i];
      b = snaps[i + 1];
      break;
    }
    if (snaps[i + 1].t < renderAt) a = b = snaps[i + 1];
  }
  if (!a) return null;
  const k = b.t > a.t ? THREE.MathUtils.clamp((renderAt - a.t) / (b.t - a.t), 0, 1) : 1;
  const lerp = THREE.MathUtils.lerp;
  return {
    pos: new THREE.Vector3(lerp(a.x, b.x, k), lerp(a.y, b.y, k), lerp(a.z, b.z, k)),
    yaw: a.yaw + angleTo(a.yaw, b.yaw) * k,
    pitch: lerp(a.pitch, b.pitch, k),
    roll: lerp(a.roll, b.roll, k),
  };
}
