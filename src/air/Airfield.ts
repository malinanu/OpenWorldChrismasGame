import * as THREE from 'three';
import type { Physics } from '../core/Physics';
import { signTexture } from '../fight/Arena';
import { Aircraft } from './Aircraft';
import { AIRFIELD, LOOKS, type PlaneId } from './planes';
import { at } from './strings';

export interface AirfieldSite {
  group: THREE.Group;
  /** The parked aircraft on the apron (the fleet you pick from). */
  parked: Map<PlaneId, Aircraft>;
  /** Downloads and parks the fleet (once). */
  parkFleet: () => Promise<void>;
  /** Where a flight starts: the south end of the runway, facing north. */
  start: THREE.Vector3;
  /** Where you walk back in after landing elsewhere or being shot down. */
  home: THREE.Vector3;
  windsock: THREE.Object3D;
}

/** Spots on the apron, facing the runway (east). */
const PARKING: Record<PlaneId, [number, number]> = { robin: [-1, -9], hawk: [-1, 1], galleon: [-3, 11] };

function runwayTexture() {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 1024;
  const g = c.getContext('2d')!;
  g.fillStyle = '#5b6470';
  g.fillRect(0, 0, 128, 1024);
  // A dusting of snow blown across the tarmac.
  for (let i = 0; i < 900; i++) {
    g.fillStyle = `rgba(255,255,255,${0.04 + Math.random() * 0.08})`;
    g.fillRect(Math.random() * 128, Math.random() * 1024, 1 + Math.random() * 3, 1 + Math.random() * 2);
  }
  g.fillStyle = '#f4f6f8';
  for (let y = 120; y < 900; y += 64) g.fillRect(61, y, 6, 36); // centre dashes
  for (const y0 of [12, 1012 - 70]) for (let x = 10; x < 118; x += 14) g.fillRect(x, y0, 8, 70); // threshold stripes
  g.fillRect(0, 0, 4, 1024);
  g.fillRect(124, 0, 4, 1024);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Builds the airfield east of the village: runway, lights, windsock, sign and the parked fleet. */
export async function buildAirfield(ctx: { scene: THREE.Scene; physics: Physics; groundY: (x: number, z: number) => number }): Promise<AirfieldSite> {
  const group = new THREE.Group();
  const { x: ax, z: az, runwayX } = AIRFIELD;
  const [z0, z1] = AIRFIELD.runwayZ;
  const gy = (x: number, z: number) => ctx.groundY(x, z);

  // The runway: a strip of tarmac laid on the levelled ground, with lights down both sides.
  const len = z1 - z0 + 8;
  const strip = new THREE.Mesh(new THREE.PlaneGeometry(13, len, 1, 24), new THREE.MeshStandardMaterial({ map: runwayTexture(), roughness: 0.95 }));
  strip.rotation.x = -Math.PI / 2;
  const pos = strip.geometry.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    // Plane is in XY before the rotation: y becomes -z.
    pos.setZ(i, gy(runwayX + pos.getX(i), -pos.getY(i) + (z0 + z1) / 2) + 0.05);
  }
  strip.position.set(runwayX, 0, (z0 + z1) / 2);
  strip.receiveShadow = true;
  group.add(strip);

  const lightGeo = new THREE.SphereGeometry(0.22, 10, 8);
  const blue = new THREE.MeshStandardMaterial({ color: '#7fb6ff', emissive: '#3f8cff', emissiveIntensity: 2 });
  const green = new THREE.MeshStandardMaterial({ color: '#7dff9a', emissive: '#22d45a', emissiveIntensity: 2 });
  const red = new THREE.MeshStandardMaterial({ color: '#ff8a8a', emissive: '#ff3030', emissiveIntensity: 2 });
  const post = new THREE.CylinderGeometry(0.06, 0.06, 0.5, 6);
  const postMat = new THREE.MeshStandardMaterial({ color: '#3a3f47' });
  const lamp = (x: number, z: number, mat: THREE.Material) => {
    const y = gy(x, z);
    const p = new THREE.Mesh(post, postMat);
    p.position.set(x, y + 0.25, z);
    const l = new THREE.Mesh(lightGeo, mat);
    l.position.set(x, y + 0.55, z);
    group.add(p, l);
  };
  for (let z = z0; z <= z1; z += 8) for (const s of [-7.2, 7.2]) lamp(runwayX + s, z, blue);
  for (let x = -6; x <= 6; x += 3) {
    lamp(runwayX + x, z0 - 3.5, green);
    lamp(runwayX + x, z1 + 3.5, red);
  }

  // The apron: a packed-snow pad where the fleet waits.
  const pad = new THREE.Mesh(new THREE.CircleGeometry(AIRFIELD.r, 48), new THREE.MeshStandardMaterial({ color: '#c9d3df', roughness: 1 }));
  pad.rotation.x = -Math.PI / 2;
  pad.position.set(ax, gy(ax, az) + 0.03, az);
  pad.receiveShadow = true;
  group.add(pad);
  // A taxiway from the apron to the runway.
  const taxi = new THREE.Mesh(new THREE.PlaneGeometry(runwayX - ax - 6, 6), new THREE.MeshStandardMaterial({ color: '#69727e', roughness: 0.95 }));
  taxi.rotation.x = -Math.PI / 2;
  taxi.position.set((ax + runwayX) / 2 + 1, gy((ax + runwayX) / 2, az) + 0.04, az);
  taxi.receiveShadow = true;
  group.add(taxi);

  // Windsock: a striped cone on a pole that swings with the breeze.
  const sockPole = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.12, 6, 8), postMat);
  const sx = runwayX - 11;
  const sz = z0 + 14;
  sockPole.position.set(sx, gy(sx, sz) + 3, sz);
  const windsock = new THREE.Group();
  windsock.position.set(sx, gy(sx, sz) + 5.8, sz);
  const stripes = ['#ff5a2a', '#ffffff', '#ff5a2a', '#ffffff'];
  stripes.forEach((c, i) => {
    const r0 = 0.45 - i * 0.07;
    const seg = new THREE.Mesh(new THREE.CylinderGeometry(r0 - 0.07, r0, 0.6, 12, 1, true), new THREE.MeshStandardMaterial({ color: c, side: THREE.DoubleSide }));
    seg.rotation.z = Math.PI / 2;
    seg.position.x = 0.3 + i * 0.6;
    windsock.add(seg);
  });
  group.add(sockPole, windsock);
  ctx.physics.addCylinder({ x: sx, y: gy(sx, sz) + 3, z: sz }, 3, 0.15);

  // The sign by the road, readable from both sides.
  const signX = ax - AIRFIELD.r - 2;
  const signY = gy(signX, az);
  const wood = new THREE.MeshStandardMaterial({ color: '#6e4426', roughness: 0.85 });
  for (const s of [-2, 2]) {
    const p = new THREE.Mesh(new THREE.BoxGeometry(0.22, 3.2, 0.22), wood);
    p.position.set(signX, signY + 1.6, az + s);
    group.add(p);
    ctx.physics.addBox({ x: signX, y: signY + 1.6, z: az + s }, { x: 0.12, y: 1.6, z: 0.12 }, 0);
  }
  const signMat = new THREE.MeshStandardMaterial({ map: signTexture(`✈️ ${at('airfield')}`), transparent: true, alphaTest: 0.5, roughness: 0.8 });
  for (const back of [false, true]) {
    const board = new THREE.Mesh(new THREE.PlaneGeometry(4.4, 4.4), signMat);
    board.position.set(signX + (back ? 0.03 : -0.03), signY + 2.75, az);
    board.rotation.y = back ? Math.PI / 2 : -Math.PI / 2;
    group.add(board);
  }

  // The fleet, parked nose to the runway. Walls of the planes keep people from walking through them.
  // The models (2 MB) download only when someone comes near: the village shows without them.
  const parked = new Map<PlaneId, Aircraft>();
  let fleet: Promise<void> | null = null;
  const parkFleet = () =>
    (fleet ??= Promise.all(
      (Object.keys(PARKING) as PlaneId[]).map(async (id) => {
        const craft = new Aircraft(id, null);
        await craft.ready;
        const [dx, dz] = PARKING[id];
        const p = new THREE.Vector3(ax + dx, 0, az + dz);
        p.y = gy(p.x, p.z);
        craft.setPose(p, Math.PI / 2, 0, 0);
        group.add(craft.object);
        parked.set(id, craft);
        const s = LOOKS[id].scale;
        const box = new THREE.Box3().setFromObject(craft.object);
        const size = box.getSize(new THREE.Vector3());
        const c = box.getCenter(new THREE.Vector3());
        // Just the body: the wings are low enough to step under or around.
        ctx.physics.addBox({ x: c.x, y: c.y, z: c.z }, { x: Math.min(size.x / 2, 2.6 * s), y: size.y / 2, z: Math.min(size.z / 2, 1.1 * s) }, 0);
      }),
    ).then(() => {}));

  ctx.scene.add(group);
  return {
    group,
    parked,
    parkFleet,
    start: new THREE.Vector3(runwayX, gy(runwayX, z0 + 3), z0 + 3),
    home: new THREE.Vector3(ax - 9, gy(ax - 9, az), az),
    windsock,
  };
}
