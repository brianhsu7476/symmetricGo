// 電腦棋手／賽後分析的介面：工作交給 engine-worker.js（獨立執行緒），依序處理。
'use strict';

const path = require('path');
const { Worker } = require('worker_threads');

let worker = null, ready = false, seq = 0;
const pending = new Map();

function start() {
  ready = false;
  worker = new Worker(path.join(__dirname, 'engine-worker.js'));
  worker.on('message', (msg) => {
    if (msg.ready) { ready = true; return; }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error));
    else p.resolve(msg.result);
  });
  worker.on('error', (e) => console.error('電腦棋手執行緒錯誤：', e.message));
  worker.on('exit', (code) => {
    for (const p of pending.values()) p.reject(new Error('電腦棋手執行緒已結束'));
    pending.clear();
    worker = null;
    ready = false;
    // 非正常結束時（例如 model.js 有問題）隔一段時間再試
    setTimeout(start, code === 0 ? 0 : 30000).unref();
  });
}
start();

function call(type, data) {
  if (!worker) return Promise.reject(new Error('電腦棋手目前無法使用'));
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, type, data });
  });
}

module.exports = {
  isReady: () => ready,
  // 回傳 { r, c, pull } 或 null（無棋可下）
  chooseMove: (board, turn, k2) => call('move', { board: Array.from(board), turn, k2 }),
  // 回傳 { accuracy: { 1, 2 }, winBlack: [...] }
  analyze: (moves, k2 = 16) => call('analyze', { moves, k2 }),
};
