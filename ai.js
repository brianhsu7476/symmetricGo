// 對稱棋 電腦棋手：由 train/symgo.c 移植（規則引擎 + 價值網路 + 兩層搜尋）
// 需先載入 model.js（window.SYMGO_MODEL，由 `./symgo export -o ../model.js` 產生）
(function (root) {
  'use strict';

  const N = 15, NN = N * N, MAXCOMP = 9;
  const DR = [0, 1, 0, -1, 1, 1, -1, -1], DC = [1, 0, -1, 0, 1, -1, 1, -1];
  const R_ = new Int32Array(NN), C_ = new Int32Array(NN);
  const NBR = [];
  for (let i = 0; i < NN; i++) { R_[i] = (i / N) | 0; C_[i] = i % N; }
  for (let i = 0; i < NN; i++) {
    const l = [];
    for (let d = 0; d < 8; d++) {
      const r = R_[i] + DR[d], c = C_[i] + DC[d];
      if (r >= 0 && r < N && c >= 0 && c < N) l.push(r * N + c);
    }
    NBR.push(Int32Array.from(l));
  }

  // ---------- 連通塊與對稱 ----------
  const mark = new Int32Array(NN);
  let stamp = 0;
  function reserve() { if (stamp > 2000000000) { mark.fill(0); stamp = 0; } }

  function setSymmetric(cells, n, st) {
    if (n <= 1) return true;
    let minr = 99, maxr = -99, minc = 99, maxc = -99, mind = 99, maxd = -99, mins = 99, maxs = -99;
    for (let i = 0; i < n; i++) {
      const r = R_[cells[i]], c = C_[cells[i]];
      if (r < minr) minr = r; if (r > maxr) maxr = r;
      if (c < minc) minc = c; if (c > maxc) maxc = c;
      if (r - c < mind) mind = r - c; if (r - c > maxd) maxd = r - c;
      if (r + c < mins) mins = r + c; if (r + c > maxs) maxs = r + c;
    }
    const has = (r, c) => r >= 0 && r < N && c >= 0 && c < N && mark[r * N + c] === st;
    let i;
    for (i = 0; i < n; i++) { const r = R_[cells[i]], c = C_[cells[i]]; if (!has(r, minc + maxc - c)) break; }
    if (i === n) return true;
    for (i = 0; i < n; i++) { const r = R_[cells[i]], c = C_[cells[i]]; if (!has(minr + maxr - r, c)) break; }
    if (i === n) return true;
    if (((mind + maxd) & 1) === 0) {
      const k = (mind + maxd) / 2;
      for (i = 0; i < n; i++) { const r = R_[cells[i]], c = C_[cells[i]]; if (!has(c + k, r - k)) break; }
      if (i === n) return true;
    }
    if (((mins + maxs) & 1) === 0) {
      const s = (mins + maxs) / 2;
      for (i = 0; i < n; i++) { const r = R_[cells[i]], c = C_[cells[i]]; if (!has(s - c, s - r)) break; }
      if (i === n) return true;
    }
    return false;
  }

  function compInfo(b, p) {
    reserve();
    const ci = {
      id: new Int16Array(NN).fill(-1), start: [], len: [], sym: [],
      list: new Int16Array(NN), n: 0, nasym: 0,
    };
    let pos = 0;
    for (let i = 0; i < NN; i++) {
      if (b[i] !== p || ci.id[i] >= 0) continue;
      const st = ++stamp, s = pos;
      let h = s;
      ci.list[pos++] = i; ci.id[i] = ci.n; mark[i] = st;
      while (h < pos) {
        const k = ci.list[h++], nb = NBR[k];
        for (let a = 0; a < nb.length; a++) {
          const j = nb[a];
          if (b[j] === p && ci.id[j] < 0) { ci.id[j] = ci.n; mark[j] = st; ci.list[pos++] = j; }
        }
      }
      ci.start.push(s); ci.len.push(pos - s);
      const sy = setSymmetric(ci.list.subarray(s, pos), pos - s, st);
      ci.sym.push(sy);
      if (!sy) ci.nasym++;
      ci.n++;
    }
    return ci;
  }

  const bfsBuf = new Int16Array(NN);
  // 增量計算：新增 a1、a2，移除 rm 之後 p 的連通塊數與不對稱塊數
  function afterStats(bnew, p, ci, a1, a2, rm, early) {
    reserve();
    const aff = [];
    const add = (x) => { if (x >= 0 && !aff.includes(x)) aff.push(x); };
    if (rm >= 0) add(ci.id[rm]);
    if (a1 >= 0) for (const j of NBR[a1]) add(ci.id[j]);
    if (a2 >= 0) for (const j of NBR[a2]) add(ci.id[j]);
    const un = ci.n - aff.length;
    let ua = ci.nasym;
    for (const k of aff) if (!ci.sym[k]) ua--;
    if (early && (ua > 0 || un > MAXCOMP)) return { ok: false, n: un, na: ua };
    const st0 = stamp + 1;
    let cnt = 0, asy = 0;
    const seeds = [];
    if (a1 >= 0) seeds.push(a1);
    if (a2 >= 0) seeds.push(a2);
    for (const k of aff) for (let x = 0; x < ci.len[k]; x++) seeds.push(ci.list[ci.start[k] + x]);
    for (const s of seeds) {
      if (bnew[s] !== p || mark[s] >= st0) continue;
      const st = ++stamp;
      let len = 1, h = 0;
      bfsBuf[0] = s; mark[s] = st;
      while (h < len) {
        const k = bfsBuf[h++], nb = NBR[k];
        for (let a = 0; a < nb.length; a++) {
          const j = nb[a];
          if (bnew[j] === p && mark[j] < st0) { mark[j] = st; bfsBuf[len++] = j; }
        }
      }
      cnt++;
      if (!setSymmetric(bfsBuf, len, st)) asy++;
      if (early && (asy > 0 || un + cnt > MAXCOMP)) return { ok: false, n: un + cnt, na: ua + asy };
    }
    const n = un + cnt, na = ua + asy;
    return { ok: n <= MAXCOMP && na === 0, n, na };
  }

  // ---------- 著法 ----------
  function pullOne(b, from, q) {
    const dr = Math.sign(R_[q] - R_[from]), dc = Math.sign(C_[q] - C_[from]);
    let r = R_[from] + dr, c = C_[from] + dc;
    while (r * N + c !== q) {
      if (!b[r * N + c]) return r * N + c;
      r += dr; c += dc;
    }
    return from;
  }

  // 著法：{ q, f, t, own, yn }，f = -1 表示不拉
  function genMoves(b, p, ci, stopFirst) {
    const bb = Int8Array.from(b), out = [], opp = 3 - p;
    for (let q = 0; q < NN; q++) {
      if (b[q]) continue;
      bb[q] = p;
      const s0 = afterStats(bb, p, ci, q, -1, -1, true);
      if (s0.ok) {
        out.push({ q, f: -1, t: -1, own: false, yn: s0.n });
        if (stopFirst) return out;
      }
      for (let d = 0; d < 8; d++) {
        let r = R_[q] + DR[d], c = C_[q] + DC[d];
        while (r >= 0 && r < N && c >= 0 && c < N) {
          const f = r * N + c;
          if (bb[f] === opp) {
            if (s0.ok) {
              const t = pullOne(bb, f, q);
              if (t !== f) out.push({ q, f, t, own: false, yn: s0.n });
            }
          } else if (bb[f] === p) {
            const t1 = pullOne(bb, f, q);
            if (t1 !== f) {
              const t2 = pullOne(bb, t1, q);
              bb[f] = 0;
              for (const t of t2 !== t1 ? [t1, t2] : [t1]) {
                bb[t] = p;
                const s = afterStats(bb, p, ci, q, t, f, true);
                bb[t] = 0;
                if (s.ok) {
                  out.push({ q, f, t, own: true, yn: s.n });
                  if (stopFirst) { return out; }
                }
              }
              bb[f] = p;
            }
          }
          r += DR[d]; c += DC[d];
        }
      }
      bb[q] = 0;
    }
    return out;
  }

  function applyMove(b, p, m) {
    const nb = Int8Array.from(b);
    nb[m.q] = p;
    if (m.f >= 0) { const v = nb[m.f]; nb[m.f] = 0; nb[m.t] = v; }
    return nb;
  }

  function isolatedEmpty(b, p) {
    let cnt = 0;
    for (let q = 0; q < NN; q++) {
      if (b[q]) continue;
      let ok = 1;
      for (const j of NBR[q]) if (b[j] === p) { ok = 0; break; }
      cnt += ok;
    }
    return cnt;
  }

  function hasLegal(b, p, counter) {
    const ci = compInfo(b, p);
    if (ci.nasym === 0 && ci.n < MAXCOMP && isolatedEmpty(b, p) > 0) return true;
    if (counter) counter.expensive++;
    return genMoves(b, p, ci, true).length > 0;
  }

  // ---------- 價值網路 ----------
  let net = null;
  // 新格式：H1, H2, W1, b1, WE, W2 (H1×H2), b2, W3, b3；舊格式：H, W1, b1, WE, W2 (H), b2
  function loadNet(m) {
    if (!m || m.N !== N) return false;
    const old = m.H1 === undefined;
    net = {
      H: old ? m.H : m.H1, H2: old ? 0 : m.H2, NE: m.NE,
      W1: Float32Array.from(m.W1), b1: Float32Array.from(m.b1), WE: Float32Array.from(m.WE),
      W2: old ? new Float32Array(0) : Float32Array.from(m.W2),
      b2: old ? new Float32Array(0) : Float32Array.from(m.b2),
      W3: Float32Array.from(old ? m.W2 : m.W3), b3: old ? m.b2 : m.b3,
    };
    net.z2 = new Float32Array(Math.max(1, net.H2));
    return true;
  }
  // 由第一層 acc 算出 V（輪到下的一方的勝率）
  function head(acc) {
    const H = net.H, H2 = net.H2, W3 = net.W3;
    let out = net.b3;
    if (!H2) {
      for (let h = 0; h < H; h++) if (acc[h] > 0) out += W3[h] * acc[h];
      return sigm(out);
    }
    const z2 = net.z2, W2 = net.W2;
    z2.set(net.b2);
    for (let h = 0; h < H; h++) {
      const a = acc[h];
      if (a <= 0) continue;
      const o = h * H2;
      for (let j = 0; j < H2; j++) z2[j] += a * W2[o + j];
    }
    for (let j = 0; j < H2; j++) if (z2[j] > 0) out += W3[j] * z2[j];
    return sigm(out);
  }
  const sigm = (x) => 1 / (1 + Math.exp(-x));
  function extrasIdx(xn, xa, yn) {
    return [Math.min(xn, 10), 11 + Math.min(xa, 3), 15 + Math.min(yn, 10)];
  }

  // 為所有著法評分（行動方視角的勝率估計）
  function scoreMoves(b, p) {
    const ci = compInfo(b, p);
    const moves = genMoves(b, p, ci, false);
    if (!moves.length) return moves;
    const X = 3 - p, cx = compInfo(b, X), H = net.H, W1 = net.W1, WE = net.WE;
    const base = Float32Array.from(net.b1);
    for (let i = 0; i < NN; i++) {
      if (!b[i]) continue;
      const o = ((b[i] === X ? 0 : NN) + i) * H;
      for (let h = 0; h < H; h++) base[h] += W1[o + h];
    }
    const bb = Int8Array.from(b), acc = new Float32Array(H);
    for (const m of moves) {
      let xn = cx.n, xa = cx.nasym;
      if (m.f >= 0 && !m.own) {
        bb[m.q] = p; bb[m.f] = 0; bb[m.t] = X;
        const s = afterStats(bb, X, cx, m.t, -1, m.f, false);
        xn = s.n; xa = s.na;
        bb[m.q] = 0; bb[m.f] = X; bb[m.t] = 0;
      }
      m.xn = xn; m.xa = xa;
      const e = extrasIdx(xn, xa, m.yn);
      const oq = (NN + m.q) * H, e0 = e[0] * H, e1 = e[1] * H, e2 = e[2] * H;
      for (let h = 0; h < H; h++) acc[h] = base[h] + W1[oq + h] + WE[e0 + h] + WE[e1 + h] + WE[e2 + h];
      if (m.f >= 0) {
        const off = m.own ? NN : 0, of = (off + m.f) * H, ot = (off + m.t) * H;
        for (let h = 0; h < H; h++) acc[h] += W1[ot + h] - W1[of + h];
      }
      m.score = 1 - head(acc) + Math.random() * 1e-4;
    }
    return moves;
  }

  function findWin(b, p, moves, budget) {
    const safeIso = isolatedEmpty(b, 3 - p) >= 12;
    const counter = { expensive: 0 };
    for (const m of moves) {
      if (counter.expensive >= budget) break;
      if (m.xa === 0 && m.xn < MAXCOMP && safeIso) continue;
      if (!hasLegal(applyMove(b, p, m), 3 - p, counter)) return m;
    }
    return null;
  }

  // 選一手。opts: { k2: 第二層寬度, budget: 一步殺完整搜尋次數上限 }
  // 回傳 { move, win, value, nmoves }；無棋可下時 move 為 null
  function chooseMove(board, p, opts = {}) {
    if (!net) throw new Error('模型尚未載入');
    const k2 = opts.k2 ?? 8, budget = opts.budget ?? 64;
    const b = Int8Array.from(board);
    const moves = scoreMoves(b, p);
    if (!moves.length) return { move: null, nmoves: 0 };
    const win = findWin(b, p, moves, budget);
    if (win) return { move: win, win: true, value: 1, nmoves: moves.length };
    const sorted = moves.slice().sort((a, c) => c.score - a.score);
    let best = sorted[0], bestV = best.score;
    if (k2 > 0) {
      bestV = -1;
      for (const m of sorted.slice(0, k2)) {
        const bb = applyMove(b, p, m);
        const reply = scoreMoves(bb, 3 - p);
        let v;
        if (!reply.length) v = 1;
        else if (findWin(bb, 3 - p, reply, budget)) v = 0;
        else v = 1 - Math.max(...reply.map((x) => x.score));
        if (v > bestV) { bestV = v; best = m; }
      }
    }
    return { move: best, win: false, value: bestV, nmoves: moves.length };
  }

  // 轉成 logic.js / 網頁使用的格式
  function toOption(m) {
    const rc = (i) => ({ r: R_[i], c: C_[i] });
    return { r: R_[m.q], c: C_[m.q], pull: m.f >= 0 ? { from: rc(m.f), to: rc(m.t) } : null };
  }

  const api = { loadNet, chooseMove, toOption, genMoves, compInfo, applyMove };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else {
    root.SymGoAI = api;
    if (root.SYMGO_MODEL) loadNet(root.SYMGO_MODEL);
  }
})(typeof window !== 'undefined' ? window : globalThis);
