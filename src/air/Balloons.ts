import * as THREE from 'three';
import { AIRFIELD } from './planes';

interface Balloon {
  object: THREE.Group;
  home: THREE.Vector3;
  phase: number;
  /** Seconds until it floats back after being popped (0 = up). */
  away: number;
}

const COUNT = 10;
const RADIUS = 2.2;
const COLOURS = ['#e8343f', '#2fa84f', '#ffc21a', '#3f7fe0', '#ff7ad9'];

/**
 * Practice targets: gift balloons drifting over the fields round the airfield. Local to each
 * player (nobody else sees you pop them), so flying offline or alone still has something to aim at.
 */
export class GiftBalloons {
  readonly group = new THREE.Group();
  private list: Balloon[] = [];
  popped = 0;

  constructor(groundY: (x: number, z: number) => number) {
    const rope = new THREE.CylinderGeometry(0.03, 0.03, 3, 4);
    rope.translate(0, -RADIUS - 1.5, 0);
    const ropeMat = new THREE.MeshStandardMaterial({ color: '#f4f0e6' });
    const box = new THREE.BoxGeometry(1.1, 1.1, 1.1);
    box.translate(0, -RADIUS - 3.4, 0);
    const ribbon = new THREE.BoxGeometry(1.16, 0.22, 1.16);
    ribbon.translate(0, -RADIUS - 3.4, 0);
    const ribbonMat = new THREE.MeshStandardMaterial({ color: '#ffd84a', metalness: 0.4, roughness: 0.4 });
    const ball = new THREE.SphereGeometry(RADIUS, 20, 14);
    ball.scale(1, 1.15, 1);
    for (let i = 0; i < COUNT; i++) {
      const a = (i / COUNT) * Math.PI * 2 + 0.3;
      const r = 45 + (i % 3) * 30;
      const home = new THREE.Vector3(AIRFIELD.x + 10 + Math.cos(a) * r, 0, AIRFIELD.z + Math.sin(a) * r * 1.3);
      home.y = groundY(home.x, home.z) + 28 + (i % 4) * 12;
      const colour = COLOURS[i % COLOURS.length];
      const g = new THREE.Group();
      g.add(
        new THREE.Mesh(ball, new THREE.MeshStandardMaterial({ color: colour, roughness: 0.35, metalness: 0.05, emissive: colour, emissiveIntensity: 0.12 })),
        new THREE.Mesh(rope, ropeMat),
        new THREE.Mesh(box, new THREE.MeshStandardMaterial({ color: COLOURS[(i + 2) % COLOURS.length] })),
        new THREE.Mesh(ribbon, ribbonMat),
      );
      g.position.copy(home);
      this.group.add(g);
      this.list.push({ object: g, home, phase: i * 1.7, away: 0 });
    }
  }

  update(dt: number, time: number) {
    for (const b of this.list) {
      if (b.away > 0) {
        b.away -= dt;
        b.object.visible = b.away <= 0;
        if (b.away <= 0) b.object.scale.setScalar(0.01);
        continue;
      }
      if (b.object.scale.x < 1) b.object.scale.setScalar(Math.min(1, b.object.scale.x + dt * 0.8));
      b.object.position.set(b.home.x + Math.sin(time * 0.2 + b.phase) * 6, b.home.y + Math.sin(time * 0.7 + b.phase) * 1.5, b.home.z + Math.cos(time * 0.17 + b.phase) * 6);
      b.object.rotation.y = Math.sin(time * 0.5 + b.phase) * 0.3;
    }
  }

  /** The nearest balloon on a shot's line (and how far along it), or null. */
  test(o: THREE.Vector3, d: THREE.Vector3, range: number, slack = 0): { i: number; along: number } | null {
    let best: { i: number; along: number } | null = null;
    const v = new THREE.Vector3();
    this.list.forEach((b, i) => {
      if (b.away > 0) return;
      v.copy(b.object.position).sub(o);
      const along = v.dot(d);
      if (along < 0 || along > range) return;
      const off = v.addScaledVector(d, -along).length();
      if (off <= RADIUS + slack && (!best || along < best.along)) best = { i, along };
    });
    return best;
  }

  /** Where balloon `i` is (for aiming help). */
  positions(): THREE.Vector3[] {
    return this.list.filter((b) => b.away <= 0).map((b) => b.object.position);
  }

  /** Pop it; it floats back in a while. Returns where it was. */
  pop(i: number): THREE.Vector3 | null {
    const b = this.list[i];
    if (!b || b.away > 0) return null;
    b.away = 25;
    b.object.visible = false;
    this.popped++;
    return b.object.position.clone();
  }
}
