// 對稱棋 — 純規則邏輯（瀏覽器與 Node 皆可使用）
(function (root) {
  'use strict';

  const N = 15;
  const EMPTY = 0, BLACK = 1, WHITE = 2;
  const MAX_COMPONENTS = 9;
  const DIRS = [[0, 1], [1, 0], [0, -1], [-1, 0], [1, 1], [1, -1], [-1, 1], [-1, -1]];

  const idx = (r, c) => r * N + c;
  const inside = (r, c) => r >= 0 && r < N && c >= 0 && c < N;
  const other = (p) => (p === BLACK ? WHITE : BLACK);

  function newBoard() {
    return new Array(N * N).fill(EMPTY);
  }

  // 剛下在 (r,c) 的棋子「看得到」的棋子。
  // pierce=false：皇后視野，每個方向只看到第一顆棋子；
  // pierce=true：同行同列同斜線上的所有棋子。
  function visiblePieces(b, r, c, pierce = true) {
    const res = [];
    for (const [dr, dc] of DIRS) {
      let rr = r + dr, cc = c + dc;
      while (inside(rr, cc)) {
        if (b[idx(rr, cc)] !== EMPTY) {
          res.push({ r: rr, c: cc });
          if (!pierce) break;
        }
        rr += dr; cc += dc;
      }
    }
    return res;
  }

  // 將 (pr,pc) 的棋子朝 (qr,qc) 拉近 steps 步，回傳終點。
  // 一步 = 移動到兩者之間線段上離被拉棋子最近的空格（若無空格則不動）。
  function pullTarget(b, pr, pc, qr, qc, steps) {
    const dr = Math.sign(qr - pr), dc = Math.sign(qc - pc);
    let cr = pr, cc = pc;
    for (let s = 0; s < steps; s++) {
      let rr = cr + dr, c2 = cc + dc, found = null;
      while (!(rr === qr && c2 === qc)) {
        // 原本的位置在移動後會變空，但它在被拉棋子後方，不會出現在線段上
        if (b[idx(rr, c2)] === EMPTY) { found = [rr, c2]; break; }
        rr += dr; c2 += dc;
      }
      if (!found) break;
      [cr, cc] = found;
    }
    return { r: cr, c: cc };
  }

  // 在 (r,c) 下 player 的棋之後所有可能的選擇（含不拉）。
  // 回傳 [{ pull: null } | { pull: { from:{r,c}, to:{r,c}, steps } }]
  function moveOptions(b, r, c, player, pierce = true) {
    const placed = b.slice();
    placed[idx(r, c)] = player;
    const opts = [{ pull: null }];
    for (const p of visiblePieces(placed, r, c, pierce)) {
      const own = placed[idx(p.r, p.c)] === player;
      const maxSteps = own ? 2 : 1;
      const seen = new Set();
      for (let s = 1; s <= maxSteps; s++) {
        const t = pullTarget(placed, p.r, p.c, r, c, s);
        if (t.r === p.r && t.c === p.c) continue;
        const key = idx(t.r, t.c);
        if (seen.has(key)) continue;
        seen.add(key);
        opts.push({ pull: { from: p, to: t, steps: s } });
      }
    }
    return opts;
  }

  function applyMove(b, r, c, player, opt) {
    const nb = b.slice();
    nb[idx(r, c)] = player;
    if (opt && opt.pull) {
      const { from, to } = opt.pull;
      const v = nb[idx(from.r, from.c)];
      nb[idx(from.r, from.c)] = EMPTY;
      nb[idx(to.r, to.c)] = v;
    }
    return nb;
  }

  // 8-連通（距離 <= sqrt(2)）的連通塊
  function components(b, player) {
    const seen = new Uint8Array(N * N);
    const comps = [];
    for (let i = 0; i < N * N; i++) {
      if (b[i] !== player || seen[i]) continue;
      const comp = [];
      const stack = [i];
      seen[i] = 1;
      while (stack.length) {
        const k = stack.pop();
        const r = Math.floor(k / N), c = k % N;
        comp.push({ r, c });
        for (const [dr, dc] of DIRS) {
          const rr = r + dr, cc = c + dc;
          if (!inside(rr, cc)) continue;
          const j = idx(rr, cc);
          if (b[j] === player && !seen[j]) { seen[j] = 1; stack.push(j); }
        }
      }
      comps.push(comp);
    }
    return comps;
  }

  // 找出連通塊的一條對稱軸；格點集合的反射對稱軸只可能是
  // 水平、垂直、或 ±45 度，且必須通過包圍盒/投影範圍的中點。
  // 回傳 null 表示不對稱。
  function symmetryAxis(comp) {
    const set = new Set(comp.map((p) => p.r * 100 + p.c));
    const has = (r, c) => set.has(r * 100 + c);
    let minr = Infinity, maxr = -Infinity, minc = Infinity, maxc = -Infinity;
    let mind = Infinity, maxd = -Infinity, mins = Infinity, maxs = -Infinity;
    for (const { r, c } of comp) {
      minr = Math.min(minr, r); maxr = Math.max(maxr, r);
      minc = Math.min(minc, c); maxc = Math.max(maxc, c);
      mind = Math.min(mind, r - c); maxd = Math.max(maxd, r - c);
      mins = Math.min(mins, r + c); maxs = Math.max(maxs, r + c);
    }
    const bbox = { minr, maxr, minc, maxc };
    // 垂直軸：c' = minc + maxc - c
    if (comp.every(({ r, c }) => has(r, minc + maxc - c)))
      return { type: 'v', value: (minc + maxc) / 2, bbox };
    // 水平軸：r' = minr + maxr - r
    if (comp.every(({ r, c }) => has(minr + maxr - r, c)))
      return { type: 'h', value: (minr + maxr) / 2, bbox };
    // 主對角線方向軸 r - c = k：(r,c) -> (c + k, r - k)
    if ((mind + maxd) % 2 === 0) {
      const k = (mind + maxd) / 2;
      if (comp.every(({ r, c }) => has(c + k, r - k)))
        return { type: 'd', value: k, bbox };
    }
    // 反對角線方向軸 r + c = s：(r,c) -> (s - c, s - r)
    if ((mins + maxs) % 2 === 0) {
      const s = (mins + maxs) / 2;
      if (comp.every(({ r, c }) => has(s - c, s - r)))
        return { type: 'a', value: s, bbox };
    }
    return null;
  }

  // 檢查 player 是否滿足規則 4；回傳 { ok, reason, comps }
  function checkPlayer(b, player) {
    const comps = components(b, player);
    if (comps.length > MAX_COMPONENTS)
      return { ok: false, reason: `連通塊數量 ${comps.length} > ${MAX_COMPONENTS}`, comps };
    for (const comp of comps) {
      if (!symmetryAxis(comp))
        return { ok: false, reason: '有連通塊不是線對稱', comps, bad: comp };
    }
    return { ok: true, reason: '', comps };
  }

  function legalOptionsAt(b, r, c, player, pierce) {
    if (b[idx(r, c)] !== EMPTY) return [];
    return moveOptions(b, r, c, player, pierce).filter(
      (o) => checkPlayer(applyMove(b, r, c, player, o), player).ok
    );
  }

  // 回傳每個空格是否存在至少一種合法下法
  function legalCells(b, player, pierce) {
    const res = new Uint8Array(N * N);
    for (let r = 0; r < N; r++)
      for (let c = 0; c < N; c++) {
        if (b[idx(r, c)] !== EMPTY) continue;
        const opts = moveOptions(b, r, c, player, pierce);
        if (opts.some((o) => checkPlayer(applyMove(b, r, c, player, o), player).ok)) res[idx(r, c)] = 1;
      }
    return res;
  }

  const api = {
    N, EMPTY, BLACK, WHITE, MAX_COMPONENTS, idx, other, newBoard,
    visiblePieces, pullTarget, moveOptions, applyMove, components,
    symmetryAxis, checkPlayer, legalOptionsAt, legalCells,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SymGo = api;
})(typeof window !== 'undefined' ? window : globalThis);
