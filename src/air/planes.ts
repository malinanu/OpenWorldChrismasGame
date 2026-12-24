/**
 * The aircraft at the airfield. The combat numbers (top speed, health, guns) mirror
 * server/src/air.ts, which sends its own copy in the `welcome` message; this copy is for flying
 * offline (tools/check-fight.mjs keeps the two in step). The rest is how each one looks and flies.
 */

export type PlaneId = 'robin' | 'hawk' | 'galleon';

export interface PlaneDef {
  id: PlaneId;
  maxSpeed: number;
  hp: number;
  damage: number;
  interval: number;
  range: number;
  shellSpeed: number;
  hitRadius: number;
}

export interface PlaneLook {
  emoji: string;
  model: string;
  /** Model scale (the files are about 5 m long). */
  scale: number;
  /** Balloon: climbs and sinks with the burner, can hover, no stalling. */
  balloon?: boolean;
  /** Take-off speed and cruising speed (m/s). */
  minSpeed: number;
  cruise: number;
  /** Acceleration (m/s²), pitch and turn rates (rad/s), and how far it banks into a turn. */
  accel: number;
  pitchRate: number;
  turnRate: number;
  bank: number;
  /** Where the pilot sits (model space, before scale), and how big they are. */
  seat: [number, number, number];
  pilotScale: number;
  /** Sitting in the cockpit (the head shows above the rim) or standing on deck. */
  seated: boolean;
  /** Gun muzzles (model space, before scale). */
  guns: [number, number, number][];
  /** The node that spins (the propeller), if any, and the axis it spins about. */
  prop?: string;
  /** Chase camera: distance behind and height above. */
  camDist: number;
  camHeight: number;
  /** Bigger planes need a bigger collision probe (m). */
  size: number;
  /** Engine sound: base pitch. */
  engineHz: number;
}

export let PLANES: PlaneDef[] = [
  { id: 'robin', maxSpeed: 55, hp: 100, damage: 4, interval: 0.09, range: 170, shellSpeed: 420, hitRadius: 3.2 },
  { id: 'hawk', maxSpeed: 66, hp: 130, damage: 6, interval: 0.14, range: 190, shellSpeed: 450, hitRadius: 3.4 },
  { id: 'galleon', maxSpeed: 16, hp: 260, damage: 32, interval: 1.1, range: 150, shellSpeed: 130, hitRadius: 5 },
];

export let AIRFIELD = { x: 122, z: 0, r: 15, runwayX: 140, runwayZ: [-44, 44] as [number, number] };
export const CEILING = 240;
export const SKY_EDGE = 215;
export const DOWN_TIME = 3;
/** Tokens to take off when signed in and online (server/src/air.ts FLY_COST; the server's value arrives in `welcome`). */
export let FLY_COST = 1;

export const LOOKS: Record<PlaneId, PlaneLook> = {
  robin: {
    emoji: '🛩️',
    model: 'aircraft/cartoon_airplane.glb',
    scale: 1.15,
    minSpeed: 20,
    cruise: 36,
    accel: 13,
    pitchRate: 1.35,
    turnRate: 1.0,
    bank: 0.95,
    seat: [0, 1.28, -0.05],
    pilotScale: 0.78,
    seated: true,
    guns: [[-0.55, 1.25, 2.1], [0.55, 1.25, 2.1]],
    prop: 'propeller_low_Propeller_0',
    camDist: 12,
    camHeight: 5,
    size: 2.6,
    engineHz: 72,
  },
  hawk: {
    emoji: '✈️',
    model: 'aircraft/low_poly_plane.glb',
    scale: 1.45,
    minSpeed: 24,
    cruise: 44,
    accel: 12,
    pitchRate: 1.1,
    turnRate: 0.85,
    bank: 1.05,
    seat: [0, 0.98, 0.5],
    pilotScale: 0.6,
    seated: true,
    guns: [[-0.9, 0.8, 2.2], [0.9, 0.8, 2.2]],
    camDist: 13,
    camHeight: 5.2,
    size: 2.8,
    engineHz: 96,
  },
  galleon: {
    emoji: '🎈',
    model: 'aircraft/pirate_balloon.glb',
    scale: 1.2,
    balloon: true,
    minSpeed: 0,
    cruise: 9,
    accel: 3,
    pitchRate: 0,
    turnRate: 0.55,
    bank: 0.08,
    seat: [0, 1.95, -1.6],
    pilotScale: 0.9,
    seated: false,
    guns: [[0, 2.2, 3.9]],
    camDist: 20,
    camHeight: 7,
    size: 4,
    engineHz: 40,
  },
};

export const plane = (id: unknown) => PLANES.find((p) => p.id === id);
export const planeAt = (index: number) => PLANES[index - 1];

/** The server's tables arrive in `welcome`: use them (they win over the copy above). */
export function setAirTables(t: { planes?: PlaneDef[]; airfield?: typeof AIRFIELD; cost?: number } | undefined) {
  if (t?.planes?.length) PLANES = t.planes;
  if (t?.airfield) AIRFIELD = t.airfield;
  if (typeof t?.cost === 'number') FLY_COST = t.cost;
}

/** Facing of a plane: yaw about +y from +z (like walking), pitch up positive. */
export function noseDir(yaw: number, pitch: number): [number, number, number] {
  const c = Math.cos(pitch);
  return [Math.sin(yaw) * c, Math.sin(pitch), Math.cos(yaw) * c];
}

/** 1–5 pips for the picker. */
export function airPips(p: PlaneDef, look: PlaneLook) {
  const clamp = (n: number) => Math.max(1, Math.min(5, Math.round(n)));
  return {
    speed: clamp(p.maxSpeed / 13),
    agility: clamp(look.turnRate * 4.6),
    armour: clamp(p.hp / 52),
    firepower: clamp(p.damage / 7),
  };
}
