import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [{
    // Wrangler imports .bin files as an ArrayBuffer and .wasm files as a module; do the same in tests
    name: 'binary-imports',
    enforce: 'pre',
    load(id) {
      if (!/\.(bin|wasm)$/.test(id)) return null;
      const file = JSON.stringify(id);
      return `import { readFileSync } from 'node:fs'; const b = readFileSync(${file}); export default ${id.endsWith('.wasm') ? 'new WebAssembly.Module(b)' : 'b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)'};`;
    },
  }],
});
