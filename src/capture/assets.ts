import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

/** The WebAssembly files: the package's file, and its name beside the bundle (`scripts/bundle.mjs` copies them there). */
export const WASM = {
  jpegDecode: { from: '@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm', name: 'mozjpeg_dec.wasm' },
  jpegEncode: { from: '@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm', name: 'mozjpeg_enc.wasm' },
} as const;

/** A compiled WebAssembly module. The runner's types have no browser's and Node's don't name it, so the build (which leaves out the tests) has no `WebAssembly` type: this is its own name. */
type WasmModule = object;
const { compile } = (globalThis as unknown as { WebAssembly: { compile(bytes: Uint8Array): Promise<WasmModule> } }).WebAssembly;

export async function wasm({ from, name }: { from: string; name: string }): Promise<WasmModule> {
  const beside = new URL(`./${name}`, import.meta.url);
  return compile(await readFile(existsSync(beside) ? beside : createRequire(import.meta.url).resolve(from)));
}
