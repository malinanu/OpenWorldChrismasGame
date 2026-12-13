/** The parts of Effekseer for WebGL 1.70 the game uses (full typings: EffekseerForWebGL/Release/effekseer.d.ts). */
export interface EffekseerEffect {
  isLoaded: boolean;
}
export interface EffekseerHandle {
  setLocation(x: number, y: number, z: number): void;
  setRotation(x: number, y: number, z: number): void;
  setScale(x: number, y: number, z: number): void;
  setSpeed(speed: number): void;
  stop(): void;
  readonly exists: boolean;
}
export interface EffekseerContext {
  init(gl: WebGLRenderingContext | WebGL2RenderingContext, settings?: { instanceMaxCount?: number; squareMaxCount?: number; enableExtensionsByDefault?: boolean; enablePremultipliedAlpha?: boolean; enableTimerQuery?: boolean }): void;
  loadEffect(path: string, scale?: number, onload?: () => void, onerror?: (reason: string, path: string) => void): EffekseerEffect;
  play(effect: EffekseerEffect, x: number, y: number, z: number): EffekseerHandle | null;
  update(deltaFrames?: number): void;
  draw(): void;
  setProjectionMatrix(m: ArrayLike<number>): void;
  setCameraMatrix(m: ArrayLike<number>): void;
  setRestorationOfStatesFlag(flag: boolean): void;
  stopAll(): void;
}
declare const effekseer: {
  initRuntime(path: string, onload: () => void, onerror: () => void): void;
  createContext(): EffekseerContext | null;
};
export default effekseer;
