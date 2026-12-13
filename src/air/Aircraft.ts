import * as THREE from 'three';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { assets } from '../core/AssetLoader';
import { LOOKS, type PlaneId } from './planes';

let airClips: Promise<THREE.AnimationClip[]> | null = null;
/** The pilot's seated pose (animations/Frostvale_Air.glb), loaded once when someone flies. */
export function pilotClips() {
  airClips ??= Promise.all([assets.model('animations/Frostvale_Air.glb'), assets.model('animations/Frostvale_Clips.glb')])
    .then(([a, b]) => [...a.animations, ...b.animations])
    .catch(() => {
      airClips = null;
      return [];
    });
  return airClips;
}

/**
 * One aircraft as drawn: the model, its spinning propeller and the pilot in the seat (the
 * player's own Adventurer, sitting in the open cockpit or standing on the galleon's deck).
 * `object` is placed at the wheels; rotation order YXZ = yaw, then pitch, then roll.
 */
/**
 * The propeller mesh is modelled out at the nose with its node at the plane's origin, so
 * spinning the node swings the blades round the whole plane. Move the vertices onto the
 * hub (once per shared geometry) and the node out to it, so it spins in place.
 */
function centreOnHub(prop: THREE.Object3D) {
  const mesh = prop as THREE.Mesh;
  const geo = mesh.geometry;
  if (!geo) return;
  let c = geo.userData.hub as THREE.Vector3 | undefined;
  if (!c) {
    geo.computeBoundingBox();
    c = geo.boundingBox!.getCenter(new THREE.Vector3());
    geo.translate(-c.x, -c.y, -c.z);
    geo.userData.hub = c;
  }
  prop.position.add(c.clone().multiply(prop.scale).applyQuaternion(prop.quaternion));
}

export class Aircraft {
  readonly object = new THREE.Group();
  /** Turned by pitch and roll; the model and the pilot live in here. */
  readonly body = new THREE.Group();
  private prop: THREE.Object3D | null = null;
  private mixer: THREE.AnimationMixer | null = null;
  private pilot: THREE.Object3D | null = null;
  private loadToken = 0;
  readonly look;
  ready: Promise<void>;

  constructor(
    readonly id: PlaneId,
    char: string | null,
  ) {
    this.look = LOOKS[id];
    this.object.add(this.body);
    this.body.rotation.order = 'YXZ';
    this.ready = this.load(char);
  }

  private async load(char: string | null) {
    const g = await assets.model(this.look.model);
    const model = g.scene.clone(true);
    model.scale.setScalar(this.look.scale);
    this.body.add(model);
    if (this.look.prop) this.prop = model.getObjectByName(this.look.prop) ?? null;
    if (this.prop) centreOnHub(this.prop);
    if (char) await this.setPilot(char);
  }

  /** Put this Adventurer in the seat (or nobody). */
  async setPilot(char: string | null) {
    const mine = ++this.loadToken;
    if (this.pilot) {
      this.body.remove(this.pilot);
      this.pilot = null;
      this.mixer = null;
    }
    if (!char) return;
    const [g, clips] = await Promise.all([assets.model(`characters/${char}.glb`).catch(() => assets.model('characters/Rogue_Hooded.glb')), pilotClips()]);
    if (mine !== this.loadToken) return;
    const pilot = cloneSkinned(g.scene);
    const [x, y, z] = this.look.seat;
    pilot.position.set(x * this.look.scale, y * this.look.scale, z * this.look.scale);
    pilot.scale.setScalar(this.look.pilotScale);
    this.body.add(pilot);
    this.pilot = pilot;
    this.mixer = new THREE.AnimationMixer(pilot);
    const clip = clips.find((c) => c.name === (this.look.seated ? 'Sit_Chair_Idle' : 'Idle_A'));
    if (clip) this.mixer.clipAction(clip).play();
  }

  /** Wheels at `pos`; yaw about +y, pitch nose-up positive, roll right-wing-down positive. */
  setPose(pos: THREE.Vector3, yaw: number, pitch: number, roll: number) {
    this.object.position.copy(pos);
    this.body.rotation.set(-pitch, yaw, roll);
  }

  /** `power` 0..1 spins the propeller. */
  update(dt: number, power: number) {
    if (this.prop) this.prop.rotation.z += dt * (6 + power * 60);
    this.mixer?.update(dt);
  }

  /** A gun's muzzle in world space. */
  muzzle(i: number, out = new THREE.Vector3()) {
    const g = this.look.guns[i % this.look.guns.length];
    out.set(g[0], g[1], g[2]).multiplyScalar(this.look.scale);
    this.body.updateMatrixWorld(true);
    return out.applyMatrix4(this.body.matrixWorld);
  }

  /** The middle of the plane in world space (what shots aim at). */
  centre(out = new THREE.Vector3()) {
    out.set(0, 1.2 * this.look.scale * (this.look.balloon ? 3 : 1), 0);
    this.body.updateMatrixWorld(true);
    return out.applyMatrix4(this.body.matrixWorld);
  }

  setShadows(on: boolean) {
    this.object.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) o.castShadow = on;
    });
  }

  dispose() {
    this.loadToken++;
    this.object.removeFromParent();
  }
}
