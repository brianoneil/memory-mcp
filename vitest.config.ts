import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [{
    // Wrangler imports .bin files as an ArrayBuffer; do the same in tests
    name: 'bin-as-arraybuffer',
    enforce: 'pre',
    load(id) {
      if (!id.endsWith('.bin')) return null;
      const file = JSON.stringify(id);
      return `import { readFileSync } from 'node:fs'; const b = readFileSync(${file}); export default b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);`;
    },
  }],
});
