import * as THREE from 'three';

interface Shell {
  p: THREE.Vector3;
  d: THREE.Vector3;
  speed: number;
  /** Metres left to fly before it hits something or runs out of range. */
  left: number;
  ball: boolean;
  /** Called where it stops: `hit` when it struck the ground or a wall (not at the end of its range). */
  done?: (at: THREE.Vector3, hit: boolean) => void;
  hit: boolean;
}

const MAX = 240;
const TRACER_LEN = 7;

/**
 * Everyone's gunfire: glowing tracer streaks for the planes' guns and dark cannonballs (with a
 * smoke trail) for the galleon. Two instanced meshes, so a sky full of bullets is two draw calls.
 */
export class Tracers {
  readonly group = new THREE.Group();
  private shells: Shell[] = [];
  private streaks: THREE.InstancedMesh;
  private balls: THREE.InstancedMesh;
  private m = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private s = new THREE.Vector3();
  private up = new THREE.Vector3(0, 0, 1);
  /** Smoke behind cannonballs (set by the owner). */
  onTrail?: (at: THREE.Vector3) => void;

  constructor() {
    const streakGeo = new THREE.CylinderGeometry(0.07, 0.07, 1, 5, 1, true);
    streakGeo.rotateX(Math.PI / 2); // along +z
    streakGeo.translate(0, 0, -0.5); // the head leads, the tail streams behind
    this.streaks = new THREE.InstancedMesh(streakGeo, new THREE.MeshBasicMaterial({ color: '#ffe07a', transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false }), MAX);
    this.balls = new THREE.InstancedMesh(new THREE.SphereGeometry(0.32, 10, 8), new THREE.MeshStandardMaterial({ color: '#25262b', roughness: 0.5, metalness: 0.6 }), 32);
    for (const im of [this.streaks, this.balls]) {
      im.count = 0;
      im.frustumCulled = false;
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    }
    this.group.add(this.streaks, this.balls);
  }

  /**
   * Fire a shell from `o` along unit `d`. `stopAt`: where it hits the world (metres), if it does.
   */
  fire(o: THREE.Vector3, d: THREE.Vector3, speed: number, range: number, ball: boolean, stopAt: number | null, done?: Shell['done']) {
    if (this.shells.length >= MAX) this.shells.shift();
    const hit = stopAt !== null && stopAt < range;
    this.shells.push({ p: o.clone(), d: d.clone().normalize(), speed, left: hit ? stopAt! : range, ball, done, hit });
  }

  update(dt: number) {
    let ns = 0;
    let nb = 0;
    this.shells = this.shells.filter((sh) => {
      const step = Math.min(sh.left, sh.speed * dt);
      sh.p.addScaledVector(sh.d, step);
      sh.left -= step;
      if (sh.ball) sh.d.y -= dt * 0.08; // a little drop on the long cannon shots
      if (sh.left <= 0.001) {
        sh.done?.(sh.p, sh.hit);
        return false;
      }
      this.q.setFromUnitVectors(this.up, sh.d);
      if (sh.ball) {
        if (nb < this.balls.instanceMatrix.count) {
          this.m.compose(sh.p, this.q, this.s.set(1, 1, 1));
          this.balls.setMatrixAt(nb++, this.m);
        }
        if (Math.random() < dt * 30) this.onTrail?.(sh.p);
      } else if (ns < MAX) {
        this.m.compose(sh.p, this.q, this.s.set(1, 1, TRACER_LEN));
        this.streaks.setMatrixAt(ns++, this.m);
      }
      return true;
    });
    this.streaks.count = ns;
    this.balls.count = nb;
    this.streaks.instanceMatrix.needsUpdate = true;
    this.balls.instanceMatrix.needsUpdate = true;
  }
}
