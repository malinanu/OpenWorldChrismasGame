declare module 'virtual:wasm-gz' {
  /** A bundled engine's WebAssembly, unpacked; null when the browser can't unpack gzip itself. */
  export function loadWasm(name: 'jolt' | 'recast' | 'effekseer'): Promise<ArrayBuffer | null>;
}
