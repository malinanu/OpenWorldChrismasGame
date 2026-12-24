/**
 * The airfield and its aircraft. Pilots fly anywhere over the village; the server checks every
 * shot (where it came from, where it was aimed and how often) against its own copy of the planes,
 * so only it decides hits and shoot-downs. The game client gets this table in the `welcome`
 * message and keeps a copy for flying offline (tools/check-fight.mjs keeps the two in step).
 */

export const PLANE_IDS = ['robin', 'hawk', 'galleon'] as const;
export type PlaneId = (typeof PLANE_IDS)[number];

export interface Plane {
  id: PlaneId;
  /** Top speed (m/s); the server allows a little more for lag. */
  maxSpeed: number;
  hp: number;
  /** Damage per shot, seconds between shots, range (m) and shell speed (m/s). */
  damage: number;
  interval: number;
  range: number;
  shellSpeed: number;
  /** How big a target it is: shots passing this close to its centre hit (m). */
  hitRadius: number;
}

/** Roughly the same damage per second; the galleon is slow and tough with a heavy cannon. */
export const PLANES: readonly Plane[] = [
  { id: 'robin', maxSpeed: 55, hp: 100, damage: 4, interval: 0.09, range: 170, shellSpeed: 420, hitRadius: 3.2 },
  { id: 'hawk', maxSpeed: 66, hp: 130, damage: 6, interval: 0.14, range: 190, shellSpeed: 450, hitRadius: 3.4 },
  { id: 'galleon', maxSpeed: 16, hp: 260, damage: 32, interval: 1.1, range: 150, shellSpeed: 130, hitRadius: 5 },
];

/** Where the planes wait: walk up to the apron to board. The runway runs north–south beside it. */
export const AIRFIELD = { x: 122, z: 0, r: 15, runwayX: 140, runwayZ: [-44, 44] as [number, number] };

/** Highest anyone may fly (m) and the edge of the sky over the map (|x|, |z|). */
export const CEILING = 240;
export const SKY_EDGE = 215;
/** Seconds between being shot down and walking again at the airfield. */
export const DOWN_TIME = 3;
/** Tokens to take off (signed in, online). One flight lasts until you climb out, crash or are shot down. */
export const FLY_COST = 1;
/** A shot may start this far from where the server last saw the shooter (m). */
export const MUZZLE_SLACK = 14;
/** …and point this far off the plane's nose (degrees). */
export const AIM_SLACK = 28;
/** A target is also tested where it was this long ago: what the shooter saw on screen. */
export const REWIND = 0.18;
/** Extra hit radius for the 10 Hz position updates (m). */
export const HIT_SLACK = 1.2;

export const getPlane = (id: unknown) => PLANES.find((p) => p.id === id);
export const planeIndex = (p: Plane | null) => (p ? PLANES.indexOf(p) + 1 : 0);
export const nearAirfield = (x: number, z: number, margin = 0) => Math.hypot(x - AIRFIELD.x, z - AIRFIELD.z) < AIRFIELD.r + margin;

/** Facing of a plane: yaw about +y from +z (like walking), pitch up positive. */
export function noseDir(yaw: number, pitch: number): [number, number, number] {
  const c = Math.cos(pitch);
  return [Math.sin(yaw) * c, Math.sin(pitch), Math.cos(yaw) * c];
}

/**
 * Distance along the shot to where it passes `target` closest, if within `radius` of its centre
 * and within `range`; otherwise null. `d` must be a unit vector.
 */
export function shotHits(o: number[], d: number[], target: number[], radius: number, range: number): number | null {
  const v = [target[0] - o[0], target[1] - o[1], target[2] - o[2]];
  const along = v[0] * d[0] + v[1] * d[1] + v[2] * d[2];
  if (along < 0 || along > range) return null;
  const off = Math.hypot(v[0] - d[0] * along, v[1] - d[1] * along, v[2] - d[2] * along);
  return off <= radius ? along : null;
}

export const airTables = () => ({ planes: PLANES, airfield: AIRFIELD, cost: FLY_COST });
