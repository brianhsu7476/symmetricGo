// 在獨立的執行緒裡跑電腦棋手與賽後分析，避免卡住伺服器的主執行緒。
'use strict';

const { parentPort } = require('worker_threads');
const fs = require('fs');
const path = require('path');
const G = require('../logic.js');
const A = require('../ai.js');

const ROOT = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'model.js'), 'utf8');
if (!A.loadNet(JSON.parse(src.slice(src.indexOf('{'), src.lastIndexOf('}') + 1)))) throw new Error('model.js 格式錯誤');

// 與網頁版相同的準確度公式（類似 chess.com）
const accuracyOf = (loss) => Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * loss * 100) - 3.1669));

function evalPos(b, p, k2) {
  const r = A.chooseMove(b, p, { k2 });
  if (!r.move) return { pBlack: p === 1 ? 0 : 1, terminal: true };
  const v = Math.min(1, Math.max(0, r.value));
  return { pBlack: p === 1 ? v : 1 - v };
}

// 回傳 { accuracy: { 1: 0~100 | null, 2: … }, winBlack: [每個局面黑方勝率] }
function analyze(moves, k2) {
  let b = G.newBoard(), p = 1;
  const evals = [evalPos(b, p, k2)];
  for (const m of moves) {
    b = G.applyMove(b, m.r, m.c, p, { pull: m.pull });
    p = 3 - p;
    evals.push(evalPos(b, p, k2));
  }
  const acc = { 1: [], 2: [] };
  for (let k = 1; k < evals.length; k++) {
    const mover = k % 2 === 1 ? 1 : 2;
    const vb = mover === 1 ? evals[k - 1].pBlack : 1 - evals[k - 1].pBlack;
    const va = mover === 1 ? evals[k].pBlack : 1 - evals[k].pBlack;
    const loss = evals[k].terminal ? 0 : Math.max(0, vb - va);
    acc[mover].push(accuracyOf(loss));
  }
  const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  return { accuracy: { 1: avg(acc[1]), 2: avg(acc[2]) }, winBlack: evals.map((e) => e.pBlack) };
}

parentPort.on('message', ({ id, type, data }) => {
  try {
    let result;
    if (type === 'move') {
      const r = A.chooseMove(data.board, data.turn, { k2: data.k2 });
      result = r.move ? A.toOption(r.move) : null;
    } else if (type === 'analyze') {
      result = analyze(data.moves, data.k2);
    } else throw new Error(`未知的工作 ${type}`);
    parentPort.postMessage({ id, result });
  } catch (e) {
    parentPort.postMessage({ id, error: String(e && e.message || e) });
  }
});
parentPort.postMessage({ ready: true });
