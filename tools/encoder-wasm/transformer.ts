// The transformer part of the in-worker query encoder (BERT layout, one sequence, no padding).
// Build: see README.md in this folder.
const LANES = 4;
let steps: usize = 0; // step size and zero point of each token in dense()
const MAX_TOKENS = 512;

export function alloc(bytes: i32): usize { return heap.alloc(bytes); }

export function init(): void { steps = heap.alloc(MAX_TOKENS * 8); }

/** Bytes of one weight block: int8 rows, then for each row its scale, its sum times its scale, and its bias. */
// @ts-ignore: decorator
@inline function denseBytes(o: i32, d: i32): usize { return o * d + o * 12; }

/**
 * out[n,o] = x[n,d] * W[o,d]^T + bias, in 8-bit integers. Each token's values are first squeezed into 0..127, which
 * changes the final vectors by less than 0.1% and is several times faster than floats. d must be a multiple of 16,
 * o of 4. `u` is scratch space of n*d bytes.
 */
export function dense(x: usize, n: i32, d: i32, w: usize, o: i32, out: usize, u: usize): void {
  const db: usize = d, scales = w + o * d, sums = scales + o * 4, bias = sums + o * 4;
  for (let i = 0; i < n; i++) squeeze(x + (i * d) * 4, db, u + i * d, i);
  // Four rows of weights at a time for every token, so the weights are read from memory once and stay in cache
  for (let j = 0; j < o; j += 4) {
    const w0 = w + j * d, w1 = w0 + db, w2 = w1 + db, w3 = w2 + db;
    const scale = v128.load(scales + j * 4), sum = v128.load(sums + j * 4), add = v128.load(bias + j * 4);
    let i = 0;
    // Two tokens at a time: a processor can start the next sum before the last one is ready
    for (; i + 1 < n; i += 2) {
      const ui = u + i * d, vi = ui + db;
      let a0 = i32x4.splat(0), a1 = a0, a2 = a0, a3 = a0, c0 = a0, c1 = a0, c2 = a0, c3 = a0;
      for (let k: usize = 0; k < db; k += 16) {
        const p = v128.load(ui + k), q = v128.load(vi + k);
        let row = v128.load(w0 + k); a0 = DOT(row, p, a0); c0 = DOT(row, q, c0);
        row = v128.load(w1 + k); a1 = DOT(row, p, a1); c1 = DOT(row, q, c1);
        row = v128.load(w2 + k); a2 = DOT(row, p, a2); c2 = DOT(row, q, c2);
        row = v128.load(w3 + k); a3 = DOT(row, p, a3); c3 = DOT(row, q, c3);
      }
      const to = out + (i * o + j) * 4;
      v128.store(to, unsqueeze(sums4(a0, a1, a2, a3), i, scale, sum, add));
      v128.store(to + o * 4, unsqueeze(sums4(c0, c1, c2, c3), i + 1, scale, sum, add));
    }
    if (i < n) {
      const ui = u + i * d;
      let a0 = i32x4.splat(0), a1 = a0, a2 = a0, a3 = a0;
      for (let k: usize = 0; k < db; k += 16) {
        const p = v128.load(ui + k);
        a0 = DOT(v128.load(w0 + k), p, a0); a1 = DOT(v128.load(w1 + k), p, a1);
        a2 = DOT(v128.load(w2 + k), p, a2); a3 = DOT(v128.load(w3 + k), p, a3);
      }
      v128.store(out + (i * o + j) * 4, unsqueeze(sums4(a0, a1, a2, a3), i, scale, sum, add));
    }
  }
}
// @ts-ignore: decorator
@inline function DOT(weights: v128, x: v128, total: v128): v128 { return i32x4.relaxed_dot_i8x16_i7x16_add_s(weights, x, total); }
/** The sum of each vector's four lanes. */
// @ts-ignore: decorator
@inline function sums4(a0: v128, a1: v128, a2: v128, a3: v128): v128 {
  const t0 = v128.shuffle<i32>(a0, a1, 0, 4, 1, 5), t1 = v128.shuffle<i32>(a0, a1, 2, 6, 3, 7);
  const t2 = v128.shuffle<i32>(a2, a3, 0, 4, 1, 5), t3 = v128.shuffle<i32>(a2, a3, 2, 6, 3, 7);
  const s0 = i32x4.add(t0, t1), s1 = i32x4.add(t2, t3);
  return i32x4.add(v128.shuffle<i32>(s0, s1, 0, 1, 4, 5), v128.shuffle<i32>(s0, s1, 2, 3, 6, 7));
}
/** Back to floats, undoing squeeze(). */
// @ts-ignore: decorator
@inline function unsqueeze(dot: v128, token: i32, scale: v128, sum: v128, bias: v128): v128 {
  const step = v128.load32_splat(steps + token * 8), zero = v128.load32_splat(steps + token * 8, 4);
  return f32x4.add(f32x4.mul(step, f32x4.sub(f32x4.mul(f32x4.convert_i32x4_s(dot), scale), f32x4.mul(zero, sum))), bias);
}

/** One token's floats as whole numbers from 0 to 127. Remembers the step size and where zero went. */
function squeeze(x: usize, d: usize, u: usize, token: i32): void {
  let lo = f32x4.splat(0), hi = lo;
  for (let k: usize = 0; k < d * 4; k += 16) { const v = v128.load(x + k); lo = f32x4.min(lo, v); hi = f32x4.max(hi, v); }
  const low = Mathf.min(Mathf.min(f32x4.extract_lane(lo, 0), f32x4.extract_lane(lo, 1)), Mathf.min(f32x4.extract_lane(lo, 2), f32x4.extract_lane(lo, 3)));
  const high = Mathf.max(Mathf.max(f32x4.extract_lane(hi, 0), f32x4.extract_lane(hi, 1)), Mathf.max(f32x4.extract_lane(hi, 2), f32x4.extract_lane(hi, 3)));
  const step = Mathf.max((high - low) / 127, 1e-9), zero = Mathf.round(-low / step);
  store<f32>(steps + token * 8, step);
  store<f32>(steps + token * 8, zero, 4);
  const inverse = f32x4.splat(1.0 / step), z = f32x4.splat(zero), top = i8x16.splat(127);
  for (let k: usize = 0; k < d; k += 16) {
    const at = x + k * 4;
    const a = i16x8.narrow_i32x4_s(whole(v128.load(at), inverse, z), whole(v128.load(at, 16), inverse, z));
    const b = i16x8.narrow_i32x4_s(whole(v128.load(at, 32), inverse, z), whole(v128.load(at, 48), inverse, z));
    v128.store(u + k, i8x16.min_u(i8x16.narrow_i16x8_u(a, b), top));
  }
}
// @ts-ignore: decorator
@inline function whole(v: v128, inverse: v128, zero: v128): v128 {
  return i32x4.trunc_sat_f32x4_s(f32x4.nearest(f32x4.add(f32x4.mul(v, inverse), zero)));
}
// @ts-ignore: decorator
@inline function MADD(a: v128, b: v128, c: v128): v128 { return f32x4.relaxed_madd(a, b, c); }
// @ts-ignore: decorator
@inline function lanes(v: v128): f32 {
  return f32x4.extract_lane(v, 0) + f32x4.extract_lane(v, 1) + f32x4.extract_lane(v, 2) + f32x4.extract_lane(v, 3);
}

/**
 * GELU in place. x*erf(x/sqrt 2)/2 depends only on x squared, so it is fitted by a polynomial up to |x| = 4 and is
 * |x|/2 after that. Off by less than 0.0002, far below the rounding in dense().
 */
function gelu(x: usize, n: i32): void {
  const half = f32x4.splat(0.5), one = f32x4.splat(1), four = f32x4.splat(4), sixteenth = f32x4.splat(0.0625);
  for (let i: usize = 0; i < <usize>n * 4; i += 16) {
    const v = v128.load(x + i), t = f32x4.min(f32x4.mul(f32x4.mul(v, v), sixteenth), one);
    let y = f32x4.splat(-5.442881);
    y = MADD(y, t, f32x4.splat(27.3858)); y = MADD(y, t, f32x4.splat(-60.40572)); y = MADD(y, t, f32x4.splat(77.68145));
    y = MADD(y, t, f32x4.splat(-65.57553)); y = MADD(y, t, f32x4.splat(38.8321)); y = MADD(y, t, f32x4.splat(-16.85332));
    y = MADD(y, t, f32x4.splat(6.377925)); y = MADD(y, t, f32x4.splat(1.631217e-5));
    const beyond = f32x4.max(f32x4.sub(f32x4.abs(v), four), f32x4.splat(0));
    v128.store(x + i, f32x4.add(y, f32x4.mul(half, f32x4.add(v, beyond))));
  }
}

export function layerNorm(x: usize, n: i32, d: i32, g: usize, b: usize): void {
  for (let i = 0; i < n; i++) {
    const p = x + (i * d) * 4;
    let total = f32x4.splat(0), squares = total;
    for (let k = 0; k < d; k += LANES) total = f32x4.add(total, v128.load(p + k * 4));
    const mm = f32x4.splat(lanes(total) / (d as f32));
    for (let k = 0; k < d; k += LANES) { const t = f32x4.sub(v128.load(p + k * 4), mm); squares = MADD(t, t, squares); }
    const s = f32x4.splat(1.0 / Mathf.sqrt(lanes(squares) / (d as f32) + 1e-12));
    for (let k = 0; k < d; k += LANES) {
      const y = f32x4.mul(f32x4.sub(v128.load(p + k * 4), mm), s);
      v128.store(p + k * 4, f32x4.add(f32x4.mul(y, v128.load(g + k * 4)), v128.load(b + k * 4)));
    }
  }
}

/**
 * One post-norm BERT layer, in place on x[n,d]. `w` points to the layer's weights in this order:
 * q, k, v, o (weight blocks of d rows), norm1 gain and bias, up (f rows), down (d rows), norm2 gain and bias.
 * `t` is scratch space of (5*n*d + 2*n*f + n) floats.
 */
export function layer(x: usize, n: i32, d: i32, heads: i32, f: i32, w: usize, t: usize): void {
  const nd: usize = (n * d) * 4, dd = denseBytes(d, d), db: usize = d * 4;
  const q = t, k = q + nd, v = k + nd, z = v + nd, y = z + nd, u = y + nd, a = u + (n * f) * 4, bytes = a + ((n + 3) & ~3) * 4;
  let p = w;
  dense(x, n, d, p, d, q, bytes); p += dd;
  dense(x, n, d, p, d, k, bytes); p += dd;
  dense(x, n, d, p, d, v, bytes); p += dd;
  memory.fill(z, 0, nd);
  const hd = d / heads, hb: usize = hd * 4, scale: f32 = 1.0 / Mathf.sqrt(hd as f32);
  for (let h = 0; h < heads; h++) {
    const off: usize = h * hb;
    for (let i = 0; i < n; i++) {
      const qi = q + i * db + off;
      let max: f32 = -1e30;
      for (let j = 0; j < n; j++) {
        const kj = k + j * db + off;
        let s = f32x4.splat(0);
        for (let e: usize = 0; e < hb; e += 16) s = MADD(v128.load(qi + e), v128.load(kj + e), s);
        const r = lanes(s) * scale;
        store<f32>(a + j * 4, r);
        if (r > max) max = r;
      }
      let sum: f32 = 0;
      for (let j = 0; j < n; j++) { const r = Mathf.exp(load<f32>(a + j * 4) - max); store<f32>(a + j * 4, r); sum += r; }
      const zi = z + i * db + off;
      for (let j = 0; j < n; j++) {
        const r = f32x4.splat(load<f32>(a + j * 4) / sum), vj = v + j * db + off;
        for (let e: usize = 0; e < hb; e += 16) v128.store(zi + e, MADD(r, v128.load(vj + e), v128.load(zi + e)));
      }
    }
  }
  dense(z, n, d, p, d, y, bytes); p += dd;
  for (let e: usize = 0; e < nd; e += 16) v128.store(x + e, f32x4.add(v128.load(x + e), v128.load(y + e)));
  layerNorm(x, n, d, p, p + db); p += 2 * db;
  dense(x, n, d, p, f, u, bytes); p += denseBytes(f, d);
  gelu(u, n * f);
  dense(u, n, f, p, d, y, bytes); p += denseBytes(d, f);
  for (let e: usize = 0; e < nd; e += 16) v128.store(x + e, f32x4.add(v128.load(x + e), v128.load(y + e)));
  layerNorm(x, n, d, p, p + db);
}

/** out[i] = query . rows[i], for n rows of d int8 values. The query is int16. d must be a multiple of 16. */
export function dots(query: usize, rows: usize, n: i32, d: i32, out: usize): void {
  for (let i = 0; i < n; i++, rows += d) {
    let a = i32x4.splat(0), b = a;
    for (let k: usize = 0; k < <usize>d; k += 16) {
      const row = v128.load(rows + k);
      a = i32x4.add(a, i32x4.dot_i16x8_s(i16x8.extend_low_i8x16_s(row), v128.load(query + k * 2)));
      b = i32x4.add(b, i32x4.dot_i16x8_s(i16x8.extend_high_i8x16_s(row), v128.load(query + k * 2, 16)));
    }
    a = i32x4.add(a, b);
    store<i32>(out + i * 4, i32x4.extract_lane(a, 0) + i32x4.extract_lane(a, 1) + i32x4.extract_lane(a, 2) + i32x4.extract_lane(a, 3));
  }
}
