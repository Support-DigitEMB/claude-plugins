/* The tracing engine: pixels in, curves out. Our own code, plain JavaScript, no DOM: the page runs it in a Web Worker, the tests in Node.
   picture -> colours (median cut, k-means and merging in a perceptual space, counted on flat areas so edge blends never become colours)
   -> every pixel given to one colour (blend pixels are judged by the flat areas on either side of them) -> specks merged into what surrounds
   them -> one shape per colour, stacked from the back to the front, each shape reaching a little under the shapes above it -> outline at the
   half-coverage line, so soft edges give sub-pixel positions -> corners, straight runs and circles found -> cubic curves fitted by least squares. */
function TracerEngine() {
  "use strict";
  var MAX_COLORS = 16, NONE = 255, GONE = 254;              // NONE: see-through; GONE: the removed white around the design

  /* ---------------------------------------------------------------- colour */
  var LIN = new Float64Array(256);
  for (var li = 0; li < 256; li++) { var lv = li / 255; LIN[li] = lv <= 0.04045 ? lv / 12.92 : Math.pow((lv + 0.055) / 1.055, 2.4); }
  function lab(r, g, b, out, o) {                           // a perceptual space (OKLab): equal steps look equally different
    var R = LIN[r], G = LIN[g], B = LIN[b];
    var l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
    var m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
    var s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
    out[o] = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
    out[o + 1] = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
    out[o + 2] = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  }
  function hex(c) { return "#" + ((1 << 24) | (c[0] << 16) | (c[1] << 8) | c[2]).toString(16).slice(1).toUpperCase(); }

  /* ---------------------------------------------------------------- the palette */
  function flatMap(px, w, h, tol) {                         // 1 = part of a flat 2 x 2 block: a real colour area, not an edge blend
    var flat = new Uint8Array(w * h);
    for (var y = 0; y < h - 1; y++) {
      for (var x = 0; x < w - 1; x++) {
        var i = y * w + x, a = i * 4, b = a + 4, c = a + w * 4, d = c + 4;
        if (px[a + 3] < 250 || px[b + 3] < 250 || px[c + 3] < 250 || px[d + 3] < 250) continue;
        var ok = true;
        for (var k = 0; k < 3 && ok; k++) {
          var v0 = px[a + k], v1 = px[b + k], v2 = px[c + k], v3 = px[d + k];
          var lo = v0 < v1 ? v0 : v1, hi = v0 < v1 ? v1 : v0;
          if (v2 < lo) lo = v2; if (v2 > hi) hi = v2; if (v3 < lo) lo = v3; if (v3 > hi) hi = v3;
          if (hi - lo > tol) ok = false;
        }
        if (ok) { flat[i] = 1; flat[i + 1] = 1; flat[i + w] = 1; flat[i + w + 1] = 1; }
      }
    }
    return flat;
  }
  var DIRS = [[1, 0], [0, 1], [1, 1], [1, -1]];
  function ridge(px, w, h, x, y) {                          // is this pixel a peak across some direction (a thin line)? -> direction + 1, or 0
    var i = (y * w + x) * 4, best = 0, dir = 0, slope = 0;
    for (var d = 0; d < 4; d++) {
      var dx = DIRS[d][0], dy = DIRS[d][1];
      if (x - dx < 0 || x + dx >= w || y - dy < 0 || y - dy >= h || y + dy < 0 || y + dy >= h) continue;
      var p = ((y - dy) * w + x - dx) * 4, q = ((y + dy) * w + x + dx) * 4;
      if (px[p + 3] < 128 || px[q + 3] < 128) continue;
      var a0 = px[i] - px[p], a1 = px[i + 1] - px[p + 1], a2 = px[i + 2] - px[p + 2];
      var b0 = px[i] - px[q], b1 = px[i + 1] - px[q + 1], b2 = px[i + 2] - px[q + 2];
      var dot = a0 * b0 + a1 * b1 + a2 * b2, g0 = a0 - b0, g1 = a1 - b1, g2 = a2 - b2, gg = g0 * g0 + g1 * g1 + g2 * g2;
      if (gg > slope) slope = gg;
      if (dot > 600 && dot > best) { best = dot; dir = d + 1; }
    }
    return slope > 2 * best ? 0 : dir;                      // an edge that runs almost along that direction is not a line
  }
  function makePalette(px, w, h, flat, want) {
    var n = w * h, i, k, vis = 0, core = 0, diff = 0, dn = 0;
    for (i = 0; i < n; i++) {
      if (px[i * 4 + 3] < 128) continue;
      vis++;
      if (!flat[i]) continue;
      core++;
      if (i + 1 < n && flat[i + 1]) {                       // uneven colour inside flat areas: JPG noise or shading, not the edges
        var d0 = Math.abs(px[i * 4] - px[i * 4 + 4]), d1 = Math.abs(px[i * 4 + 1] - px[i * 4 + 5]), d2 = Math.abs(px[i * 4 + 2] - px[i * 4 + 6]);
        if (d0 <= 12 && d1 <= 12 && d2 <= 12) { diff += d0 + d1 + d2; dn += 3; }
      }
    }
    if (!vis) return { colors: [], core: 0, visible: 0, noise: 0, bins: 0 };
    var noise = dn ? diff / dn : 0, plain = core / vis > 0.5 ? 0.02 : 0.25;
    var wt = new Float64Array(32768), num = new Float64Array(32768), solid = new Float64Array(32768), sr = new Float64Array(32768), sg = new Float64Array(32768), sb = new Float64Array(32768);
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        i = y * w + x; k = i * 4;
        if (px[k + 3] < 128) continue;
        var f = flat[i] ? 1 : px[k + 3] < 250 ? 0.01 : ridge(px, w, h, x, y) ? 0.35 : plain;
        var bin = (px[k] >> 3) << 10 | (px[k + 1] >> 3) << 5 | px[k + 2] >> 3;
        wt[bin] += f; num[bin]++; if (flat[i]) solid[bin]++; sr[bin] += f * px[k]; sg[bin] += f * px[k + 1]; sb[bin] += f * px[k + 2];
      }
    }
    var ids = [], total = 0, L = [], W = [], Q = [], tmp = [0, 0, 0];
    for (i = 0; i < 32768; i++) if (wt[i] > 0) { ids.push(i); total += wt[i]; }
    ids.forEach(function (id) {
      lab(Math.round(sr[id] / wt[id]), Math.round(sg[id] / wt[id]), Math.round(sb[id] / wt[id]), tmp, 0);
      L.push(tmp[0], tmp[1], tmp[2]); W.push(wt[id]); Q.push([num[id], solid[id]]);
    });
    /* how many bins hold 95% of the picture: a few for a logo, hundreds for a photo */
    var sorted = W.slice().sort(function (a, b) { return b - a; }), acc = 0, bins = 0;
    while (bins < sorted.length && acc < total * 0.95) acc += sorted[bins++];
    /* median cut: split the box with the most spread, across its widest axis, at the weighted middle */
    function box(list) {
      var s = 0, m = [0, 0, 0], v = [0, 0, 0], a, j;
      list.forEach(function (q) { s += W[q]; for (a = 0; a < 3; a++) m[a] += W[q] * L[q * 3 + a]; });
      for (a = 0; a < 3; a++) m[a] /= s;
      list.forEach(function (q) { for (a = 0; a < 3; a++) { j = L[q * 3 + a] - m[a]; v[a] += W[q] * j * j; } });
      var ax = v[0] >= v[1] && v[0] >= v[2] ? 0 : v[1] >= v[2] ? 1 : 2;
      return { list: list, w: s, m: m, ax: ax, spread: v[0] + v[1] + v[2] };
    }
    var boxes = [box(W.map(function (_, q) { return q; }))], start = Math.max(24, want * 2);
    while (boxes.length < start) {
      var bi = -1, bs = total * 1e-7;
      boxes.forEach(function (b, q) { if (b.list.length > 1 && b.spread > bs) { bs = b.spread; bi = q; } });
      if (bi < 0) break;
      var bx = boxes[bi], cut = bx.m[bx.ax], lo = [], hi = [];
      bx.list.forEach(function (q) { (L[q * 3 + bx.ax] <= cut ? lo : hi).push(q); });
      if (!lo.length || !hi.length) { bx.spread = 0; continue; }
      boxes.splice(bi, 1, box(lo), box(hi));
    }
    var C = boxes.map(function (b) { return { w: b.w, m: b.m.slice() }; });
    function settle(rounds) {                               // k-means on the bins
      for (var r = 0; r < rounds; r++) {
        var S = C.map(function () { return [0, 0, 0, 0, 0, 0]; }), moved = 0;
        for (var q = 0; q < W.length; q++) {
          var bd = Infinity, bc = 0;
          for (var c = 0; c < C.length; c++) {
            var d0 = L[q * 3] - C[c].m[0], d1 = L[q * 3 + 1] - C[c].m[1], d2 = L[q * 3 + 2] - C[c].m[2], dd = d0 * d0 + d1 * d1 + d2 * d2;
            if (dd < bd) { bd = dd; bc = c; }
          }
          var t = S[bc]; t[0] += W[q]; t[1] += W[q] * L[q * 3]; t[2] += W[q] * L[q * 3 + 1]; t[3] += W[q] * L[q * 3 + 2]; t[4] += Q[q][0]; t[5] += Q[q][1];
        }
        C = C.map(function (c, j) {
          if (!(S[j][0] > 0)) return null;
          var m = [S[j][1] / S[j][0], S[j][2] / S[j][0], S[j][3] / S[j][0]];
          moved = Math.max(moved, Math.abs(m[0] - c.m[0]) + Math.abs(m[1] - c.m[1]) + Math.abs(m[2] - c.m[2]));
          return { w: S[j][0], m: m, flat: S[j][5] / S[j][4], area: S[j][5] };
        }).filter(Boolean);
        if (moved < 1e-5) break;
      }
    }
    function join(a, b) {
      var A = C[a], B = C[b], s = A.w + B.w;
      C[a] = { w: s, area: (A.area || 0) + (B.area || 0), flat: ((A.flat || 0) * A.w + (B.flat || 0) * B.w) / s, m: [0, 1, 2].map(function (q) { return (A.m[q] * A.w + B.m[q] * B.w) / s; }) };
      C.splice(b, 1);
    }
    function near(limit) {                                  // near-identical colours become one
      for (;;) {
        var bd = limit * limit, pa = -1, pb = -1, E = C.map(function (c) { return fromLab(c.m); });
        for (var a = 0; a < C.length; a++) for (var b = a + 1; b < C.length; b++) {
          var e = 0; for (var q = 0; q < 3; q++) e += (C[a].m[q] - C[b].m[q]) * (C[a].m[q] - C[b].m[q]);
          var gap = Math.hypot(E[a][0] - E[b][0], E[a][1] - E[b][1], E[a][2] - E[b][2]);
          /* in plain numbers: a few steps apart is the same colour too, more so when both are very dark or the picture is noisy */
          if ((e < 0.0036 || gap < 24 && Math.max(E[a][0], E[a][1], E[a][2], E[b][0], E[b][1], E[b][2]) < 70) && gap < (noise > 0.33 ? 27 : Math.max(E[a][0], E[a][1], E[a][2], E[b][0], E[b][1], E[b][2]) < 70 ? 24 : 15)) e = Math.min(e, gap * 1e-6);
          if (e < bd) { bd = e; pa = a; pb = b; }
        }
        if (pa < 0) return;
        join(pa, pb);
      }
    }
    var alike = 0.028 + Math.min(0.05, noise * 0.01);
    /* a colour seen almost only in edge pixels, and lying between two other colours, is a blend and not a colour of the picture */
    function dropBlends() {
      if (core / vis < 0.4) return;
      for (;;) {
        var worst = -1, low = 0.2, E = C.map(function (c) { return fromLab(c.m); });
        C.forEach(function (c, q) {
          if (c.flat >= low || c.area > vis * 0.004) return;
          for (var a = 0; a < C.length; a++) for (var b = a + 1; b < C.length; b++) {
            if (a === q || b === q || C[a].flat < c.flat && C[b].flat < c.flat) continue;
            var u = [0, 1, 2].map(function (z) { return E[a][z] - E[b][z]; }), v = [0, 1, 2].map(function (z) { return E[q][z] - E[b][z]; });
            var uu = u[0] * u[0] + u[1] * u[1] + u[2] * u[2], t = uu ? (v[0] * u[0] + v[1] * u[1] + v[2] * u[2]) / uu : 0;
            if (t < 0.06 || t > 0.94) continue;
            if (Math.hypot(v[0] - t * u[0], v[1] - t * u[1], v[2] - t * u[2]) < 20) { worst = q; low = c.flat; return; }
          }
        });
        if (worst < 0 || C.length < 3) return;
        C.splice(worst, 1);
      }
    }
    settle(12);
    for (var again = 0; again < 3; again++) { near(alike); settle(4); dropBlends(); near(alike); settle(3); }
    near(alike);
    while (C.length > want) {                               // still too many: join the pair whose loss is smallest for its size
      var bl = Infinity, ja = 0, jb = 1;
      for (var a1 = 0; a1 < C.length; a1++) for (var b1 = a1 + 1; b1 < C.length; b1++) {
        var e1 = 0; for (var q1 = 0; q1 < 3; q1++) e1 += (C[a1].m[q1] - C[b1].m[q1]) * (C[a1].m[q1] - C[b1].m[q1]);
        var loss = e1 * Math.pow(C[a1].w * C[b1].w / (C[a1].w + C[b1].w), 0.6);
        if (loss < bl) { bl = loss; ja = a1; jb = b1; }
      }
      join(ja, jb);
    }
    settle(6); near(alike);
    return { colors: C, core: core / vis, visible: vis / n, noise: noise, bins: bins };
  }

  /* ---------------------------------------------------------------- one colour for every pixel */
  function labelPixels(px, w, h, flat, C, plain) {
    var n = w * h, lb = new Uint8Array(n), colorCount = C.length, tmp = [0, 0, 0], i, k, c;
    var LR = new Float64Array(colorCount * 3), memo = new Int32Array(65536).fill(-1), memoL = new Uint8Array(65536);
    for (c = 0; c < colorCount; c++) for (k = 0; k < 3; k++) LR[c * 3 + k] = C[c].m[k];
    function nearest(r, g, b) {
      var slotKey = r << 16 | g << 8 | b, slot = (slotKey ^ (slotKey >>> 7)) & 65535;
      if (memo[slot] === slotKey) return memoL[slot];
      lab(r, g, b, tmp, 0);
      var bd = Infinity, bc = 0;
      for (var q = 0; q < colorCount; q++) {
        var d0 = tmp[0] - LR[q * 3], d1 = tmp[1] - LR[q * 3 + 1], d2 = tmp[2] - LR[q * 3 + 2], dd = d0 * d0 + d1 * d1 + d2 * d2;
        if (dd < bd) { bd = dd; bc = q; }
      }
      memo[slot] = slotKey; memoL[slot] = bc;
      return bc;
    }
    /* first the flat areas; they also say which exact colour each group really has (the commonest one, else the average) */
    var counts = [], sums = [], step = Math.max(1, Math.floor(n / 400000));
    for (c = 0; c < colorCount; c++) { counts.push(new Map()); sums.push([0, 0, 0, 0]); }
    for (i = 0; i < n; i++) {
      k = i * 4;
      if (px[k + 3] < 128) { lb[i] = NONE; continue; }
      if (!flat[i]) continue;
      c = lb[i] = nearest(px[k], px[k + 1], px[k + 2]);
      if (i % step === 0) {
        var slotKey = px[k] << 16 | px[k + 1] << 8 | px[k + 2], mp = counts[c];
        mp.set(slotKey, (mp.get(slotKey) || 0) + 1);
        sums[c][0]++; sums[c][1] += px[k]; sums[c][2] += px[k + 1]; sums[c][3] += px[k + 2];
      }
    }
    var rgb = C.map(function (col, q) {
      var s = sums[q], best = 0, bk = 0;
      if (!s[0]) return fromLab(col.m);
      counts[q].forEach(function (v, kk) { if (v > best) { best = v; bk = kk; } });
      var out = best > s[0] * 0.3 ? [bk >> 16, bk >> 8 & 255, bk & 255] : [Math.round(s[1] / s[0]), Math.round(s[2] / s[0]), Math.round(s[3] / s[0])];
      if (Math.min(out[0], out[1], out[2]) >= 251) out = [255, 255, 255];
      if (Math.max(out[0], out[1], out[2]) <= 4) out = [0, 0, 0];
      return out;
    });
    /* then the rest: walk across the edge both ways to the flat colours it lies between, and give the pixel to the nearer half */
    var STEPS = [[1, 0], [0, 1], [1, 1], [1, -1]], blurSum = 0, blurN = 0;
    var mate = new Uint8Array(n), share = new Float32Array(n), errT = 0, cost = 0;     // the colour on the other side of an edge, and this pixel's own part
    function gap(a, b) { return Math.hypot(px[a] - px[b], px[a + 1] - px[b + 1], px[a + 2] - px[b + 2]); }
    if (plain) {                                            // a narrow flat spot far from every colour of a plain picture is a blend too (a soft thin line)
      var solid = flat;
      flat = flat.slice();
      for (i = 0; i < n; i++) {
        if (!solid[i] || lb[i] === NONE) continue;
        k = i * 4; var z = rgb[lb[i]];
        if (Math.hypot(px[k] - z[0], px[k + 1] - z[1], px[k + 2] - z[2]) <= 40) continue;
        for (var dd = 0; dd < 4; dd++) {
          var sides = 0;
          for (var sg = -1; sg <= 1; sg += 2) for (var st = 1; st <= 3; st++) {
            var nx = i % w + sg * st * STEPS[dd][0], ny = ((i / w) | 0) + sg * st * STEPS[dd][1];
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) break;
            if (gap(k, (ny * w + nx) * 4) > 30) { sides++; break; }
          }
          if (sides === 2) { flat[i] = 0; break; }
        }
      }
    }
    function err(k4, A, B) {                                // distance of the pixel from the blend line A-B, and where on it (errT: 1 = all A)
      var u0 = A[0] - B[0], u1 = A[1] - B[1], u2 = A[2] - B[2], uu = u0 * u0 + u1 * u1 + u2 * u2;
      var v0 = px[k4] - B[0], v1 = px[k4 + 1] - B[1], v2 = px[k4 + 2] - B[2], t = uu ? (v0 * u0 + v1 * u1 + v2 * u2) / uu : 1;
      errT = t < 0 ? 0 : t > 1 ? 1 : t;
      var e0 = v0 - errT * u0, e1 = v1 - errT * u1, e2 = v2 - errT * u2;
      return Math.sqrt(e0 * e0 + e1 * e1 + e2 * e2);
    }
    function between(k4, la, lc, A, B) {                    // which colour lies on top here, given what is on both sides -> label; its cost in "cost"
      var bm = la; cost = Infinity;
      for (var q = 0; q < colorCount; q++) {
        if (q === la || q === lc) continue;
        for (var s2 = 0; s2 < (la === lc ? 1 : 2); s2++) {
          var e2 = err(k4, rgb[q], s2 ? B : A), c2 = e2 + 14 * (1 - errT);
          if (c2 < cost) { cost = c2; bm = errT >= 0.5 ? q : s2 ? lc : la; }
        }
      }
      return bm;
    }
    function walk(x, y, dx, dy) {                           // to the first flat pixel that way -> its index, or -1
      for (var s = 1; s <= 9; s++) {
        x += dx; y += dy;
        if (x < 0 || y < 0 || x >= w || y >= h) return -1;
        var j = y * w + x;
        if (lb[j] === NONE) return -1;
        if (flat[j]) { steps += s; return j; }
      }
      return -1;
    }
    var steps = 0;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        i = y * w + x;
        if (flat[i] || lb[i] === NONE) continue;
        k = i * 4;
        var own = nearest(px[k], px[k + 1], px[k + 2]), dir = -1;
        if (px[k + 3] < 250) {                              // a soft edge against see-through: the colour is that of the flat area beside it
          var found = -1;
          for (var r = 1; r <= 3 && found < 0; r++) for (var yy = -r; yy <= r && found < 0; yy++) for (var xx = -r; xx <= r; xx++) {
            var qx = x + xx, qy = y + yy;
            if (qx < 0 || qy < 0 || qx >= w || qy >= h) continue;
            if (flat[qy * w + qx]) { found = lb[qy * w + qx]; break; }
          }
          lb[i] = found >= 0 ? found : own;
          continue;
        }
        var rd = ridge(px, w, h, x, y);
        if (rd) dir = rd - 1;
        else {
          var bg = 0;
          for (var d = 0; d < 4; d++) {
            var ax = x - STEPS[d][0], ay = y - STEPS[d][1], cx = x + STEPS[d][0], cy = y + STEPS[d][1];
            if (ax < 0 || ay < 0 || cy < 0 || ax >= w || ay >= h || cx >= w || cy >= h) continue;
            var p = (ay * w + ax) * 4, q = (cy * w + cx) * 4;
            if (px[p + 3] < 128 || px[q + 3] < 128) continue;
            var g0 = px[p] - px[q], g1 = px[p + 1] - px[q + 1], g2 = px[p + 2] - px[q + 2], gg = (g0 * g0 + g1 * g1 + g2 * g2) / (d > 1 ? 2 : 1);
            if (gg > bg) { bg = gg; dir = d; }
          }
        }
        if (dir < 0) { lb[i] = own; continue; }
        steps = -1;
        var fw = walk(x, y, STEPS[dir][0], STEPS[dir][1]), bw = walk(x, y, -STEPS[dir][0], -STEPS[dir][1]);
        if (fw < 0 || bw < 0) { lb[i] = own; continue; }
        var la = lb[fw], lc = lb[bw], ca = fw * 4, cb = bw * 4, PA = [px[ca], px[ca + 1], px[ca + 2]], PB = [px[cb], px[cb + 1], px[cb + 2]];
        if (la !== lc) {
          var e = err(k, PA, PB), tt = errT, dOwn = Math.hypot(px[k] - rgb[own][0], px[k + 1] - rgb[own][1], px[k + 2] - rgb[own][2]);
          if (!rd) { blurSum += steps; blurN++; }
          lb[i] = tt >= 0.5 ? la : lc; mate[i] = tt >= 0.5 ? lc : la; share[i] = tt >= 0.5 ? tt : 1 - tt;
          if (e > 18) { var m1 = between(k, la, lc, PA, PB); if (cost + 6 < e) { lb[i] = m1; share[i] = 0; } }
          else if (rd && dOwn < 14 && e > 10 && own !== la && own !== lc) { lb[i] = own; share[i] = 0; }
        } else if (Math.min(gap(k, ca), gap(k, cb)) < 24 || own === la && !rd) lb[i] = la;
        else lb[i] = between(k, la, la, PA, PB);            // a thin line on one colour
      }
    }
    return { labels: lb, rgb: rgb, mate: mate, share: share, flat: plain ? flat : null, blur: blurN ? blurSum / blurN : 0 };
  }
  function fromLab(m) {
    var l = m[0] + 0.3963377774 * m[1] + 0.2158037573 * m[2], a = m[0] - 0.1055613458 * m[1] - 0.0638541728 * m[2], b = m[0] - 0.0894841775 * m[1] - 1.2914855480 * m[2];
    l = l * l * l; a = a * a * a; b = b * b * b;
    return [4.0767416621 * l - 3.3077115913 * a + 0.2309699292 * b, -1.2684380046 * l + 2.6097574011 * a - 0.3413193965 * b,
            -0.0041960863 * l - 0.7034186147 * a + 1.7076147010 * b].map(function (v) {
      v = v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(Math.max(0, v), 1 / 2.4) - 0.055;
      return Math.max(0, Math.min(255, Math.round(v * 255)));
    });
  }

  /* ---------------------------------------------------------------- connected areas, and specks merged into what surrounds them */
  function regions(lb, w, h) {                              // areas of one label (diagonal neighbours count, so thin slanted lines stay whole)
    var n = w * h, id = new Int32Array(n).fill(-1), stack = new Int32Array(n), order = new Int32Array(n), first = [], op = 0;
    for (var s = 0; s < n; s++) {
      if (id[s] >= 0) continue;
      var c = first.length, l = lb[s], sp = 0;
      first.push(op); id[s] = c; stack[sp++] = s;
      while (sp) {
        var i = stack[--sp], x = i % w;
        order[op++] = i;
        for (var yy = i >= w ? -w : 0; yy <= (i < n - w ? w : 0); yy += w) for (var xx = x > 0 ? -1 : 0; xx <= (x < w - 1 ? 1 : 0); xx++) {
          var j = i + yy + xx;
          if (id[j] < 0 && lb[j] === l) { id[j] = c; stack[sp++] = j; }
        }
      }
    }
    first.push(n);
    return { id: id, order: order, first: first, count: first.length - 1 };
  }
  function despeckle(lb, w, h, minArea, changed) {
    var n = w * h, removed = 0, R;
    for (var sweep = 0; sweep < 6; sweep++) {
      R = regions(lb, w, h);
      if (minArea <= 1) break;
      var small = [];
      for (var c = 0; c < R.count; c++) if (R.first[c + 1] - R.first[c] < minArea) small.push(c);
      if (!small.length || R.count === 1) break;
      small.sort(function (a, b) { return (R.first[a + 1] - R.first[a]) - (R.first[b + 1] - R.first[b]) || a - b; });
      var tally = new Int32Array(256), did = 0;
      small.forEach(function (s) {
        var a = R.first[s], b = R.first[s + 1], own = lb[R.order[a]], seen = [], best = -1, bl = own;
        for (var q = a; q < b; q++) {
          var i = R.order[q], x = i % w, nb = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i >= w ? i - w : -1, i < n - w ? i + w : -1];
          for (var k = 0; k < 4; k++) {
            if (nb[k] < 0 || R.id[nb[k]] === s) continue;
            var l = lb[nb[k]];
            if (l === own) continue;
            if (!tally[l]) seen.push(l);
            tally[l]++;
          }
        }
        seen.forEach(function (l) { if (tally[l] > best) { best = tally[l]; bl = l; } tally[l] = 0; });
        if (bl === own) return;
        for (var q2 = a; q2 < b; q2++) { lb[R.order[q2]] = bl; if (changed) changed[R.order[q2]] = 1; }
        did++; removed++;
      });
      if (!did) break;
      R = null;
    }
    return { regions: R || regions(lb, w, h), removed: removed };
  }

  /* ---------------------------------------------------------------- outlines at the half-coverage line (marching squares) */
  /* F is (w + 2) x (h + 2) with an outer ring that mirrors the picture edge, so a shape that touches the edge ends exactly on it */
  function ring(F, w, h) {
    var W = w + 2, H = h + 2, x, y;
    function opp(v) { return v >= 0.5 ? 1 - v - (v === 0.5 ? 1e-6 : 0) : 0; }
    for (x = 1; x <= w; x++) { F[x] = opp(F[W + x]); F[(H - 1) * W + x] = opp(F[(H - 2) * W + x]); }
    for (y = 1; y <= h; y++) { F[y * W] = opp(F[y * W + 1]); F[y * W + W - 1] = opp(F[y * W + W - 2]); }
    F[0] = F[W - 1] = F[(H - 1) * W] = F[H * W - 1] = 0;
  }
  function contours(F, W, H, x0, y0, x1, y1, visit) {       // every loop, the inside always on the same hand; visit(points, count)
    var seen = new Uint8Array(W * H), buf = new Float64Array(4096), T = 0.5;
    for (var y = y0; y < y1; y++) {
      for (var x = x0; x < x1; x++) {
        var s = y * W + x;
        if (!(F[s] >= T && F[s + 1] < T) || seen[s]) continue;
        var cx = x, cy = y, from = 0, m = 0;                // from: 0 top, 1 right, 2 bottom, 3 left edge of the cell
        for (;;) {
          var i = cy * W + cx, a = F[i], b = F[i + 1], d = F[i + W], c = F[i + W + 1];
          if (m + 2 > buf.length) { var nb = new Float64Array(buf.length * 2); nb.set(buf); buf = nb; }
          if (from === 0) { buf[m++] = cx + (a - T) / (a - b); buf[m++] = cy; if (a >= T && b < T) { if (seen[i]) { m -= 2; break; } seen[i] = 1; } }
          else if (from === 1) { buf[m++] = cx + 1; buf[m++] = cy + (b - T) / (b - c); }
          else if (from === 2) { buf[m++] = cx + (d - T) / (d - c); buf[m++] = cy + 1; }
          else { buf[m++] = cx; buf[m++] = cy + (a - T) / (a - d); }
          var ia = a >= T, ib = b >= T, ic = c >= T, id = d >= T, to;
          var eT = ia !== ib, eR = ib !== ic, eB = id !== ic, eL = ia !== id;
          if (eT && eR && eB && eL) {
            var mid = (a + b + c + d) / 4 >= T;             // two strands in one cell: the middle decides which corners belong together
            if (mid === ia) to = from === 0 ? 1 : from === 1 ? 0 : from === 2 ? 3 : 2;
            else to = from === 0 ? 3 : from === 3 ? 0 : from === 1 ? 2 : 1;
          } else to = eT && from !== 0 ? 0 : eR && from !== 1 ? 1 : eB && from !== 2 ? 2 : 3;
          if (to === 0) { cy--; from = 2; } else if (to === 1) { cx++; from = 3; } else if (to === 2) { cy++; from = 0; } else { cx--; from = 1; }
        }
        if (m >= 6) visit(buf, m >> 1);
      }
    }
  }

  /* ---------------------------------------------------------------- from an outline to straight lines and cubic curves */
  function solve(M, v, n) {                                 // small linear system, Gaussian elimination with pivoting
    for (var c = 0; c < n; c++) {
      var p = c;
      for (var r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      if (Math.abs(M[p][c]) < 1e-12) return false;
      var t = M[c]; M[c] = M[p]; M[p] = t; var tv = v[c]; v[c] = v[p]; v[p] = tv;
      for (var r2 = c + 1; r2 < n; r2++) {
        var f = M[r2][c] / M[c][c];
        if (!f) continue;
        for (var k = c; k < n; k++) M[r2][k] -= f * M[c][k];
        v[r2] -= f * v[c];
      }
    }
    for (var c2 = n - 1; c2 >= 0; c2--) {
      for (var k2 = c2 + 1; k2 < n; k2++) v[c2] -= M[c2][k2] * v[k2];
      v[c2] /= M[c2][c2];
    }
    return true;
  }
  /* one cubic through points i0..i1 of X, Y; T0 / T1 are unit directions leaving the ends into the curve, or null when the end is a corner
     (then the handle is free). Least squares for the handles, Newton steps for the parameters. -> {x1,y1,x2,y2,err} */
  function fitCubic(X, Y, i0, i1, T0, T1, tol) {
    var n = i1 - i0 + 1, x0 = X[i0], y0 = Y[i0], x3 = X[i1], y3 = Y[i1], i, k;
    var m = Math.min(n, 64), px = new Float64Array(m), py = new Float64Array(m), u = new Float64Array(m), len = 0;
    for (i = 0; i < m; i++) {
      k = i0 + Math.round(i * (n - 1) / (m - 1)); px[i] = X[k]; py[i] = Y[k];
      if (i) len += Math.hypot(px[i] - px[i - 1], py[i] - py[i - 1]);
      u[i] = len;
    }
    var chord = Math.hypot(x3 - x0, y3 - y0);
    if (!(len > 0)) return { x1: x0, y1: y0, x2: x3, y2: y3, err: 0 };
    for (i = 0; i < m; i++) u[i] /= len;
    var best = null;
    function plain() {                                      // handles of a third of the way: the fallback when the system is not usable
      var d = len / 3, a = T0 || [(x3 - x0) / (chord || 1), (y3 - y0) / (chord || 1)], b = T1 || [(x0 - x3) / (chord || 1), (y0 - y3) / (chord || 1)];
      return [x0 + a[0] * d, y0 + a[1] * d, x3 + b[0] * d, y3 + b[1] * d];
    }
    for (var round = 0; round < 5; round++) {
      var P = null;
      if (m > 3) {
        var s11 = 0, s12 = 0, s22 = 0, rx1 = 0, ry1 = 0, rx2 = 0, ry2 = 0;
        for (i = 0; i < m; i++) {
          var t = u[i], q = 1 - t, b0 = q * q * q, b1 = 3 * t * q * q, b2 = 3 * t * t * q, b3 = t * t * t;
          var ex = px[i] - x0 * (b0 + b1) - x3 * (b2 + b3), ey = py[i] - y0 * (b0 + b1) - y3 * (b2 + b3);
          s11 += b1 * b1; s12 += b1 * b2; s22 += b2 * b2;
          rx1 += b1 * ex; ry1 += b1 * ey; rx2 += b2 * ex; ry2 += b2 * ey;
        }
        var M, v;                                           // unknowns: how far each handle reaches from its end
        if (T0 && T1) {
          M = [[s11, s12 * (T0[0] * T1[0] + T0[1] * T1[1])], [s12 * (T0[0] * T1[0] + T0[1] * T1[1]), s22]]; v = [rx1 * T0[0] + ry1 * T0[1], rx2 * T1[0] + ry2 * T1[1]];
          if (solve(M, v, 2) && v[0] > len * 0.02 && v[1] > len * 0.02 && v[0] < len * 1.5 && v[1] < len * 1.5) P = [x0 + T0[0] * v[0], y0 + T0[1] * v[0], x3 + T1[0] * v[1], y3 + T1[1] * v[1]];
        } else if (T0) {
          M = [[s11, s12 * T0[0], s12 * T0[1]], [s12 * T0[0], s22, 0], [s12 * T0[1], 0, s22]]; v = [rx1 * T0[0] + ry1 * T0[1], rx2, ry2];
          if (solve(M, v, 3) && v[0] > len * 0.02 && v[0] < len * 1.5 && Math.hypot(v[1], v[2]) < len * 1.5) P = [x0 + T0[0] * v[0], y0 + T0[1] * v[0], x3 + v[1], y3 + v[2]];
        } else if (T1) {
          M = [[s22, s12 * T1[0], s12 * T1[1]], [s12 * T1[0], s11, 0], [s12 * T1[1], 0, s11]]; v = [rx2 * T1[0] + ry2 * T1[1], rx1, ry1];
          if (solve(M, v, 3) && v[0] > len * 0.02 && v[0] < len * 1.5 && Math.hypot(v[1], v[2]) < len * 1.5) P = [x0 + v[1], y0 + v[2], x3 + T1[0] * v[0], y3 + T1[1] * v[0]];
        } else {
          var det = s11 * s22 - s12 * s12;
          if (det > 1e-12) {
            var hx1 = (rx1 * s22 - rx2 * s12) / det, hy1 = (ry1 * s22 - ry2 * s12) / det, hx2 = (rx2 * s11 - rx1 * s12) / det, hy2 = (ry2 * s11 - ry1 * s12) / det;
            if (Math.hypot(hx1, hy1) < len * 1.5 && Math.hypot(hx2, hy2) < len * 1.5) P = [x0 + hx1, y0 + hy1, x3 + hx2, y3 + hy2];
          }
        }
      }
      if (!P) P = plain();
      var worst = 0;
      for (i = 1; i < m - 1; i++) {                         // the distance at each parameter, then a Newton step towards the true nearest point
        var t1 = u[i], q1 = 1 - t1;
        var bx = q1 * q1 * q1 * x0 + 3 * t1 * q1 * q1 * P[0] + 3 * t1 * t1 * q1 * P[2] + t1 * t1 * t1 * x3 - px[i];
        var by = q1 * q1 * q1 * y0 + 3 * t1 * q1 * q1 * P[1] + 3 * t1 * t1 * q1 * P[3] + t1 * t1 * t1 * y3 - py[i];
        var dx = 3 * (q1 * q1 * (P[0] - x0) + 2 * t1 * q1 * (P[2] - P[0]) + t1 * t1 * (x3 - P[2]));
        var dy = 3 * (q1 * q1 * (P[1] - y0) + 2 * t1 * q1 * (P[3] - P[1]) + t1 * t1 * (y3 - P[3]));
        var ddx = 6 * (q1 * (P[2] - 2 * P[0] + x0) + t1 * (x3 - 2 * P[2] + P[0])), ddy = 6 * (q1 * (P[3] - 2 * P[1] + y0) + t1 * (y3 - 2 * P[3] + P[1]));
        var dist = bx * bx + by * by, den = dx * dx + dy * dy + bx * ddx + by * ddy;
        if (dist > worst) worst = dist;
        if (den > 1e-9) { var nt = t1 - (bx * dx + by * dy) / den; u[i] = nt < 0 ? 0 : nt > 1 ? 1 : nt; }
      }
      worst = Math.sqrt(worst);
      if (!best || worst < best.err) best = { x1: P[0], y1: P[1], x2: P[2], y2: P[3], err: worst };
      if (worst < tol * 0.6 || worst > tol * 6) break;
    }
    return best;
  }

  function lineFit(X, Y, a, b) {                            // least-squares straight line through points a..b: a point on it and its direction
    var n = b - a + 1, mx = 0, my = 0, i;
    for (i = a; i <= b; i++) { mx += X[i]; my += Y[i]; }
    mx /= n; my /= n;
    var sxx = 0, sxy = 0, syy = 0;
    for (i = a; i <= b; i++) { var dx = X[i] - mx, dy = Y[i] - my; sxx += dx * dx; sxy += dx * dy; syy += dy * dy; }
    var th = 0.5 * Math.atan2(2 * sxy, sxx - syy), ux = Math.cos(th), uy = Math.sin(th);
    if (ux * (X[b] - X[a]) + uy * (Y[b] - Y[a]) < 0) { ux = -ux; uy = -uy; }
    return { x: mx, y: my, ux: ux, uy: uy };
  }
  function cross(A, B) {                                    // where two lines meet, or null when nearly parallel
    var d = A.ux * B.uy - A.uy * B.ux;
    if (Math.abs(d) < 0.12) return null;
    var t = ((B.x - A.x) * B.uy - (B.y - A.y) * B.ux) / d;
    return [A.x + A.ux * t, A.y + A.uy * t];
  }
  function turn(ax, ay, bx, by) { return Math.atan2(ax * by - ay * bx, ax * bx + ay * by); }

  /* one closed outline (P: x, y pairs) -> {x, y, segs: [[x, y] | [x1, y1, x2, y2, x, y]]} */
  function shapeOf(P, n, o) {
    var i, k, per = 0, area = 0;
    for (i = 0; i < n; i++) {
      k = (i + 1) % n;
      per += Math.hypot(P[2 * k] - P[2 * i], P[2 * k + 1] - P[2 * i + 1]);
      area += P[2 * i] * P[2 * k + 1] - P[2 * k] * P[2 * i + 1];
    }
    area /= 2;
    if (per < 2 || Math.abs(area) < 0.3) return null;
    /* the same outline at even steps */
    var step = Math.min(0.75, per / 16), N = Math.max(16, Math.round(per / step)), X = new Float64Array(N), Y = new Float64Array(N);
    step = per / N;
    var seg = 0, left = 0, sx = P[0], sy = P[1], ex = P[2 % (2 * n)], ey = P[3 % (2 * n)], sl = Math.hypot(ex - sx, ey - sy);
    for (i = 0; i < N; i++) {
      var want = i * step;
      while (left + sl < want && seg < n - 1) {
        left += sl; seg++; sx = P[2 * seg]; sy = P[2 * seg + 1]; k = (seg + 1) % n; ex = P[2 * k]; ey = P[2 * k + 1]; sl = Math.hypot(ex - sx, ey - sy);
      }
      var f = sl > 0 ? Math.min(1, (want - left) / sl) : 0;
      X[i] = sx + (ex - sx) * f; Y[i] = sy + (ey - sy) * f;
    }
    function smooth(sigma) {                                // a light Gaussian along the outline (closed)
      var r = Math.min(Math.floor(N / 6), Math.ceil(2.5 * sigma / step)), g = [1], s = 1, U = new Float64Array(N), V = new Float64Array(N), j;
      if (r < 1) return [X, Y];
      for (j = 1; j <= r; j++) { g[j] = Math.exp(-0.5 * Math.pow(j * step / sigma, 2)); s += 2 * g[j]; }
      for (i = 0; i < N; i++) {
        var ax = X[i], ay = Y[i];
        for (j = 1; j <= r; j++) { var p = i - j < 0 ? i - j + N : i - j, q = i + j >= N ? i + j - N : i + j; ax += g[j] * (X[p] + X[q]); ay += g[j] * (Y[p] + Y[q]); }
        U[i] = ax / s; V[i] = ay / s;
      }
      return [U, V];
    }
    /* corners: the direction before and after a point, taken a little away from it, less the bend the outline has anyway */
    var S = smooth(o.look), SX = S[0], SY = S[1], strength = new Float64Array(N);
    function dir(a, m) {                                    // least-squares direction of m + 1 points from index a
      var c = m / 2, vx = 0, vy = 0;
      for (var j = 0; j <= m; j++) { var q = ((a + j) % N + N) % N; vx += (j - c) * SX[q]; vy += (j - c) * SY[q]; }
      return [vx, vy];
    }
    function probe(Lpx, gap, need) {
      var m = Math.max(3, Math.round(Lpx / step)), g = Math.max(1, Math.round(gap / step)), hm = Math.max(2, m >> 1);
      if (2 * (m + g) > N * 0.8) return;
      for (var c = 0; c < N; c++) {
        var a = dir(c - g - m, m), b = dir(c + g, m), th = turn(a[0], a[1], b[0], b[1]);
        if (Math.abs(th) < need) continue;
        var a1 = dir(c - g - m, hm), a2 = dir(c - g - hm, hm), b1 = dir(c + g, hm), b2 = dir(c + g + m - hm, hm);
        var bend = (turn(a1[0], a1[1], a2[0], a2[1]) + turn(b1[0], b1[1], b2[0], b2[1])) / 2, span = (m + 2 * g) / Math.max(1, m - hm);
        var extra = bend * span, st = th > 0 ? th - Math.max(0, extra) : -th - Math.max(0, -extra);
        st = Math.min(st, Math.abs(th));
        if (st >= need && st > strength[c]) strength[c] = st;
      }
    }
    var unit = Math.min(5, per / 11);
    probe(unit, Math.min(1.1, per / 40), o.corner);
    if (per > 18) probe(2.4, 0.8, Math.max(o.corner * 1.5, 1.0));
    if (per > 60) probe(8, 1.3, Math.max(0.35, o.corner * 0.8));
    var cand = [], corners = [], apart = Math.max(2, Math.round(Math.min(2.6, per / 9) / step));
    for (i = 0; i < N; i++) {                               // only real peaks: the slopes of a corner's own peak do not count
      if (!strength[i]) continue;
      for (k = 1; k <= apart; k++) if (strength[(i + k) % N] > strength[i] + 1e-9 || strength[(i - k + N) % N] > strength[i] + 1e-9) break;
      if (k <= apart) continue;
      var l1 = 0, r1 = 0;                                   // the middle of a flat top
      while (l1 < apart && strength[(i - l1 - 1 + N) % N] > strength[i] * 0.97) l1++;
      while (r1 < apart && strength[(i + r1 + 1) % N] > strength[i] * 0.97) r1++;
      cand.push([(i + Math.round((r1 - l1) / 2) + N) % N, strength[i]]);
    }
    cand.sort(function (a, b) { return b[1] - a[1] || a[0] - b[0]; });
    cand.forEach(function (c) {
      for (var q = 0; q < corners.length; q++) { var d = Math.abs(corners[q] - c[0]); if (Math.min(d, N - d) < apart) return; }
      corners.push(c[0]);
    });
    corners.sort(function (a, b) { return a - b; });

    if (!corners.length) {
      var round = roundShape(X, Y, N, per, area, o);
      if (round) return round;
    }
    /* sections between corners; a loop without corners is one section that starts at its top */
    var secs = [], start;
    if (!corners.length) {
      start = 0;
      for (i = 1; i < N; i++) if (SY[i] < SY[start]) start = i;
      secs.push(section(start, N, false));
    } else {
      for (i = 0; i < corners.length; i++) {
        var a0 = corners[i], b0 = corners[(i + 1) % corners.length], len = (b0 - a0 + N) % N || N;
        secs.push(section(a0, len, true));
      }
    }
    function section(a, len, open) {                        // points a .. a + len; near a corner the soft tip is left out
      var skip = open ? Math.min(Math.round(1.5 / step), Math.floor(len / 4)) : 0, x = [], y = [];
      for (var j = 0; j <= len; j++) if (j === 0 || j === len || j >= skip && j <= len - skip) { var q = (a + j) % N; x.push(X[q]); y.push(Y[q]); }
      return { x: x, y: y, open: open, lines: [] };
    }
    /* smooth each section by itself, so corners are never rounded by it */
    secs.forEach(function (s) {
      var m = s.x.length, sg = Math.min(o.sigma, per / 25), r = Math.min(Math.ceil(2.5 * sg / step), s.open ? m : Math.floor((m - 1) / 3)), nx = s.x.slice(), ny = s.y.slice(), lo = s.open ? 1 : 0, hi = s.open ? m - 2 : m - 1;
      for (var j = lo; j <= hi; j++) {
        var rr = s.open ? Math.min(r, j - lo, hi - j) : r, ax = s.x[j], ay = s.y[j], ws = 1;
        for (var q = 1; q <= rr; q++) {
          var g = Math.exp(-0.5 * Math.pow(q * step / sg, 2)), p1 = j - q, p2 = j + q;
          if (!s.open) { p1 = (p1 + m - 1) % (m - 1); p2 = p2 % (m - 1); }
          ax += g * (s.x[p1] + s.x[p2]); ay += g * (s.y[p1] + s.y[p2]); ws += 2 * g;
        }
        nx[j] = ax / ws; ny[j] = ay / ws;
      }
      s.x = nx; s.y = ny;
      findLines(s, step, o);
    });
    /* a corner sits where its two sides meet, not on the soft tip the pixels show */
    if (corners.length) {
      var ns = secs.length;
      secs.forEach(function (s, q) {
        var before = secs[(q + ns - 1) % ns], A = side(before, true, step), B = side(s, false, step), px = s.x[0], py = s.y[0], hit = A && B && cross(A, B);
        s.from = null;
        /* the sharper the corner, the further its true tip lies beyond the soft one */
        var bendAt = A && B ? Math.abs(turn(A.ux, A.uy, B.ux, B.uy)) : 0, reach = Math.min(o.reach, 0.6 + 0.85 / Math.max(0.1, Math.cos(bendAt / 2)));
        var fits = hit && Math.hypot(hit[0] - px, hit[1] - py) <= reach;
        if (bendAt > 2.1 && !fits) {
          /* the end of a thin line: the two sides run almost parallel, so the end is flat and has two corners */
          var ta0 = (px - A.x) * A.ux + (py - A.y) * A.uy, tb0 = (px - B.x) * B.ux + (py - B.y) * B.uy;
          s.from = [B.x + B.ux * tb0, B.y + B.uy * tb0]; px = A.x + A.ux * ta0; py = A.y + A.uy * ta0;
        } else if (fits) { px = hit[0]; py = hit[1]; }
        else if (A && A.whole) { var ta = (px - A.x) * A.ux + (py - A.y) * A.uy; px = A.x + A.ux * ta; py = A.y + A.uy * ta; }
        else if (B && B.whole) { var tb = (px - B.x) * B.ux + (py - B.y) * B.uy; px = B.x + B.ux * tb; py = B.y + B.uy * tb; }
        s.cx = px; s.cy = py;
      });
      secs.forEach(function (s, q) {
        var nx = secs[(q + 1) % ns];
        s.x[0] = s.from ? s.from[0] : s.cx; s.y[0] = s.from ? s.from[1] : s.cy; s.x[s.x.length - 1] = nx.cx; s.y[s.y.length - 1] = nx.cy;
      });
    }
    var out = { x: secs[0].cx === undefined ? secs[0].x[0] : secs[0].cx, y: secs[0].cy === undefined ? secs[0].y[0] : secs[0].cy, segs: [] };
    secs.forEach(function (s) { if (s.from) out.segs.push([s.from[0], s.from[1]]); draw(s, step, o, out.segs); });
    return out;
  }

  /* the straight side of a section at one of its ends: its long line when it has one there, else a line through the first few pixels */
  function side(s, atEnd, step) {
    var m = s.x.length, L = s.lines;
    if (L.length) { var l = atEnd ? L[L.length - 1] : L[0]; if (atEnd ? l.b >= m - 2 : l.a <= 1) return l.fit; }
    var c = Math.min(m - 2, Math.max(2, Math.round(3.6 / step)));
    if (m < 5) return null;
    return atEnd ? lineFit(s.x, s.y, Math.max(1, m - 1 - c), m - 2) : lineFit(s.x, s.y, 1, Math.min(m - 2, c));
  }

  /* straight runs: as long as possible within the tolerance, and really straight (a shallow arc is not) */
  function findLines(s, step, o) {
    var X = s.x, Y = s.y, m = X.length, lo = s.open ? 1 : 0, hi = s.open ? m - 2 : m - 1, eps = o.line, found = [];
    if (hi - lo < 2) { if (s.open) { s.lines = [{ a: 0, b: m - 1, fit: chordLine(X, Y, 0, m - 1), whole: true }]; } return; }
    function dev(f, a, b) { var w = 0; for (var i = a; i <= b; i++) { var d = Math.abs((X[i] - f.x) * f.uy - (Y[i] - f.y) * f.ux); if (d > w) w = d; } return w; }
    function heading(a, b) {                                // how much the direction changes along the run
      var t = Math.max(2, Math.floor((b - a) / 3)), p = lineFit(X, Y, a, a + t), q = lineFit(X, Y, b - t, b);
      return Math.abs(turn(p.ux, p.uy, q.ux, q.uy));
    }
    function bow(f, a, b) {                                 // mean offset of the middle third against the outer thirds
      var t = Math.floor((b - a) / 3), s1 = 0, s2 = 0, n1 = 0, n2 = 0;
      for (var i = a; i <= b; i++) { var d = (X[i] - f.x) * f.uy - (Y[i] - f.y) * f.ux; if (i > a + t && i < b - t) { s1 += d; n1++; } else { s2 += d; n2++; } }
      return n1 && n2 ? Math.abs(s1 / n1 - s2 / n2) : 0;
    }
    function good(a, b) { return dev(lineFit(X, Y, a, b), a, b) <= eps; }
    function bends(a, b, inside) {                          // where a straight run ends in a curve, the curve must bend clearly more than the run does
      var len = Math.max(Math.round(4.5 / step), Math.floor((b - a) / 3)), t = Math.max(2, Math.floor((b - a) / 3)), sides = [[b, 1], [a, -1]];
      for (var q = 0; q < 2; q++) {
        var at = sides[q][0], d = sides[q][1], far = at + d * len;
        if (far < lo || far > hi) continue;                  // a corner follows: nothing to compare with
        var p = d > 0 ? lineFit(X, Y, b - t, b) : lineFit(X, Y, a, a + t), z = d > 0 ? lineFit(X, Y, b, far) : lineFit(X, Y, far, a);
        if (Math.abs(turn(p.ux, p.uy, z.ux, z.uy)) < 2.2 * inside + 0.03) return false;
      }
      return true;
    }
    var span = (hi - lo) * step;
    if (s.open) {                                           // the whole side from corner to corner
      var in1 = Math.round(span > 8 ? Math.min(span * 0.15, 4) / step : (hi - lo) * 0.22), fw = lineFit(X, Y, lo + in1, hi - in1), free = Math.min(in1, Math.round(2 / step));
      if (dev(fw, lo + free, hi - free) <= eps && dev(fw, lo, hi) <= eps * 2.5 && (span < 7 || bow(fw, lo + free, hi - free) <= Math.max(0.1, eps * 0.35))) {
        fw.whole = true; s.lines = [{ a: 0, b: m - 1, fit: snap(fw, span), whole: true }]; return;
      }
    }
    var minLen = Math.max(o.minLine, span * 0.04), a = lo, hop = Math.max(1, Math.round(1.5 / step));
    while (a + 6 < hi) {
      var need = Math.round(minLen / step);
      if (a + need > hi) break;
      if (!good(a, a + need)) { a += hop; continue; }
      var good1 = a + need, bad = -1, jump = need;
      while (bad < 0 && good1 < hi) { var t = Math.min(hi, good1 + jump); if (good(a, t)) { good1 = t; jump *= 2; } else bad = t; }
      while (bad > 0 && bad - good1 > 1) { var md = (good1 + bad) >> 1; if (good(a, md)) good1 = md; else bad = md; }
      /* cut back the ends that already belong to a curve */
      var b = good1, a2 = a, cut = Math.floor((b - a) * 0.18), f = lineFit(X, Y, a + cut, b - cut), tight = Math.max(0.1, eps * 0.4);
      while (b - a2 > 4 && b < hi && Math.abs((X[b] - f.x) * f.uy - (Y[b] - f.y) * f.ux) > tight) b--;
      while (b - a2 > 4 && a2 > lo && Math.abs((X[a2] - f.x) * f.uy - (Y[a2] - f.y) * f.ux) > tight) a2++;
      var L = (b - a2) * step;
      if (L >= minLen && heading(a2, b) < Math.max(0.03, 0.55 / L) && bow(f, a2, b) < tight && bends(a2, b, heading(a2, b))) {
        f = lineFit(X, Y, a2, b);
        found.push({ a: a2, b: b, fit: snap(f, L) }); a = b + 1;
      } else a += Math.max(hop, Math.round((b - a) / 4));
    }
    /* neighbours that meet at a very small angle are one gentle arc, not two lines */
    for (var q = 1; q < found.length; q++) {
      var p1 = found[q - 1], p2 = found[q], ang = Math.abs(turn(p1.fit.ux, p1.fit.uy, p2.fit.ux, p2.fit.uy));
      if ((p2.a - p1.b) * step < 5 && ang < 0.16) p1.drop = p2.drop = true;
    }
    found = found.filter(function (l) { return !l.drop; });
    found.forEach(function (l) { if (s.open && l.a <= 2) l.a = 0; if (s.open && l.b >= m - 3) l.b = m - 1; });
    s.lines = found;
  }
  function chordLine(X, Y, a, b) {
    var dx = X[b] - X[a], dy = Y[b] - Y[a], l = Math.hypot(dx, dy) || 1;
    return { x: X[a], y: Y[a], ux: dx / l, uy: dy / l };
  }
  function snap(f, len) {                                   // a line within a hair of level or upright becomes exactly that
    if (Math.abs(f.uy) * len < 0.42) { f.uy = 0; f.ux = f.ux < 0 ? -1 : 1; } else if (Math.abs(f.ux) * len < 0.42) { f.ux = 0; f.uy = f.uy < 0 ? -1 : 1; }
    return f;
  }

  /* a loop without corners that is a circle or an ellipse becomes exactly that: four curves, four points */
  function roundShape(X, Y, N, per, area, o) {
    var cx = 0, cy = 0, sxx = 0, sxy = 0, syy = 0, A = 0, i, k;
    for (i = 0; i < N; i++) {
      k = (i + 1) % N; var c = X[i] * Y[k] - X[k] * Y[i];
      A += c; cx += (X[i] + X[k]) * c; cy += (Y[i] + Y[k]) * c;
    }
    A /= 2; cx /= 6 * A; cy /= 6 * A;
    for (i = 0; i < N; i++) {
      k = (i + 1) % N;
      var x0 = X[i] - cx, y0 = Y[i] - cy, x1 = X[k] - cx, y1 = Y[k] - cy, c2 = x0 * y1 - x1 * y0;
      sxx += (x0 * x0 + x0 * x1 + x1 * x1) * c2; syy += (y0 * y0 + y0 * y1 + y1 * y1) * c2; sxy += (x0 * y1 + 2 * x0 * y0 + 2 * x1 * y1 + x1 * y0) * c2;
    }
    sxx /= 12 * A; syy /= 12 * A; sxy /= 24 * A;
    var tr = (sxx + syy) / 2, dt = Math.sqrt(Math.max(0, (sxx - syy) * (sxx - syy) / 4 + sxy * sxy)), a = 2 * Math.sqrt(tr + dt), b = 2 * Math.sqrt(Math.max(0, tr - dt));
    if (!(b > 0.4)) return null;
    var th = dt < 1e-9 ? 0 : 0.5 * Math.atan2(2 * sxy, sxx - syy);
    if (a - b < Math.max(0.12, 0.012 * a)) { a = b = Math.sqrt(a * b); th = 0; }
    else if (Math.abs(Math.sin(2 * th)) * (a - b) < 0.3) { if (Math.abs(Math.sin(th)) > 0.7) { var sw = a; a = b; b = sw; } th = 0; }
    var ct = Math.cos(th), st = Math.sin(th), lim = o.round;
    for (i = 0; i < N; i++) {                               // every point must lie on it (distance estimated along the gradient)
      var u = ((X[i] - cx) * ct + (Y[i] - cy) * st) / a, v = (-(X[i] - cx) * st + (Y[i] - cy) * ct) / b, q = Math.hypot(u, v);
      var g = Math.hypot(u / a, v / b) || 1e-9;
      if (Math.abs(q - 1) * q / g > lim) return null;
    }
    var K = 0.5522847498, dirn = area > 0 ? 1 : -1, segs = [];
    function pt(u1, v1) { return [cx + u1 * a * ct - v1 * b * st, cy + u1 * a * st + v1 * b * ct]; }
    var Q = [[1, 0], [0, dirn], [-1, 0], [0, -dirn]], p0 = pt(1, 0);
    for (i = 0; i < 4; i++) {
      var s = Q[i], e = Q[(i + 1) % 4], h1 = pt(s[0] + K * e[0], s[1] + K * e[1]), h2 = pt(e[0] + K * s[0], e[1] + K * s[1]), en = pt(e[0], e[1]);
      segs.push([h1[0], h1[1], h2[0], h2[1], en[0], en[1]]);
    }
    return { x: p0[0], y: p0[1], segs: segs, round: true };
  }

  /* write one section: its straight runs as lines, the rest as as few cubics as keep the tolerance */
  function draw(s, step, o, out) {
    var X = s.x, Y = s.y, m = X.length, w = Math.max(2, Math.round(o.tangent / step)), closed = !s.open;
    function heading(i) {                                   // direction of the outline at point i, from both sides
      var a = i - w, b = i + w;
      if (closed) { var vx = 0, vy = 0; for (var j = -w; j <= w; j++) { var q = ((i + j) % (m - 1) + (m - 1)) % (m - 1); vx += j * X[q]; vy += j * Y[q]; } var l = Math.hypot(vx, vy) || 1; return [vx / l, vy / l]; }
      a = Math.max(1, a); b = Math.min(m - 2, b); var r = Math.min(i - a, b - i); if (r < 1) { a = Math.max(0, i - 1); b = Math.min(m - 1, i + 1); r = 0; } else { a = i - r; b = i + r; }
      var sx = 0, sy = 0; for (var j2 = a; j2 <= b; j2++) { sx += (j2 - i) * X[j2]; sy += (j2 - i) * Y[j2]; }
      if (!r) { sx = X[b] - X[a]; sy = Y[b] - Y[a]; }
      var l2 = Math.hypot(sx, sy) || 1; return [sx / l2, sy / l2];
    }
    var cur = 0, T = closed ? [1, 0] : null;
    if (closed) { var h0 = heading(0); T = Math.abs(h0[1]) < 0.35 ? [h0[0] < 0 ? -1 : 1, 0] : h0; }
    var T0 = T;
    s.lines.forEach(function (l) {
      if (l.a > cur) {                                      // the curve before this line ends in the line's own direction, unless they meet at an angle
        project(l, l.a);
        var hd = heading(Math.max(cur, l.a - 1)), soft = Math.abs(turn(hd[0], hd[1], l.fit.ux, l.fit.uy)) < 0.5;
        curves(cur, l.a, T, soft ? [-l.fit.ux, -l.fit.uy] : null);
      }
      if (l.b < m - 1) project(l, l.b);
      out.push([X[l.b], Y[l.b]]);
      cur = l.b; T = l.b < m - 1 ? [l.fit.ux, l.fit.uy] : null;
      if (T) { var ha = heading(Math.min(m - 1, l.b + 1)); if (Math.abs(turn(ha[0], ha[1], T[0], T[1])) >= 0.5) T = null; }
    });
    if (cur < m - 1) curves(cur, m - 1, T, closed ? [-T0[0], -T0[1]] : null);
    function project(l, i) { var t = (X[i] - l.fit.x) * l.fit.ux + (Y[i] - l.fit.y) * l.fit.uy; X[i] = l.fit.x + l.fit.ux * t; Y[i] = l.fit.y + l.fit.uy * t; }
    function curves(a, b, Ta, Tb) {
      var guard = 0;
      while (a < b && guard++ < 5000) {
        var n = b - a, r = null, e = b, Te = Tb;
        if (n <= 2) { out.push([X[b], Y[b]]); return; }
        r = fitCubic(X, Y, a, b, Ta, Tb, o.tol);
        if (r.err > o.tol) {
          var ok = a + Math.min(3, n - 1), bad = b, hop = 6, okFit = null;
          while (ok < bad) {                                // the longest stretch one curve can carry
            var t = Math.min(bad, ok + hop);
            if (t >= bad) break;
            var ht = heading(t), f = fitCubic(X, Y, a, t, Ta, [-ht[0], -ht[1]], o.tol);
            if (f.err <= o.tol) { ok = t; okFit = f; hop *= 2; } else { bad = t; break; }
          }
          while (bad - ok > 2) {
            var md = (ok + bad) >> 1, hm = heading(md), fm = fitCubic(X, Y, a, md, Ta, [-hm[0], -hm[1]], o.tol);
            if (fm.err <= o.tol) { ok = md; okFit = fm; } else bad = md;
          }
          e = ok;
          /* prefer to end where the outline is level or upright, as a designer would place the point; and leave no tiny rest */
          var snapAt = -1, dirn = null, from = a + Math.max(3, Math.round((e - a) * 0.45));
          var prev = heading(e);
          for (var q = e - 1; q >= from; q--) {
            var hq = heading(q);
            if (hq[0] * prev[0] <= 0 && Math.abs(hq[1]) > 0.9) { snapAt = q; dirn = [0, hq[1] < 0 ? -1 : 1]; break; }
            if (hq[1] * prev[1] <= 0 && Math.abs(hq[0]) > 0.9) { snapAt = q; dirn = [hq[0] < 0 ? -1 : 1, 0]; break; }
            prev = hq;
          }
          if (snapAt < 0 && b - e < (e - a) * 0.35 && b - a > 8) { snapAt = (a + b) >> 1; dirn = heading(snapAt); }
          if (snapAt > 0) {
            var fs = fitCubic(X, Y, a, snapAt, Ta, [-dirn[0], -dirn[1]], o.tol);
            if (fs.err <= o.tol * 1.15) { e = snapAt; okFit = fs; Te = [-dirn[0], -dirn[1]]; } else snapAt = -1;
          }
          if (snapAt < 0) { var he = heading(e); Te = [-he[0], -he[1]]; }
          r = okFit && snapAt >= 0 ? okFit : fitCubic(X, Y, a, e, Ta, Te, o.tol);
        }
        put(a, e, r);
        a = e; Ta = Te ? [-Te[0], -Te[1]] : null;
      }
    }
    function put(a, e, r) {                                 // a curve that is as good as straight is written as a line
      var dx = X[e] - X[a], dy = Y[e] - Y[a], l = Math.hypot(dx, dy) || 1, limit = Math.min(0.08, o.line * 0.25);
      var h1 = Math.abs((r.x1 - X[a]) * dy - (r.y1 - Y[a]) * dx) / l, h2 = Math.abs((r.x2 - X[a]) * dy - (r.y2 - Y[a]) * dx) / l;
      if (h1 < limit && h2 < limit) out.push([X[e], Y[e]]); else out.push([r.x1, r.y1, r.x2, r.y2, X[e], Y[e]]);
    }
  }

  /* ---------------------------------------------------------------- numbers for the visitor's three sliders */
  function knobs(opt, hard, rough) {                        // hard: stair-step edges; rough: JPG noise
    var s = clamp(opt.smooth, 0, 100, 40) / 100, d = clamp(opt.detail, 0, 100, 60) / 100;
    var tol = 0.18 + 0.95 * (1 - d) * (1 - d);              // how far a curve may leave the outline, in pixels: 1.13 (low detail) to 0.18 (high)
    var o = { tol: tol + (hard ? 0.15 : 0), line: 0.24 + 0.3 * (1 - d) + (hard ? 0.22 : 0), sigma: 0.35 + 2.4 * s * s + (hard ? 0.75 : 0),
              corner: (24 + 62 * s * s + (hard ? 12 : 0)) * Math.PI / 180, look: 0.7 + 0.8 * s * s + (hard ? 0.7 : 0),
              reach: 3.2, minLine: 9, tangent: 2.2 + 2.6 * s, round: 0.3 + (hard ? 0.3 : 0) };
    if (rough && !hard) { o.tol += 0.1; o.line += 0.14; o.sigma += 0.55; o.look += 0.4; o.corner += 0.1; o.round += 0.15; }
    return o;
  }
  function clamp(v, a, b, dflt) { v = Number(v); return v >= a && v <= b ? v : v > b ? b : v < a ? a : dflt; }
  function speckArea(level, w, h) {                         // the smallest piece that is kept, in pixels: 0 keeps everything
    level = clamp(level, 0, 10, 4);
    return level === 0 ? 0 : Math.max(2, Math.round(Math.min(24, Math.max(5, w * h / 80000)) * Math.pow(2, level - 4)));
  }

  /* ---------------------------------------------------------------- path data: relative numbers from rounded positions, so nothing drifts */
  function writer(k, ky, dec) {
    var p = Math.pow(10, dec), cx = 0, cy = 0, out = [], nodes = 0, loops = 0, lastCmd = "";
    function q(v) { return Math.round(v * k * p); }
    function qy(v) { return Math.round(v * ky * p); }
    function num(v) { var s = String(Math.round(v) / p); return s.replace(/^(-?)0\./, function (_, sign) { return sign + "."; }); }
    function join(list) { var s = ""; list.forEach(function (v, i) { var t = num(v); s += i && t.charAt(0) !== "-" ? " " + t : t; }); return s; }
    return {
      add: function (shp) {
        var x = q(shp.x), y = qy(shp.y);
        out.push("M" + join([x, y])); cx = x; cy = y; loops++; lastCmd = "M";
        var sx = x, sy = y;
        shp.segs.forEach(function (g, i) {
          var n = g.length, ex = q(g[n - 2]), ey = qy(g[n - 1]), end = i === shp.segs.length - 1;
          if (end) { ex = sx; ey = sy; }
          nodes++;
          if (n === 2) {
            if (end) return;                                // the closing line is drawn by Z
            if (ex === cx && ey === cy) { nodes--; return; }
            if (ey === cy) out.push("h" + num(ex - cx)); else if (ex === cx) out.push("v" + num(ey - cy)); else out.push("l" + join([ex - cx, ey - cy]));
          } else {
            var list = [q(g[0]) - cx, qy(g[1]) - cy, q(g[2]) - cx, qy(g[3]) - cy, ex - cx, ey - cy], t = join(list);
            out.push(lastCmd === "c" ? (t.charAt(0) === "-" ? "" : " ") + t : "c" + t);
          }
          lastCmd = n === 2 ? "l" : "c";
          cx = ex; cy = ey;
        });
        out.push("Z"); lastCmd = "Z"; cx = sx; cy = sy;
      },
      done: function () { return { d: out.join(""), nodes: nodes, loops: loops }; }
    };
  }

  /* ---------------------------------------------------------------- the picture kept between runs, so a slider does not start from zero */
  var pic = null, whole = null;
  function setPicture(px, w, h) { pic = whole = { px: px, w: w, h: h, flat: null, pal: {}, lab: {} }; }
  /* how many pixels an edge takes from one colour to the next: about 1 in a sharp picture, more in a blurred or enlarged one */
  function softness(px, w, h, flat) {
    var bins = new Int32Array(101), total = 0;
    function line(start, step, len) {
      for (var i = 0; i < len - 2; i++) {
        var a = start + i * step;
        if (!flat[a] || flat[a + step] && Math.abs(px[a * 4] - px[(a + step) * 4]) + Math.abs(px[a * 4 + 1] - px[(a + step) * 4 + 1]) + Math.abs(px[a * 4 + 2] - px[(a + step) * 4 + 2]) < 40) continue;
        var j = i + 1; while (j < len && j - i <= 24 && !flat[start + j * step]) j++;
        if (j >= len || j - i > 24) continue;
        var b = start + j * step, C = 0, top = 0;
        for (var k = 0; k < 3; k++) C += Math.pow(px[a * 4 + k] - px[b * 4 + k], 2);
        if (C >= 3600) {
          for (var q = a; q !== b; q += step) { var d = 0; for (k = 0; k < 3; k++) d += Math.pow(px[q * 4 + k] - px[(q + step) * 4 + k], 2); if (d > top) top = d; }
          bins[Math.min(100, Math.round(100 * Math.sqrt(top / C)))]++; total++;
        }
        i = j - 1;
      }
    }
    for (var y = 0; y < h; y += h > 600 ? 3 : 1) line(y * w, 1, w);
    for (var x = 0; x < w; x += w > 600 ? 3 : 1) line(x, w, h);
    if (total < 20) return 1;
    var acc = 0, p = 100;
    while (p > 1 && acc < total * 0.3) acc += bins[p--];     // the steeper 30%: shallow angles to the edge do not count
    return 100 / (p + 1);
  }
  function shrink(px, w, h, W, H) {                         // area averages, see-through counted properly
    var out = new Uint8ClampedArray(W * H * 4), fx = w / W, fy = h / H;
    for (var Y = 0; Y < H; Y++) for (var X = 0; X < W; X++) {
      var x0 = X * fx, x1 = x0 + fx, y0 = Y * fy, y1 = y0 + fy, r = 0, g = 0, b = 0, a = 0, s = 0;
      for (var y = Math.floor(y0); y < Math.min(h, Math.ceil(y1 - 1e-9)); y++) {
        var hy = Math.min(y + 1, y1) - Math.max(y, y0);
        for (var x = Math.floor(x0); x < Math.min(w, Math.ceil(x1 - 1e-9)); x++) {
          var t = hy * (Math.min(x + 1, x1) - Math.max(x, x0)), i = (y * w + x) * 4, al = t * px[i + 3];
          r += al * px[i]; g += al * px[i + 1]; b += al * px[i + 2]; a += al; s += t;
        }
      }
      var o = (Y * W + X) * 4;
      if (a > 0) { out[o] = r / a; out[o + 1] = g / a; out[o + 2] = b / a; out[o + 3] = a / s; }
    }
    return out;
  }
  function sharpen() {                                      // -> the picture to work on for colours
    if (whole.work) return whole.work;
    whole.flat = flatMap(whole.px, whole.w, whole.h, 12);
    whole.soft = softness(whole.px, whole.w, whole.h, whole.flat);
    var f = Math.min(whole.soft / 1.5, Math.max(whole.w, whole.h) / 160);
    if (whole.soft < 2.3 || f < 1.25) return whole.work = whole;
    var W = Math.max(1, Math.round(whole.w / f)), H = Math.max(1, Math.round(whole.h / f));
    return whole.work = { px: shrink(whole.px, whole.w, whole.h, W, H), w: W, h: H, flat: null, pal: {}, lab: {}, soft: whole.soft };
  }

  function trace(opt, tell) {
    if (!pic) throw new Error("no picture");
    tell = tell || function () {};
    pic = whole;
    if (opt.mode === "mono") return traceMono(opt, tell);
    tell(0.01, "Reading the colors");
    pic = sharpen();
    return traceColor(opt, tell);
  }
  function sizeOut(opt) {                                   // the drawing is written in the pixels of the visitor's own file
    var W = opt.outW || pic.w, H = opt.outH || pic.h;
    return { W: W, H: H, k: W / pic.w, ky: H / pic.h, dec: Math.max(W, H) > 3000 ? 1 : 2 };
  }

  /* one colour: everything darker than the threshold (or lighter, when inverted) */
  function traceMono(opt, tell) {
    var w = pic.w, h = pic.h, n = w * h, px = pic.px, i, dark = new Float32Array(n), hist = new Float64Array(256), clear = 0, ink = 0, sumDark = 0;
    tell(0.05, "Reading the picture");
    for (i = 0; i < n; i++) {
      var a = px[i * 4 + 3] / 255, l = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
      dark[i] = a * (255 - l);
      if (a < 0.5) clear++; else { ink++; sumDark += 255 - l; }
    }
    if (clear > n * 0.01 && ink && sumDark / ink < 60) for (i = 0; i < n; i++) dark[i] = px[i * 4 + 3];     // light artwork on see-through: its shape counts
    for (i = 0; i < n; i++) hist[Math.round(dark[i])]++;
    var auto = hairlines(dark, w, h, otsu(hist, n)), T = 255 - clamp(opt.threshold, 1, 254, 255 - auto), inv = !!opt.invert, lb = new Uint8Array(n), hard = 0, edge = 0;
    for (i = 0; i < n; i++) lb[i] = dark[i] > T !== inv ? 1 : 0;
    for (i = 0; i < n - 1; i++) if (lb[i] !== lb[i + 1] && (i + 1) % w) { edge++; if (Math.abs(dark[i] - dark[i + 1]) > 215) hard++; }
    var isHard = edge > 0 && hard / edge > 0.82, changed = new Uint8Array(n), area = speckArea(opt.specks, w, h);
    tell(0.25, "Removing specks");
    var ds = despeckle(lb, w, h, area, changed), W = w + 2, H = h + 2, F = new Float32Array(W * H), count = 0;
    for (i = 0; i < n; i++) {
      var f = 0.5 + (inv ? T - dark[i] : dark[i] - T) / 510, x = i % w, y = (i / w) | 0;
      if (lb[i]) { count++; if (f < 0.5 || changed[i]) f = 1; else if (f === 0.5) f = 0.500001; } else if (f >= 0.5 || changed[i]) f = changed[i] ? 0 : 0.499999;
      F[(y + 1) * W + x + 1] = f;
    }
    var o = knobs(opt, isHard), out = sizeOut(opt), wr = writer(out.k, out.ky, out.dec);
    ring(F, w, h);
    tell(0.45, "Drawing curves");
    contours(F, W, H, 0, 0, W - 1, H - 1, function (P, m) { shift(P, m); var s = shapeOf(P, m, o); if (s) wr.add(s); });
    var r = wr.done();
    tell(1, "Done");
    return { w: out.W, h: out.H, threshold: Math.round(255 - T), autoThreshold: Math.round(255 - auto), speck: area,
             layers: r.loops ? [{ index: 0, rgb: [0, 0, 0], hex: "#000000", d: r.d, nodes: r.nodes, loops: r.loops, share: count / n, off: false }] : [],
             palette: count ? [{ index: 0, rgb: [0, 0, 0], hex: "#000000", share: count / n, off: false }] : [], stats: stats(null, ds, isHard, r.loops) };
  }
  function otsu(hist, n) {                                  // the level that splits dark from light best, then the middle between the two groups
    var sum = 0, i, sb = 0, wb = 0, best = -1, m0 = 0, m1 = 255;
    for (i = 0; i < 256; i++) sum += i * hist[i];
    for (i = 0; i < 255; i++) {
      wb += hist[i]; sb += i * hist[i];
      if (!wb || wb === n) continue;
      var a = sb / wb, b = (sum - sb) / (n - wb), v = wb * (n - wb) * (a - b) * (a - b);
      if (v > best * 1.0000001) { best = v; m0 = a; m1 = b; }
    }
    paper = m0; ink1 = m1;
    if (best <= 0) return 127;
    return Math.max(1, Math.min(254, (m0 + m1) / 2));
  }
  /* a drawing with many lines thinner than a pixel shows them as pale gray: then the level moves towards the paper, so they are not lost */
  function hairlines(dark, w, h, half) {
    var span = ink1 - paper, faint = 0, solid = 0;
    if (span < 60) return half;
    var lo = paper + span * 0.2, rise = span * 0.12;
    for (var y = 1; y < h - 1; y++) for (var x = 1; x < w - 1; x++) {
      var i = y * w + x, d = dark[i];
      if (d < lo) continue;
      if (d > half) { solid++; continue; }
      if (d - dark[i - 1] > rise && d - dark[i + 1] > rise || d - dark[i - w] > rise && d - dark[i + w] > rise) faint++;
    }
    return faint > 30 && faint > solid * 0.03 ? paper + span * 0.25 : half;
  }
  var paper = 0, ink1 = 255;
  function shift(P, m) { for (var i = 0; i < 2 * m; i++) P[i] -= 0.5; }    // grid position 1 is the middle of the first pixel: 0.5

  function traceColor(opt, tell) {
    var w = pic.w, h = pic.h, n = w * h, px = pic.px, want = Math.round(clamp(opt.colors, 2, MAX_COLORS, 8)), i, k, c;
    tell(0.02, "Reading the colors");
    if (!pic.flat) pic.flat = flatMap(px, w, h, 12);
    if (!pic.pal[want]) pic.pal[want] = makePalette(px, w, h, pic.flat, want);
    var pal = pic.pal[want], colorCount = pal.colors.length;
    if (!colorCount) { tell(1, "Done"); return { w: sizeOut(opt).W, h: sizeOut(opt).H, layers: [], palette: [], speck: 0, stats: stats(pal, { removed: 0 }, false, 0) }; }
    tell(0.15, "Sorting the pixels");
    if (!pic.lab[want]) pic.lab[want] = labelPixels(px, w, h, pic.flat, pal.colors, pal.bins <= 64);
    var L = pic.lab[want], lb = L.labels.slice(), rgb = L.rgb, changed = new Uint8Array(n);
    tell(0.35, "Removing specks");
    var area = speckArea(opt.specks, w, h), ds = despeckle(lb, w, h, area, changed), R;
    /* the white around the design: white areas that touch the edge of the picture */
    if (opt.removeWhite) {
      var white = rgb.map(function (q) { return Math.min(q[0], q[1], q[2]) >= 236; }), todo = [];
      for (i = 0; i < w; i++) { mark(i); mark(n - 1 - i); }
      for (i = 0; i < h; i++) { mark(i * w); mark(i * w + w - 1); }
      while (todo.length) { var tp = todo.pop(), tx = tp % w; if (tx > 0) mark(tp - 1); if (tx < w - 1) mark(tp + 1); if (tp >= w) mark(tp - w); if (tp < n - w) mark(tp + w); }
    }
    function mark(p) { var l = lb[p]; if (l < colorCount && white[l]) { lb[p] = GONE; todo.push(p); } }
    var goneRgb = [255, 255, 255];
    if (opt.removeWhite) { var wi = -1; white.forEach(function (q, j) { if (q && wi < 0) wi = j; }); if (wi >= 0) goneRgb = rgb[wi]; }

    /* order from the back to the front: the colour round the edge of the picture first, then the largest area; small things lie on top */
    R = regions(lb, w, h);
    var size = new Float64Array(colorCount), rim = new Float64Array(colorCount), off = new Uint8Array(256), hardN = 0, edgeN = 0;
    (opt.off || []).forEach(function (j) { off[j] = 1; });
    for (i = 0; i < n; i++) {
      c = lb[i];
      var x = i % w;
      if (c < colorCount) { size[c]++; if (x === 0 || x === w - 1 || i < w || i >= n - w) rim[c]++; }
    }
    var order = [], rimAll = 2 * (w + h) - 4;
    for (c = 0; c < colorCount; c++) if (size[c] && !off[c]) order.push(c);
    function depth(q) { return size[q] + (rim[q] > rimAll * 0.5 ? 1e9 : 0); }
    order.sort(function (a, b) { return depth(b) - depth(a) || a - b; });
    var rank = new Int32Array(256).fill(-1);
    order.forEach(function (q, j) { rank[q] = j; });

    /* for every pixel beside another colour: that colour, and how much of the pixel is its own */
    var other = new Uint8Array(n), part = new Float32Array(n).fill(1), rimPix = [];
    for (i = 0; i < n; i++) other[i] = lb[i];
    var tally = new Int32Array(256);
    for (var y = 0; y < h; y++) {
      for (var xx = 0; xx < w; xx++) {
        i = y * w + xx; c = lb[i];
        var up = y > 0, dn = y < h - 1, lf = xx > 0, rt = xx < w - 1, any = false, list = [], j2;
        var nb4 = [lf ? i - 1 : -1, rt ? i + 1 : -1, up ? i - w : -1, dn ? i + w : -1];
        for (k = 0; k < 4; k++) if (nb4[k] >= 0 && lb[nb4[k]] !== c) { any = true; if (!tally[lb[nb4[k]]]) list.push(lb[nb4[k]]); tally[lb[nb4[k]]] += 2; }
        if (any) rimPix.push(i);
        var nb8 = [up && lf ? i - w - 1 : -1, up && rt ? i - w + 1 : -1, dn && lf ? i + w - 1 : -1, dn && rt ? i + w + 1 : -1];
        for (k = 0; k < 4; k++) if (nb8[k] >= 0 && lb[nb8[k]] !== c) { if (!tally[lb[nb8[k]]]) list.push(lb[nb8[k]]); tally[lb[nb8[k]]]++; }
        if (!list.length) continue;
        var bo = list[0];
        for (j2 = 0; j2 < list.length; j2++) { if (tally[list[j2]] > tally[bo]) bo = list[j2]; }
        for (j2 = 0; j2 < list.length; j2++) tally[list[j2]] = 0;
        other[i] = bo;
        k = i * 4;
        var t = 1;
        if (!changed[i]) {
          if (bo === NONE) t = px[k + 3] / 255;
          else if (c === NONE) t = 1 - px[k + 3] / 255;
          else if (L.flat && L.flat[i]) t = 1;              // wholly inside a flat area
          else if (L.share[i] && L.labels[i] === lb[i] && L.mate[i] === bo) t = L.share[i];
          else {
            var A = c === GONE ? goneRgb : rgb[c], B = bo === GONE ? goneRgb : rgb[bo];
            var u0 = A[0] - B[0], u1 = A[1] - B[1], u2 = A[2] - B[2], uu = u0 * u0 + u1 * u1 + u2 * u2;
            t = uu ? ((px[k] - B[0]) * u0 + (px[k + 1] - B[1]) * u1 + (px[k + 2] - B[2]) * u2) / uu : 1;
          }
          if (any) { edgeN++; if (t > 0.97) hardN++; }
        }
        part[i] = t > 1 ? 1 : t < 0.501 ? 0.501 : t;
      }
    }
    var isHard = edgeN > 0 && hardN / edgeN > 0.9;

    /* which areas touch which: an area wholly surrounded by one colour is simply painted over it (no hole is cut under it) */
    var links = new Map(), rl = new Uint8Array(R.count);
    for (c = 0; c < R.count; c++) rl[c] = lb[R.order[R.first[c]]];
    rimPix.forEach(function (p) {
      var a = R.id[p], px1 = p % w;
      [px1 < w - 1 ? p + 1 : -1, p < n - w ? p + w : -1].forEach(function (q) {
        if (q < 0 || R.id[q] === a) return;
        var b = R.id[q], slotKey = a < b ? a * 67108864 + b : b * 67108864 + a;
        links.set(slotKey, 1);
      });
    });
    var pairs = [];
    links.forEach(function (_, slotKey) { var a = Math.floor(slotKey / 67108864); pairs.push([a, slotKey - a * 67108864]); });
    var byLabel = [];
    for (c = 0; c < colorCount; c++) byLabel.push([]);
    for (c = 0; c < R.count; c++) if (rl[c] < colorCount) byLabel[rl[c]].push(c);

    var rough = L.blur >= 2.9 && pic.soft < 2.3, o = knobs(opt, isHard, rough), out = sizeOut(opt), W = w + 2, H = h + 2, F = new Float32Array(W * H), state = new Uint8Array(n), fresh = new Uint16Array(n), queue = new Int32Array(n), layers = [], loops = 0;
    for (var li2 = 0; li2 < order.length; li2++) {
      tell(0.4 + 0.6 * li2 / order.length, "Drawing color " + (li2 + 1) + " of " + order.length);
      layers.push(layer(li2));
    }
    function layer(me) {
      var col = order[me], parent = new Int32Array(R.count), whole = new Uint8Array(R.count), touched = [], q;
      for (q = 0; q < R.count; q++) parent[q] = q;
      function find(v) { while (parent[v] !== v) { parent[v] = parent[parent[v]]; v = parent[v]; } return v; }
      function above(l) { return l < colorCount && rank[l] > me; }
      pairs.forEach(function (p) { if (above(rl[p[0]]) && above(rl[p[1]])) { var a = find(p[0]), b = find(p[1]); if (a !== b) parent[a < b ? b : a] = a < b ? a : b; } });
      var bad = new Uint8Array(R.count), mine = new Uint8Array(R.count);     // a group above me: does it touch me, and does it touch anything else?
      pairs.forEach(function (p) {
        for (var s = 0; s < 2; s++) {
          var a = p[s], b = p[1 - s];
          if (!above(rl[a]) || above(rl[b])) continue;
          if (rl[b] === col) mine[find(a)] = 1; else bad[find(a)] = 1;
        }
      });
      var set = [];                                         // pixels of this layer
      function take(reg) { for (var z = R.first[reg]; z < R.first[reg + 1]; z++) { state[R.order[z]] = 1; set.push(R.order[z]); } }
      for (q = 0; q < R.count; q++) {
        if (rl[q] === col) take(q);
        else if (above(rl[q]) && mine[find(q)] && !bad[find(q)]) { whole[q] = 1; take(q); }
      }
      /* under the shapes above that also touch something else: reach in from my side while everything that is not me reaches in from the other
         sides at the same pace, and stop where the two meet. So there is colour under the seam, and nothing of it shows on the far side */
      var head = 0, tail = 0, stop;
      function grow(p, from) {
        var x1 = p % w;
        for (var yy = p >= w ? -w : 0; yy <= (p < n - w ? w : 0); yy += w) for (var xx2 = x1 > 0 ? -1 : 0; xx2 <= (x1 < w - 1 ? 1 : 0); xx2++) {
          var z = p + yy + xx2;
          if (state[z] === 0) { if (above(lb[z])) { state[z] = from; queue[tail++] = z; touched.push(z); } }
          else if (from === 3 && state[z] === 2 && fresh[z] === round) state[z] = 4;
          if (from === 2 && state[z] === 2 && fresh[z] === 0) fresh[z] = round;
        }
      }
      var round = 1;
      rimPix.forEach(function (p) { if (state[p] === 1 && lb[p] === col) grow(p, 2); });
      rimPix.forEach(function (p) { var l = lb[p]; if (!above(l) && l !== col) grow(p, 3); });
      while (head < tail) {
        stop = tail; round++;
        var h0 = head;
        for (; head < stop; head++) if (state[queue[head]] === 2) grow(queue[head], 2);
        for (head = h0; head < stop; head++) if (state[queue[head]] === 3) grow(queue[head], 3);
      }
      /* where the outline runs hidden under a shape above, take the short way from one visible part to the next, if all of it stays covered */
      function covered(x, y) { var a = Math.round(x) - 1, b = Math.round(y) - 1; return a >= 0 && b >= 0 && a < w && b < h && above(lb[b * w + a]); }
      function tidy(P, m) {
        var hid = new Uint8Array(m), some = 0, q;
        for (q = 0; q < m; q++) {
          var gx = P[2 * q], gy = P[2 * q + 1], ax = Math.floor(gx + 1e-9), ay = Math.floor(gy + 1e-9), bx = ax, by = ay;
          if (Math.abs(gx - Math.round(gx)) < 1e-9) { ax = bx = Math.round(gx); by = ay + 1; } else { ay = by = Math.round(gy); bx = ax + 1; }
          if (F[ay * W + ax] >= 0.5) { ax = bx; ay = by; }     // the pixel on the outside of the line
          if (covered(ax, ay)) { hid[q] = 1; some++; }
        }
        if (!some || some === m) return { p: P, n: m };
        var first = 0, out = [];
        while (hid[first]) first++;
        for (q = 0; q < m; q++) {
          var i = (first + q) % m;
          if (!hid[i]) { out.push(P[2 * i], P[2 * i + 1]); continue; }
          var len = 0;
          while (q + len < m && hid[(first + q + len) % m]) len++;
          var e = (first + q + len) % m, sx = out[out.length - 2], sy = out[out.length - 1], ex = P[2 * e], ey = P[2 * e + 1], ok = len > 2;
          for (var j = 0; j < len && ok; j++) {
            var c = (i + j) % m, t = (j + 1) / (len + 1), tx = sx + (ex - sx) * t, ty = sy + (ey - sy) * t, d = Math.hypot(P[2 * c] - tx, P[2 * c + 1] - ty), cuts = Math.ceil(d);
            if (d > 14) ok = false;
            for (var z = 0; z <= cuts && ok; z++) { var u = cuts ? z / cuts : 0; if (!covered(tx + (P[2 * c] - tx) * u, ty + (P[2 * c + 1] - ty) * u) && t > 0.12 && t < 0.88) ok = false; }
          }
          var n2 = ok ? Math.max(1, Math.round(Math.hypot(ex - sx, ey - sy))) : 0;
          for (j = 1; j < n2; j++) out.push(sx + (ex - sx) * j / n2, sy + (ey - sy) * j / n2);
          if (!ok) for (j = 0; j < len; j++) {              // else the long way, evened out: it is out of sight
            var rw = Math.min(6, j, len - 1 - j), mx = 0, my = 0;
            for (z = -rw; z <= rw; z++) { var iz = (i + j + z) % m; mx += P[2 * iz]; my += P[2 * iz + 1]; }
            out.push(mx / (2 * rw + 1), my / (2 * rw + 1));
          }
          q += len - 1;
        }
        return { p: Float64Array.from(out), n: out.length / 2 };
      }
      /* coverage of this layer, pixel by pixel */
      var x0 = w, y0 = h, x1 = -1, y1 = -1, used = [];
      function putF(p, v) {
        var gx = p % w + 1, gy = ((p / w) | 0) + 1, g = gy * W + gx;
        F[g] = v; used.push(g);
        if (gx < x0) x0 = gx; if (gx > x1) x1 = gx; if (gy < y0) y0 = gy; if (gy > y1) y1 = gy;
      }
      function low(l) { return !(l === col || above(l)); }
      set.forEach(function (p) { putF(p, low(other[p]) ? part[p] : 1); });
      touched.forEach(function (p) { if (state[p] === 2) putF(p, low(other[p]) ? part[p] : 1); else if (state[p] === 4) putF(p, 0.501); });
      rimPix.forEach(function (p) {                         // pixels just outside that hold a little of this colour
        if (state[p] || lb[p] === col) return;
        if (low(lb[p]) && other[p] === col && part[p] < 1) putF(p, 1 - part[p]);
      });
      var wr = writer(out.k, out.ky, out.dec), bx0 = Math.max(0, x0 - 1), by0 = Math.max(0, y0 - 1), bx1 = Math.min(W - 1, x1 + 1), by1 = Math.min(H - 1, y1 + 1);
      if (x1 >= 0) {
        ring(F, w, h);
        contours(F, W, H, bx0, by0, bx1, by1, function (P, m) { var T = tidy(P, m); shift(T.p, T.n); var s = shapeOf(T.p, T.n, o); if (s) wr.add(s); });
      }
      used.forEach(function (g) { F[g] = 0; });
      ring(F, w, h);
      set.forEach(function (p) { state[p] = 0; }); touched.forEach(function (p) { state[p] = 0; fresh[p] = 0; });
      var r = wr.done();
      loops += r.loops;
      return { index: col, rgb: rgb[col], hex: hex(rgb[col]), d: r.d, nodes: r.nodes, loops: r.loops, share: size[col] / n, off: false };
    }
    layers = layers.filter(function (l) { return l.d; });
    var palette = [];
    for (c = 0; c < colorCount; c++) if (size[c]) palette.push({ index: c, rgb: rgb[c], hex: hex(rgb[c]), share: size[c] / n, off: !!off[c] });
    palette.sort(function (a, b) { return b.share - a.share || a.index - b.index; });
    var st = stats(pal, ds, isHard, loops);
    st.blur = L.blur; st.soft = pic.soft; st.rough = rough;
    st.miss = misfit(px, lb, rgb, n, colorCount);
    var tiny = 0;
    for (c = 0; c < R.count; c++) if (rl[c] < colorCount && R.first[c + 1] - R.first[c] < Math.max(40, n / 25000)) tiny++;
    st.tiny = tiny;
    tell(1, "Done");
    return { w: out.W, h: out.H, layers: layers, palette: palette, speck: area, stats: st };
  }
  function misfit(px, lb, rgb, n, colorCount) {                     // how far the flat colours are from the real pixels, on average (0 to 255)
    var s = 0, m = 0, step = Math.max(1, Math.floor(n / 200000));
    for (var i = 0; i < n; i += step) {
      var c = lb[i];
      if (c >= colorCount || px[i * 4 + 3] < 250) continue;
      s += Math.hypot(px[i * 4] - rgb[c][0], px[i * 4 + 1] - rgb[c][1], px[i * 4 + 2] - rgb[c][2]); m++;
    }
    return m ? s / m : 0;
  }
  function stats(pal, ds, hard, loops) {
    return { flat: pal ? pal.core : null, noise: pal ? pal.noise : null, bins: pal ? pal.bins : null, visible: pal ? pal.visible : null, removed: ds.removed, hard: hard, loops: loops };
  }

  return { setPicture: setPicture, trace: trace, speckArea: speckArea, MAX_COLORS: MAX_COLORS };
}
