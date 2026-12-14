import type JoltModule from 'jolt-physics/wasm';
import joltWasmUrl from 'jolt-physics/jolt-physics.wasm.wasm?url';

/**
 * The game's physics, on Jolt (https://github.com/jrouwe/JoltPhysics, WebAssembly build).
 * Everything else talks to this small interface — static boxes, cylinders and the terrain mesh,
 * bouncing bodies, ray casts and the player's character — never to Jolt itself.
 *
 * Jolt objects made from JavaScript live in WebAssembly memory until destroyed, so the per-frame
 * paths reuse a few scratch vectors instead of allocating.
 */
type J = typeof JoltModule extends (...args: never[]) => Promise<infer T> ? T : never;
let Jolt: J;

let ready: Promise<void> | null = null;

/** Loads the engine (once). Must resolve before any Physics is created. */
export function initPhysics(): Promise<void> {
  ready ??= (async () => {
    // Jolt fetches its own .wasm: the server sends it brotli-compressed (about 500 KB instead of
    // 2 MB) and the browser compiles it while it downloads. index.html preloads both files.
    const { default: init } = await import('jolt-physics/wasm');
    const wasmUrl = new URL(joltWasmUrl, document.baseURI).href;
    Jolt = await init({
      // Compile while downloading even when the web server labels .wasm as
      // application/octet-stream (which makes the browser refuse to stream it).
      instantiateWasm(imports: WebAssembly.Imports, done: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) {
        void (async () => {
          const res = await fetch(wasmUrl, { credentials: 'same-origin' });
          if (!res.ok) throw new Error(`physics failed to download (${res.status})`);
          const typed = new Response(res.body, { headers: { 'Content-Type': 'application/wasm' } });
          const r = await WebAssembly.instantiateStreaming(typed, imports).catch(async () => WebAssembly.instantiate(await (await fetch(wasmUrl)).arrayBuffer(), imports));
          done(r.instance, r.module);
        })();
        return {};
      },
    } as never);
  })();
  return ready;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}
export interface Quat {
  x: number;
  y: number;
  z: number;
  w: number;
}

/** A static shape as placed in the world, kept for the villagers' navigation mesh. */
export type StaticShape =
  | { kind: 'box'; x: number; y: number; z: number; hx: number; hy: number; hz: number; rotY: number }
  | { kind: 'cylinder'; x: number; y: number; z: number; halfHeight: number; radius: number };

export interface SurfaceOpts {
  friction?: number;
  restitution?: number;
}

/** A body that moves under physics (a thrown snowball, a die). */
export interface DynamicBody {
  translation(): Vec3;
  rotation(): Quat;
  linvel(): Vec3;
  angvel(): Vec3;
}

export interface DynamicOpts extends SurfaceOpts {
  /** A ball of this radius, or a box of these half extents (with rounded edges of `round`). */
  shape: { ball: number } | { box: [number, number, number]; round?: number };
  position: Vec3;
  rotation?: Quat;
  linvel?: Vec3;
  angvel?: Vec3;
  density?: number;
  linearDamping?: number;
  /** Continuous collision detection, for fast small things. */
  ccd?: boolean;
}

/** The player's capsule: moved by asking, stopped by the world, steps up kerbs, sticks to slopes. */
export interface Character {
  /** Try to move by `delta` this step; returns how far it actually went. */
  move(delta: Vec3, dt: number): Vec3;
  readonly grounded: boolean;
  /** Feet position. */
  position(): Vec3;
  teleport(p: Vec3): void;
}

const LAYER_STATIC = 0;
const LAYER_MOVING = 1;

class JoltBody implements DynamicBody {
  constructor(
    readonly body: InstanceType<J['Body']>,
    private readonly iface: InstanceType<J['BodyInterface']>,
  ) {}
  translation() {
    const p = this.body.GetPosition();
    return { x: p.GetX(), y: p.GetY(), z: p.GetZ() };
  }
  rotation() {
    const q = this.body.GetRotation();
    return { x: q.GetX(), y: q.GetY(), z: q.GetZ(), w: q.GetW() };
  }
  linvel() {
    const v = this.body.GetLinearVelocity();
    return { x: v.GetX(), y: v.GetY(), z: v.GetZ() };
  }
  angvel() {
    const v = this.body.GetAngularVelocity();
    return { x: v.GetX(), y: v.GetY(), z: v.GetZ() };
  }
  /** Removed from the world and freed. */
  destroy() {
    const id = this.body.GetID();
    this.iface.RemoveBody(id);
    this.iface.DestroyBody(id);
  }
}

/** A physics world with a fixed 60 Hz step. */
export class Physics {
  /** Static shapes placed so far (boxes and cylinders; the terrain is separate). */
  readonly statics: StaticShape[] = [];
  readonly gravity: number;
  private readonly jolt: InstanceType<J['JoltInterface']>;
  private readonly system: InstanceType<J['PhysicsSystem']>;
  private readonly iface: InstanceType<J['BodyInterface']>;
  private accumulator = 0;
  private readonly step = 1 / 60;
  private readonly characters: JoltCharacter[] = [];
  private disposed = false;

  constructor(gravity = -20) {
    if (!Jolt) throw new Error('initPhysics() first');
    this.gravity = gravity;
    const settings = new Jolt.JoltSettings();
    const pairs = new Jolt.ObjectLayerPairFilterTable(2);
    pairs.EnableCollision(LAYER_STATIC, LAYER_MOVING);
    pairs.EnableCollision(LAYER_MOVING, LAYER_MOVING);
    const bp = new Jolt.BroadPhaseLayerInterfaceTable(2, 2);
    bp.MapObjectToBroadPhaseLayer(LAYER_STATIC, new Jolt.BroadPhaseLayer(0));
    bp.MapObjectToBroadPhaseLayer(LAYER_MOVING, new Jolt.BroadPhaseLayer(1));
    settings.mObjectLayerPairFilter = pairs;
    settings.mBroadPhaseLayerInterface = bp;
    settings.mObjectVsBroadPhaseLayerFilter = new Jolt.ObjectVsBroadPhaseLayerFilterTable(bp, 2, pairs, 2);
    this.jolt = new Jolt.JoltInterface(settings);
    Jolt.destroy(settings);
    this.system = this.jolt.GetPhysicsSystem();
    this.iface = this.system.GetBodyInterface();
    const g = new Jolt.Vec3(0, gravity, 0);
    this.system.SetGravity(g);
    Jolt.destroy(g);
  }

  private addStatic(shape: InstanceType<J['Shape']>, pos: Vec3, q: Quat, opts: SurfaceOpts = {}) {
    const p = new Jolt.RVec3(pos.x, pos.y, pos.z);
    const r = new Jolt.Quat(q.x, q.y, q.z, q.w);
    const s = new Jolt.BodyCreationSettings(shape, p, r, Jolt.EMotionType_Static, LAYER_STATIC);
    s.mFriction = opts.friction ?? 0.5;
    s.mRestitution = opts.restitution ?? 0;
    const body = this.iface.CreateBody(s);
    this.iface.AddBody(body.GetID(), Jolt.EActivation_DontActivate);
    Jolt.destroy(s);
    Jolt.destroy(p);
    Jolt.destroy(r);
  }

  /** A fixed box: centre, half extents, turned `rotY` radians about the vertical. */
  addBox(pos: Vec3, half: Vec3, rotY = 0, opts: SurfaceOpts = {}) {
    const he = new Jolt.Vec3(half.x, half.y, half.z);
    const shape = new Jolt.BoxShape(he, Math.min(0.05, half.x * 0.5, half.y * 0.5, half.z * 0.5));
    Jolt.destroy(he);
    this.addStatic(shape, pos, { x: 0, y: Math.sin(rotY / 2), z: 0, w: Math.cos(rotY / 2) }, opts);
    this.statics.push({ kind: 'box', x: pos.x, y: pos.y, z: pos.z, hx: half.x, hy: half.y, hz: half.z, rotY });
  }

  /** A fixed upright cylinder (centre position). */
  addCylinder(pos: Vec3, halfHeight: number, radius: number, opts: SurfaceOpts = {}) {
    const shape = new Jolt.CylinderShape(halfHeight, radius, Math.min(0.05, radius * 0.5, halfHeight * 0.5));
    this.addStatic(shape, pos, { x: 0, y: 0, z: 0, w: 1 }, opts);
    this.statics.push({ kind: 'cylinder', x: pos.x, y: pos.y, z: pos.z, halfHeight, radius });
  }

  /** A fixed triangle mesh (the terrain), in world coordinates. */
  addTrimesh(vertices: ArrayLike<number>, indices: ArrayLike<number>, opts: SurfaceOpts = {}) {
    const verts = new Jolt.VertexList();
    const v = new Jolt.Float3(0, 0, 0);
    for (let i = 0; i < vertices.length; i += 3) {
      v.x = vertices[i];
      v.y = vertices[i + 1];
      v.z = vertices[i + 2];
      verts.push_back(v);
    }
    const tris = new Jolt.IndexedTriangleList();
    tris.resize(indices.length / 3);
    for (let i = 0; i < indices.length / 3; i++) {
      const t = tris.at(i);
      t.set_mIdx(0, indices[i * 3]);
      t.set_mIdx(1, indices[i * 3 + 1]);
      t.set_mIdx(2, indices[i * 3 + 2]);
    }
    const settings = new Jolt.MeshShapeSettings(verts, tris, new Jolt.PhysicsMaterialList());
    const result = settings.Create();
    if (result.HasError()) throw new Error(`Terrain collider: ${result.GetError().c_str()}`);
    this.addStatic(result.Get(), { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0, w: 1 }, opts);
    Jolt.destroy(settings);
    Jolt.destroy(v);
    Jolt.destroy(verts);
    Jolt.destroy(tris);
  }

  /** A body that falls, bounces and tumbles. */
  addDynamic(o: DynamicOpts): DynamicBody {
    let shape: InstanceType<J['Shape']>;
    let volume: number;
    if ('ball' in o.shape) {
      shape = new Jolt.SphereShape(o.shape.ball);
      volume = (4 / 3) * Math.PI * o.shape.ball ** 3;
    } else {
      const [hx, hy, hz] = o.shape.box;
      const he = new Jolt.Vec3(hx, hy, hz);
      shape = new Jolt.BoxShape(he, o.shape.round ?? 0.02);
      Jolt.destroy(he);
      volume = 8 * hx * hy * hz;
    }
    const q = o.rotation ?? { x: 0, y: 0, z: 0, w: 1 };
    const p = new Jolt.RVec3(o.position.x, o.position.y, o.position.z);
    const r = new Jolt.Quat(q.x, q.y, q.z, q.w);
    const s = new Jolt.BodyCreationSettings(shape, p, r, Jolt.EMotionType_Dynamic, LAYER_MOVING);
    s.mFriction = o.friction ?? 0.5;
    s.mRestitution = o.restitution ?? 0;
    s.mLinearDamping = o.linearDamping ?? 0;
    if (o.ccd) s.mMotionQuality = Jolt.EMotionQuality_LinearCast;
    s.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
    s.mMassPropertiesOverride.mMass = (o.density ?? 1) * volume;
    const body = this.iface.CreateBody(s);
    this.iface.AddBody(body.GetID(), Jolt.EActivation_Activate);
    if (o.linvel) {
      const v = new Jolt.Vec3(o.linvel.x, o.linvel.y, o.linvel.z);
      this.iface.SetLinearVelocity(body.GetID(), v);
      Jolt.destroy(v);
    }
    if (o.angvel) {
      const v = new Jolt.Vec3(o.angvel.x, o.angvel.y, o.angvel.z);
      this.iface.SetAngularVelocity(body.GetID(), v);
      Jolt.destroy(v);
    }
    Jolt.destroy(s);
    Jolt.destroy(p);
    Jolt.destroy(r);
    return new JoltBody(body, this.iface);
  }

  remove(body: DynamicBody) {
    (body as JoltBody).destroy();
  }

  private rayHit?: { ray: InstanceType<J['RRayCast']>; settings: InstanceType<J['RayCastSettings']>; bp: InstanceType<J['BroadPhaseLayerFilter']>; obj: InstanceType<J['ObjectLayerFilter']>; body: InstanceType<J['BodyFilter']>; shape: InstanceType<J['ShapeFilter']> };

  /** Distance along `dir` (unit) to the first static or moving thing within `maxDist`, or null. Characters are never hit. */
  castRay(origin: Vec3, dir: Vec3, maxDist: number): number | null {
    this.rayHit ??= {
      ray: new Jolt.RRayCast(),
      settings: new Jolt.RayCastSettings(),
      bp: new Jolt.BroadPhaseLayerFilter(),
      obj: new Jolt.ObjectLayerFilter(),
      body: new Jolt.BodyFilter(),
      shape: new Jolt.ShapeFilter(),
    };
    const h = this.rayHit;
    h.ray.mOrigin.Set(origin.x, origin.y, origin.z);
    h.ray.mDirection.Set(dir.x * maxDist, dir.y * maxDist, dir.z * maxDist);
    const collector = new Jolt.CastRayClosestHitCollisionCollector();
    this.system.GetNarrowPhaseQuery().CastRay(h.ray, h.settings, collector, h.bp, h.obj, h.body, h.shape);
    const hit = collector.HadHit() ? collector.get_mHit().mFraction * maxDist : null;
    Jolt.destroy(collector);
    return hit;
  }

  /** The player's capsule (`halfHeight` of the straight part, `radius`), feet at `feet`. */
  createCharacter(feet: Vec3, o: { halfHeight: number; radius: number; maxSlopeDeg: number; stepUp: number; snapDown: number }): Character {
    const c = new JoltCharacter(this.jolt, this.system, feet, o);
    this.characters.push(c);
    return c;
  }

  update(dt: number) {
    this.accumulator += dt;
    let steps = 0;
    while (this.accumulator >= this.step && steps < 4) {
      this.jolt.Step(this.step, 1);
      this.accumulator -= this.step;
      steps++;
    }
    if (steps === 4) this.accumulator = 0;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const c of this.characters) c.dispose();
    Jolt.destroy(this.jolt);
  }
}

class JoltCharacter implements Character {
  private readonly character: InstanceType<J['CharacterVirtual']>;
  private readonly update: InstanceType<J['ExtendedUpdateSettings']>;
  private readonly filters: { bp: InstanceType<J['DefaultBroadPhaseLayerFilter']>; obj: InstanceType<J['DefaultObjectLayerFilter']>; body: InstanceType<J['BodyFilter']>; shape: InstanceType<J['ShapeFilter']> };
  private readonly vel = new Jolt.Vec3(0, 0, 0);
  private readonly gravity: InstanceType<J['Vec3']>;
  private readonly allocator: InstanceType<J['TempAllocator']>;
  grounded = false;

  constructor(
    jolt: InstanceType<J['JoltInterface']>,
    system: InstanceType<J['PhysicsSystem']>,
    feet: Vec3,
    o: { halfHeight: number; radius: number; maxSlopeDeg: number; stepUp: number; snapDown: number },
  ) {
    // Capsule standing on its origin, so positions are the feet.
    const offset = new Jolt.Vec3(0, o.halfHeight + o.radius, 0);
    const shape = new Jolt.RotatedTranslatedShapeSettings(offset, Jolt.Quat.prototype.sIdentity(), new Jolt.CapsuleShapeSettings(o.halfHeight, o.radius)).Create().Get();
    Jolt.destroy(offset);
    const s = new Jolt.CharacterVirtualSettings();
    s.mShape = shape;
    s.mMaxSlopeAngle = (o.maxSlopeDeg * Math.PI) / 180;
    s.mCharacterPadding = 0.02;
    s.mPenetrationRecoverySpeed = 1;
    s.mPredictiveContactDistance = 0.1;
    s.mSupportingVolume = new Jolt.Plane(Jolt.Vec3.prototype.sAxisY(), -o.radius);
    const p = new Jolt.RVec3(feet.x, feet.y, feet.z);
    this.character = new Jolt.CharacterVirtual(s, p, Jolt.Quat.prototype.sIdentity(), system);
    Jolt.destroy(s);
    Jolt.destroy(p);
    this.update = new Jolt.ExtendedUpdateSettings();
    this.update.mWalkStairsStepUp = new Jolt.Vec3(0, o.stepUp, 0);
    this.update.mStickToFloorStepDown = new Jolt.Vec3(0, -o.snapDown, 0);
    this.filters = {
      bp: new Jolt.DefaultBroadPhaseLayerFilter(jolt.GetObjectVsBroadPhaseLayerFilter(), LAYER_MOVING),
      obj: new Jolt.DefaultObjectLayerFilter(jolt.GetObjectLayerPairFilter(), LAYER_MOVING),
      body: new Jolt.BodyFilter(),
      shape: new Jolt.ShapeFilter(),
    };
    const g = system.GetGravity();
    this.gravity = new Jolt.Vec3(g.GetX(), g.GetY(), g.GetZ());
    this.allocator = jolt.GetTempAllocator();
  }

  move(delta: Vec3, dt: number): Vec3 {
    const before = this.position();
    const step = Math.max(dt, 1e-4);
    this.vel.Set(delta.x / step, delta.y / step, delta.z / step);
    this.character.SetLinearVelocity(this.vel);
    this.character.ExtendedUpdate(step, this.gravity, this.update, this.filters.bp, this.filters.obj, this.filters.body, this.filters.shape, this.allocator);
    this.grounded = this.character.GetGroundState() === Jolt.EGroundState_OnGround;
    const after = this.position();
    return { x: after.x - before.x, y: after.y - before.y, z: after.z - before.z };
  }

  position(): Vec3 {
    const p = this.character.GetPosition();
    return { x: p.GetX(), y: p.GetY(), z: p.GetZ() };
  }

  teleport(p: Vec3) {
    const v = new Jolt.RVec3(p.x, p.y, p.z);
    this.character.SetPosition(v);
    Jolt.destroy(v);
    this.vel.Set(0, 0, 0);
    this.character.SetLinearVelocity(this.vel);
  }

  dispose() {
    Jolt.destroy(this.character);
    Jolt.destroy(this.update);
  }
}
