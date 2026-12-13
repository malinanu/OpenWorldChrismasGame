# Rebuilding the vendored Effekseer runtime

`src/vendor/effekseer/` holds Effekseer for WebGL 1.70e, built from source. The prebuilt release zip is fine too, if you can download it.

## Build (Linux, Emscripten 3.1.x)

```sh
git clone --recursive https://github.com/effekseer/EffekseerForWebGL
cd EffekseerForWebGL && git checkout 170e && git submodule update --init --recursive
mkdir build && cd build
emcmake cmake -DAS_WASM=ON ../src
make -j
```

This gives `effekseer.core.js` and `effekseer.wasm`. `effekseer.src.js` and `license.js` come from `src/js/` in the same checkout.

## Make the ES module

1. Concatenate the header comment from the current `effekseer.js`, then `license.js`, `effekseer.core.js` and `effekseer.src.js`.
2. Delete Emscripten's CommonJS/AMD export block at the end of the core part (`if (typeof exports === 'object' ...`).
3. Append `export default effekseer;`.
4. Strict-mode fixes (an ES module is always strict):
   - declare `const splitted_path` and `const moduleOrPromise`;
   - in `setCameraLookAtFromVector`, use the local `upvec` instead of the undefined `upvecVector`.
5. Copy `effekseer.wasm` next to it. `vite.config.ts` (`wasmGz`) ships it gzipped.

## Check

Run `npm run build`, then go near the Boxing Ring in the game. the effects load (no console errors), and hitting the practice snowman shows the hit effect.
