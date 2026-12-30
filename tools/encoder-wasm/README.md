`transformer.ts` (AssemblyScript) is the matrix maths behind `src/encoder.ts`: a BERT-layout transformer in 8-bit integers, and the comparison of one vector with thousands. Rebuild after changing it:

```sh
npx --package assemblyscript@0.28.21 asc tools/encoder-wasm/transformer.ts -O3 --noAssert --runtime stub --enable simd --enable relaxed-simd -o src/transformer.wasm
npm test   # compares it with the training library's own output
```
