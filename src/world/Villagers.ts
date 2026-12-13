import * as THREE from 'three';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import type { Crowd, CrowdAgent, NavMeshQuery } from '@recast-navigation/core';
import { loadWasm } from 'virtual:wasm-gz';
import { assets } from '../core/AssetLoader';
import type { StaticShape } from '../core/Physics';
import type { NavMeshJob } from './navmesh.worker';
import type { World } from './World';

/** Villagers walk inside this square around the Great Tree (metres from the centre). */
const AREA = 115;
/** Spacing of the ground grid handed to Recast. */
const GRID = 2;
const CHARACTERS = ['Rogue_Hooded', 'Rogue', 'Knight', 'Barbarian', 'Mage', 'Ranger'];
/** Level of detail by distance from the player (same as other players). */
const HIDE_BEYOND = 60;
const HALF_RATE_BEYOND = 25;
const SHADOW_WITHIN = 20;

interface Villager {
  agent: CrowdAgent;
  object: THREE.Group;
  model: THREE.Object3D;
  mixer: THREE.AnimationMixer;
  actions: Map<string, THREE.AnimationAction>;
  current?: THREE.AnimationAction;
  /** Seconds to wait before heading somewhere new. */
  wait: number;
  /** Progress check, to notice being stuck. */
  checkAt: number;
  lastPos: THREE.Vector3;
  yaw: number;
  shadows: boolean;
  skip: boolean;
  animDt: number;
  greeted: number;
}

/**
 * Villagers who stroll around Frostvale on their own: Recast builds a navigation mesh of the
 * village (ground, roads and everything solid), and a Detour crowd walks them between the plaza,
 * the game zones, the arenas and the streets, steering round each other and the player.
 * Local to each player (not shared online), loaded after the village so start-up isn't slower.
 */
export class Villagers {
  readonly group = new THREE.Group();
  private crowd: Crowd | null = null;
  private query: NavMeshQuery | null = null;
  private playerAgent: CrowdAgent | null = null;
  private villagers: Villager[] = [];
  private places: THREE.Vector3[] = [];
  private disposed = false;

  constructor(
    private readonly world: World,
    private readonly count: number,
  ) {}

  /** Builds the navigation mesh in a worker, then brings the villagers out. Fails quietly. */
  async start() {
    if (this.count <= 0) return;
    try {
      const bytes = await loadWasm('recast').catch(() => null);
      const module = bytes ? await WebAssembly.compile(bytes) : null;
      const core = await import('@recast-navigation/core');
      const { default: factory } = await import('@recast-navigation/wasm/wasm');
      const options = module
        ? {
            // Hand Recast the compiled module instead of letting it fetch its own .wasm.
            instantiateWasm(imports: WebAssembly.Imports, done: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) {
              void WebAssembly.instantiate(module, imports).then((i) => done(i, module));
              return {};
            },
          }
        : undefined;
      await core.init((() => (factory as unknown as (o?: object) => Promise<unknown>)(options)) as unknown as typeof factory);
      const data = await this.buildInWorker(module);
      if (this.disposed) return;
      const { navMesh } = core.importNavMesh(data);
      this.query = new core.NavMeshQuery(navMesh);
      this.crowd = new core.Crowd(navMesh, { maxAgents: this.count + 1, maxAgentRadius: 0.6 });
      this.places = this.pointsOfInterest();
      const [clipsGltf, ...models] = await Promise.all([assets.model('animations/Frostvale_Clips.glb'), ...CHARACTERS.map((c) => assets.model(`characters/${c}.glb`))]);
      if (this.disposed) return;
      for (let i = 0; i < this.count; i++) this.spawn(models[i % models.length].scene, clipsGltf.animations, i);
      this.playerAgent = this.crowd.addAgent({ x: 0, y: 0, z: 0 }, { radius: 0.5, height: 1.8, maxSpeed: 0, maxAcceleration: 0 });
    } catch (e) {
      console.warn('Villagers unavailable:', e);
    }
  }

  private buildInWorker(module: WebAssembly.Module | null): Promise<Uint8Array> {
    const { positions, indices } = this.inputGeometry();
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./navmesh.worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (e: MessageEvent<{ data?: Uint8Array; error?: string }>) => {
        worker.terminate();
        if (e.data.data) resolve(e.data.data);
        else reject(new Error(e.data.error));
      };
      worker.onerror = (e) => {
        worker.terminate();
        reject(new Error(e.message));
      };
      const job: NavMeshJob = { module, positions, indices };
      worker.postMessage(job, [positions.buffer, indices.buffer]);
    });
  }

  /** The ground as a grid (roads and level plots included) plus every solid shape as a closed box. */
  private inputGeometry() {
    const pos: number[] = [];
    const idx: number[] = [];
    const n = Math.round((AREA * 2) / GRID) + 1;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const x = -AREA + i * GRID;
        const z = -AREA + j * GRID;
        pos.push(x, this.world.groundY(x, z), z);
      }
    }
    for (let j = 0; j < n - 1; j++) {
      for (let i = 0; i < n - 1; i++) {
        const a = j * n + i;
        // Counter-clockwise from above, so Recast sees the top as walkable.
        idx.push(a, a + n, a + 1, a + 1, a + n, a + n + 1);
      }
    }
    for (const s of this.world.physics.statics) this.addSolid(s, pos, idx);
    return { positions: new Float32Array(pos), indices: new Uint32Array(idx) };
  }

  private addSolid(s: StaticShape, pos: number[], idx: number[]) {
    if (Math.abs(s.x) > AREA + 5 || Math.abs(s.z) > AREA + 5) return;
    const [hx, hy, hz, rot] = s.kind === 'box' ? [s.hx, s.hy, s.hz, s.rotY] : [s.radius, s.halfHeight, s.radius, 0];
    if (hy > 30) return; // the invisible walls at the world's rim
    const c = Math.cos(rot);
    const sn = Math.sin(rot);
    const base = pos.length / 3;
    for (const [dx, dy, dz] of [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1], [-1, 1, -1], [1, 1, -1], [1, 1, 1], [-1, 1, 1]]) {
      const lx = dx * hx;
      const lz = dz * hz;
      // Same turn as the physics (three.js / Jolt rotation about Y).
      pos.push(s.x + lx * c + lz * sn, s.y + dy * hy, s.z - lx * sn + lz * c);
    }
    const faces = [[4, 7, 6, 5], [0, 1, 2, 3], [0, 4, 5, 1], [1, 5, 6, 2], [2, 6, 7, 3], [3, 7, 4, 0]];
    for (const [a, b, cc, d] of faces) idx.push(base + a, base + b, base + cc, base + a, base + cc, base + d);
  }

  /** Where villagers like to go: the plaza most of all, then the game zones, the arenas and the streets. */
  private pointsOfInterest() {
    const d = this.world.data;
    const pts: THREE.Vector3[] = [];
    for (let k = 0; k < 4; k++) pts.push(new THREE.Vector3(0, 0, 0));
    for (const z of d.zones) if (Math.abs(z.position[0]) < AREA && Math.abs(z.position[2]) < AREA) pts.push(new THREE.Vector3(z.position[0], 0, z.position[2]));
    for (const a of this.world.arenas) pts.push(a.center.clone());
    for (const r of this.world.roads.lines) for (let i = 0; i < r.length; i += 12) if (Math.abs(r[i][0]) < AREA && Math.abs(r[i][1]) < AREA) pts.push(new THREE.Vector3(r[i][0], 0, r[i][1]));
    return pts;
  }

  private destination(): THREE.Vector3 | null {
    if (!this.query) return null;
    for (let tries = 0; tries < 4; tries++) {
      const p = this.places[Math.floor(Math.random() * this.places.length)];
      const r = this.query.findRandomPointAroundCircle({ x: p.x, y: this.world.groundY(p.x, p.z), z: p.z }, 10, { halfExtents: { x: 4, y: 6, z: 4 } });
      if (r.success) return new THREE.Vector3(r.randomPoint.x, r.randomPoint.y, r.randomPoint.z);
    }
    return null;
  }

  private spawn(source: THREE.Object3D, clips: THREE.AnimationClip[], i: number) {
    const start = this.destination();
    if (!start || !this.crowd) return;
    const model = cloneSkinned(source);
    const object = new THREE.Group();
    object.add(model);
    object.position.copy(start);
    this.group.add(object);
    const mixer = new THREE.AnimationMixer(model);
    const actions = new Map(clips.map((c) => [c.name, mixer.clipAction(c)]));
    for (const n of ['Waving', 'Cheering']) {
      const a = actions.get(n);
      if (a) {
        a.setLoop(THREE.LoopOnce, 1);
        a.clampWhenFinished = true;
      }
    }
    const agent = this.crowd.addAgent(start, {
      radius: 0.45,
      height: 1.8,
      maxAcceleration: 6,
      maxSpeed: 1.3 + Math.random() * 0.5,
      collisionQueryRange: 2.5,
      pathOptimizationRange: 12,
      separationWeight: 1.5,
    });
    const v: Villager = { agent, object, model, mixer, actions, wait: 1 + i * 0.7, checkAt: 6, lastPos: start.clone(), yaw: Math.random() * Math.PI * 2, shadows: true, skip: false, animDt: 0, greeted: 0 };
    this.play(v, 'Idle_A', 0);
    this.villagers.push(v);
  }

  private play(v: Villager, name: string, fade = 0.25) {
    const next = v.actions.get(name);
    if (!next || next === v.current) return;
    next.reset().setEffectiveWeight(1).fadeIn(fade).play();
    v.current?.fadeOut(fade);
    v.current = next;
  }

  update(dt: number, player: THREE.Vector3) {
    if (!this.crowd) return;
    if (this.playerAgent) this.playerAgent.teleport({ x: player.x, y: player.y, z: player.z });
    this.crowd.update(Math.min(dt, 0.1));
    for (const v of this.villagers) {
      const p = v.agent.position();
      const vel = v.agent.velocity();
      const speed = Math.hypot(vel.x, vel.z);
      v.object.position.set(p.x, p.y, p.z);
      const target = v.agent.target();
      const arrived = Math.hypot(target.x - p.x, target.z - p.z) < 1.2;

      // Pick somewhere new after a pause; give up on a target if not getting anywhere.
      if (arrived || speed < 0.05) v.wait -= dt;
      v.checkAt -= dt;
      if (v.checkAt <= 0) {
        if (!arrived && v.lastPos.distanceTo(v.object.position) < 0.5) v.wait = 0;
        v.lastPos.copy(v.object.position);
        v.checkAt = 6;
      }
      if (v.wait <= 0) {
        const dest = this.destination();
        if (dest) v.agent.requestMoveTarget(dest);
        v.wait = 4 + Math.random() * 8;
      }

      // Face where they walk; turn towards the player when stopping close by, and wave once.
      const dist = Math.hypot(player.x - p.x, player.z - p.z);
      if (speed > 0.15) v.yaw = lerpAngle(v.yaw, Math.atan2(vel.x, vel.z), 1 - Math.exp(-dt * 8));
      else if (dist < 5) v.yaw = lerpAngle(v.yaw, Math.atan2(player.x - p.x, player.z - p.z), 1 - Math.exp(-dt * 4));
      v.model.rotation.y = v.yaw;
      v.greeted = Math.max(0, v.greeted - dt);
      const busy = v.current?.loop === THREE.LoopOnce && v.current.isRunning();
      if (!busy) {
        if (speed < 0.15 && dist < 4 && v.greeted === 0) {
          v.greeted = 30;
          this.play(v, Math.random() < 0.7 ? 'Waving' : 'Cheering', 0.2);
        } else this.play(v, speed > 0.15 ? 'Walking_A' : 'Idle_A');
      }
      const walk = v.actions.get('Walking_A');
      if (walk) walk.timeScale = THREE.MathUtils.clamp(speed / 1.4, 0.6, 1.4);

      // Level of detail, as for other players.
      v.object.visible = dist < HIDE_BEYOND;
      if (!v.object.visible) continue;
      const near = dist < SHADOW_WITHIN;
      if (near !== v.shadows) {
        v.shadows = near;
        v.model.traverse((o) => {
          if ((o as THREE.Mesh).isMesh) o.castShadow = near;
        });
      }
      v.animDt += dt;
      v.skip = dist > HALF_RATE_BEYOND && !v.skip;
      if (v.skip) continue;
      v.mixer.update(v.animDt);
      v.animDt = 0;
    }
  }

  dispose() {
    this.disposed = true;
    this.group.removeFromParent();
  }
}

function lerpAngle(a: number, b: number, k: number) {
  const d = Math.atan2(Math.sin(b - a), Math.cos(b - a));
  return a + d * k;
}
