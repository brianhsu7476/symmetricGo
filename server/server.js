#!/usr/bin/env node
// 對稱棋伺服器：提供網頁並保存所有對局紀錄。無任何外部相依套件（Node.js >= 18）。
//
// 環境變數：
//   PORT         監聽的 port（預設 7007）
//   HOST         監聽的位址（預設 0.0.0.0；放在 nginx 後面建議設 127.0.0.1）
//   DATA_DIR     紀錄存放的資料夾（預設 <專案>/data）
//   ADMIN_TOKEN  管理用 API 的密碼。未設定時讀取 DATA_DIR/admin_token，
//                檔案不存在就自動產生一組（權限 600，只有你自己讀得到）
//   TRUST_PROXY  設為 1 時以 X-Forwarded-For 判斷來源 IP（放在 nginx / 通道後面時使用，只用於限流）
//   ALLOWED_ORIGINS  允許跨網域上傳紀錄的網頁來源，以逗號分隔
//                （預設 https://brianhsu7476.github.io，讓 GitHub Pages 上的網頁能上傳）
//
// 資料：
//   DATA_DIR/games/<id>.json   每局最新狀態（含棋步、勝負、時間、模式…）
//   DATA_DIR/games/<id>.txt    同一局的棋譜文字，可直接給 `symgo analyze` 讀
//   DATA_DIR/log/<日期>.jsonl  每次上傳都追加一行（含悔棋前的棋步），只增不改
//   DATA_DIR/users.json 等     帳號與積分（見 accounts.js）
//
// 多人共用的主機：所有資料檔都只有啟動伺服器的使用者能讀寫（資料夾 700、檔案 600）。
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const G = require('../logic.js');

const ROOT = path.resolve(__dirname, '..');
const PORT = +process.env.PORT || 7007;
const HOST = process.env.HOST || '0.0.0.0';
const DATA = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const ALLOWED_ORIGINS = new Set((process.env.ALLOWED_ORIGINS || 'https://brianhsu7476.github.io')
  .split(',').map((x) => x.trim().replace(/\/+$/, '')).filter(Boolean));
const GAMES_DIR = path.join(DATA, 'games');
const LOG_DIR = path.join(DATA, 'log');

// 之後建立的檔案與資料夾，其他使用者都無法讀取
process.umask(0o077);
for (const d of [DATA, GAMES_DIR, LOG_DIR]) {
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(d, 0o700); } catch { /* 不是自己的資料夾就略過 */ }
}

// 管理密碼：環境變數優先，否則讀取（或產生）DATA_DIR/admin_token
const TOKEN_FILE = path.join(DATA, 'admin_token');
const ADMIN_TOKEN = (() => {
  if (process.env.ADMIN_TOKEN) return process.env.ADMIN_TOKEN;
  try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch { /* 尚未產生 */ }
  const t = require('crypto').randomBytes(24).toString('hex');
  fs.writeFileSync(TOKEN_FILE, t + '\n', { mode: 0o600 });
  return t;
})();

// ---------------- 靜態檔案 ----------------
const STATIC = {
  '/': 'index.html', '/index.html': 'index.html',
  '/logic.js': 'logic.js', '/ai.js': 'ai.js', '/model.js': 'model.js', '/config.js': 'config.js',
  '/history.html': 'history.html',
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
const fileCache = new Map(); // 檔名 -> { mtimeMs, size, raw, gz, etag }

function loadStatic(name) {
  const full = path.join(ROOT, name);
  const st = fs.statSync(full);
  const c = fileCache.get(name);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c;
  const raw = fs.readFileSync(full);
  const entry = {
    mtimeMs: st.mtimeMs, size: st.size, raw, gz: zlib.gzipSync(raw, { level: 9 }),
    etag: `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`,
  };
  fileCache.set(name, entry);
  return entry;
}

function serveStatic(req, res, name) {
  let f;
  try { f = loadStatic(name); } catch { return send(res, 404, '找不到檔案'); }
  const headers = {
    'Content-Type': TYPES[path.extname(name)] || 'application/octet-stream',
    'Cache-Control': 'no-cache', ETag: f.etag, Vary: 'Accept-Encoding',
    'X-Content-Type-Options': 'nosniff',
  };
  if (req.headers['if-none-match'] === f.etag) { res.writeHead(304, headers); return res.end(); }
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (gz) headers['Content-Encoding'] = 'gzip';
  const body = gz ? f.gz : f.raw;
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

// ---------------- 工具 ----------------
function send(res, code, body, type = 'text/plain; charset=utf-8') {
  const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(code, { 'Content-Type': typeof body === 'string' ? type : 'application/json; charset=utf-8',
    'Content-Length': buf.length, 'Cache-Control': 'no-store' });
  res.end(buf);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('資料太大'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

const clientIp = (req) =>
  (TRUST_PROXY && (req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '';

// 簡單限流：每個 IP 每分鐘最多 600 次上傳（IP 只放在記憶體裡，不寫入檔案）
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  let h = hits.get(ip);
  if (!h || now - h.start > 60000) { h = { start: now, n: 0 }; hits.set(ip, h); }
  return ++h.n > 600;
}
// 登入／註冊另外限流：每個 IP 每分鐘最多 20 次
const authHits = new Map();
function authLimited(ip) {
  const now = Date.now();
  let h = authHits.get(ip);
  if (!h || now - h.start > 60000) { h = { start: now, n: 0 }; authHits.set(ip, h); }
  return ++h.n > 20;
}
setInterval(() => {
  const now = Date.now();
  for (const m of [hits, authHits]) for (const [ip, h] of m) if (now - h.start > 60000) m.delete(ip);
}, 60000).unref();

const coord = (r, c) => String.fromCharCode(65 + c) + (r + 1);
const NAME = { 1: '黑', 2: '白' };
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const isInt = (x, lo, hi) => Number.isInteger(x) && x >= lo && x <= hi;
const isPos = (p) => p && isInt(p.r, 0, G.N - 1) && isInt(p.c, 0, G.N - 1);

// 每一手是誰下的：h = 人、hint = 人照電腦提示下、ai = 電腦（k2 = 電腦強度）；舊版網頁沒有這個欄位
const BY_LABEL = { h: '人', hint: '人・照提示', ai: '電腦' };

// 只保留需要的欄位，避免存入任意資料
function cleanMoves(moves) {
  const pos = (p) => ({ r: p.r, c: p.c });
  return moves.map((m) => {
    if (!m || typeof m !== 'object') return m;
    const out = { r: m.r, c: m.c, pull: m.pull ? { from: pos(m.pull.from || {}), to: pos(m.pull.to || {}) } : null };
    if (BY_LABEL[m.by]) out.by = m.by;
    if (m.by === 'ai' && isInt(m.k2, 0, 64)) out.k2 = m.k2;
    return out;
  });
}

// 雙方各是誰在下：'人' | '電腦' | '人+電腦' | '未知'
function sides(moves) {
  const res = {};
  for (const [color, start] of [['黑', 0], ['白', 1]]) {
    const set = new Set();
    for (let i = start; i < moves.length; i += 2) set.add(moves[i].by === 'ai' ? '電腦' : moves[i].by ? '人' : '未知');
    set.delete(set.size > 1 ? '未知' : '');
    res[color] = set.size === 0 ? null : [...set].sort().join('+');
  }
  return res;
}

// 用規則重放棋步；不合法則丟出錯誤。回傳棋譜文字與勝負。
function replay(moves) {
  let b = G.newBoard(), p = G.BLACK;
  const lines = [];
  moves.forEach((m, i) => {
    if (!m || !isPos(m) || (m.pull != null && !(isPos(m.pull.from) && isPos(m.pull.to))))
      throw new Error(`第 ${i + 1} 手格式錯誤`);
    const opts = G.legalOptionsAt(b, m.r, m.c, p, true);
    const o = opts.find((x) => (m.pull == null ? !x.pull : x.pull &&
      x.pull.from.r === m.pull.from.r && x.pull.from.c === m.pull.from.c &&
      x.pull.to.r === m.pull.to.r && x.pull.to.c === m.pull.to.c));
    if (!o) throw new Error(`第 ${i + 1} 手不合法`);
    let line = `${i + 1}. ${NAME[p]} ${coord(m.r, m.c)}`;
    if (o.pull) line += `，拉 ${coord(o.pull.from.r, o.pull.from.c)}→${coord(o.pull.to.r, o.pull.to.c)}`;
    if (m.by) line += `〔${BY_LABEL[m.by]}${m.by === 'ai' && m.k2 != null ? ` k2=${m.k2}` : ''}〕`;
    lines.push(line);
    b = G.applyMove(b, m.r, m.c, p, o);
    p = G.other(p);
  });
  const over = moves.length > 0 && !G.legalCells(b, p, true).some((x) => x);
  const winner = over ? G.other(p) : null;
  if (over) lines.push(`# 結果：${NAME[winner]}勝（${NAME[p]}方無棋可下）`);
  return { text: lines.join('\n') + '\n', finished: over, winner: winner ? NAME[winner] : null };
}

const str = (x, max) => (typeof x === 'string' ? x.slice(0, max) : '');

// ---------------- API ----------------
async function postGame(req, res) {
  if (rateLimited(clientIp(req))) return send(res, 429, { error: '太多請求，請稍後再試' });
  let body;
  try { body = JSON.parse(await readBody(req, 64 * 1024)); } catch (e) {
    return send(res, e.code || 400, { error: e.code ? e.message : 'JSON 格式錯誤' });
  }
  const { id, player } = body || {};
  let { moves } = body || {};
  if (!ID_RE.test(id || '')) return send(res, 400, { error: 'id 格式錯誤' });
  if (player && !ID_RE.test(player)) return send(res, 400, { error: 'player 格式錯誤' });
  if (!Array.isArray(moves) || moves.length > G.N * G.N + 5) return send(res, 400, { error: 'moves 格式錯誤' });
  moves = cleanMoves(moves);
  let rep;
  try { rep = replay(moves); } catch (e) { return send(res, 400, { error: e.message }); }

  const file = path.join(GAMES_DIR, `${id}.json`);
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 新的一局 */ }
  if (prev && prev.player && prev.player !== player) return send(res, 409, { error: 'id 已被使用' });
  if (prev && prev.room) return send(res, 409, { error: 'id 已被使用' });
  const u = accounts.userFromReq(req); // 有登入的話，這局會出現在他的歷史對局（練習局，不計分）
  const owner = (prev && prev.owner) || (u ? { id: u.id, name: u.name } : null);
  const rec = storeGame({
    id, player, nickname: str(body.nickname, 40), mode: str(body.mode, 20), owner,
    level: Number.isInteger(body.level) ? body.level : null, model: str(body.model, 64), moves,
  }, rep, prev);
  if (owner) accounts.indexGame(owner.id, id);
  send(res, 200, { ok: true, finished: rec.finished, winner: rec.winner });
}

// 寫入一局（rep 為 replay(moves) 的結果）。
// info.result = { winner: 1|2, reason: 'nomoves'|'resign'|'timeout' }（連線對局由伺服器判定的結果）
const REASON = { resign: '認輸', timeout: '超時' };
function storeGame(info, rep, prev) {
  const { id, moves } = info;
  if (prev === undefined) {
    try { prev = JSON.parse(fs.readFileSync(path.join(GAMES_DIR, `${id}.json`), 'utf8')); } catch { prev = null; }
  }
  let text = rep.text, finished = rep.finished, winner = rep.winner, endReason = finished ? 'nomoves' : null;
  const r = info.result;
  if (!finished && r && REASON[r.reason]) {
    finished = true;
    winner = NAME[r.winner];
    endReason = r.reason;
    text += `# 結果：${winner}勝（${NAME[G.other(r.winner)]}方${REASON[r.reason]}）\n`;
  }
  const now = new Date().toISOString();
  const rec = {
    id,
    player: info.player || (prev && prev.player) || null,
    nickname: info.nickname || (prev && prev.nickname) || null,
    players: info.players || (prev && prev.players) || undefined, // 連線對局：{ 黑: 暱稱, 白: 暱稱 }
    sides: sides(moves), // { 黑: '人' | '電腦' | '人+電腦', 白: … }
    mode: info.mode || '',
    level: info.level ?? null,
    model: info.model || '',
    createdAt: (prev && prev.createdAt) || now,
    updatedAt: now,
    uploads: ((prev && prev.uploads) || 0) + 1,
    maxMoves: Math.max(moves.length, (prev && prev.maxMoves) || 0), // 曾經下到的最多手數（悔棋前）
    finished,
    winner,
    endReason, // nomoves | resign | timeout
    users: info.users || (prev && prev.users) || undefined, // 連線對局：{ 黑: {id, name} | null, 白: … }
    owner: info.owner || (prev && prev.owner) || undefined, // 練習局：上傳者的帳號
    options: info.options || (prev && prev.options) || undefined, // 房間規則
    room: info.room || (prev && prev.room) || undefined,
    rated: prev && prev.rated, // 計分結果（由 patchGame 寫入）
    moves,
    record: text,
  };
  writeAtomic(path.join(GAMES_DIR, `${id}.json`), JSON.stringify(rec, null, 1));
  writeAtomic(path.join(GAMES_DIR, `${id}.txt`), text);
  fs.appendFileSync(path.join(LOG_DIR, `${now.slice(0, 10)}.jsonl`),
    JSON.stringify({ t: now, id, player: rec.player, players: rec.players, mode: rec.mode, level: rec.level,
      model: rec.model, sides: rec.sides, n: moves.length, finished, winner, endReason, moves }) + '\n');
  return rec;
}

function readGame(id) {
  try { return JSON.parse(fs.readFileSync(path.join(GAMES_DIR, `${id}.json`), 'utf8')); } catch { return null; }
}
function patchGame(id, patch) {
  const g = readGame(id);
  if (g) writeAtomic(path.join(GAMES_DIR, `${id}.json`), JSON.stringify({ ...g, ...patch }, null, 1));
}
// 給玩家看的對局資料（不含裝置代號）
function publicGame(g) {
  const { player, uploads, ...rest } = g;
  return rest;
}
function gameSummary(g, userId) {
  let color = null;
  if (g.users) for (const c of ['黑', '白']) if (g.users[c] && g.users[c].id === userId) color = color ? '雙方' : c;
  return {
    id: g.id, mode: g.mode, level: g.level, players: g.players, color, createdAt: g.createdAt, updatedAt: g.updatedAt,
    moves: g.moves.length, finished: g.finished, winner: g.winner, endReason: g.endReason, sides: g.sides,
    undo: g.options ? g.options.undo : null, rated: g.rated || null,
  };
}

// ---------------- 帳號 ----------------
async function authRoute(req, res, action) {
  if (action === 'me') {
    const u = accounts.userFromReq(req);
    return u ? send(res, 200, { user: accounts.publicUser(u) }) : send(res, 401, { error: '尚未登入' });
  }
  if (req.method !== 'POST') return send(res, 405, { error: '不支援的方法' });
  if (action === 'logout') { accounts.logout(req); return send(res, 200, { ok: true }); }
  if (authLimited(clientIp(req))) return send(res, 429, { error: '嘗試太多次，請一分鐘後再試' });
  let b;
  try { b = JSON.parse(await readBody(req, 4096)) || {}; } catch { return send(res, 400, { error: 'JSON 格式錯誤' }); }
  try {
    const r = action === 'register' ? accounts.register(b.name, b.password) : accounts.login(b.name, b.password);
    send(res, 200, r);
  } catch (e) {
    send(res, e.code || 500, { error: e.code ? e.message : '伺服器錯誤' });
  }
}

function myGames(req, res) {
  const u = accounts.userFromReq(req);
  if (!u) return send(res, 401, { error: '尚未登入' });
  const out = [];
  for (const id of accounts.gameIds(u.id)) {
    const g = readGame(id);
    if (g) out.push(gameSummary(g, u.id));
  }
  out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  send(res, 200, { user: accounts.publicUser(u), games: out.slice(0, 500) });
}

function isAdmin(req, url) {
  if (!ADMIN_TOKEN) return false;
  const auth = req.headers.authorization || '';
  const tok = auth.startsWith('Bearer ') ? auth.slice(7) : url.searchParams.get('token') || '';
  const a = Buffer.from(tok), b = Buffer.from(ADMIN_TOKEN);
  return a.length === b.length && require('crypto').timingSafeEqual(a, b);
}

function adminList(res) {
  const out = [];
  for (const f of fs.readdirSync(GAMES_DIR)) {
    if (!f.endsWith('.json')) continue;
    try {
      const g = JSON.parse(fs.readFileSync(path.join(GAMES_DIR, f), 'utf8'));
      out.push({ id: g.id, player: g.player, nickname: g.nickname, mode: g.mode, level: g.level,
        sides: g.sides, players: g.players,
      createdAt: g.createdAt, updatedAt: g.updatedAt, moves: g.moves.length, maxMoves: g.maxMoves,
        finished: g.finished, winner: g.winner });
    } catch { /* 略過壞掉的檔案 */ }
  }
  out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  send(res, 200, out);
}

// ---------------- 管理：把對局歸屬到帳號 ----------------
// GET /api/admin/find?name=&mode=&date=&limit=   找對局（條件都可省略，省略時列出最近的對局）
//   name：連線對局中的玩家名字（本機對局沒有名字）
//   mode：pvp（本機雙人）、ai-white / ai-black（本機對電腦）、online、online-ai
//   date：YYYY-MM-DD（以 TZ 環境變數的時區計，預設台灣時間），符合建立或最後更新的日期
const TZ = process.env.TZ || 'Asia/Taipei';
const localDate = (iso) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: TZ }); // YYYY-MM-DD
const localTime = (iso) => new Date(iso).toLocaleString('sv-SE', { timeZone: TZ }).slice(0, 16);
function adminFind(res, url) {
  const q = (url.searchParams.get('name') || '').trim().toLowerCase();
  const mode = url.searchParams.get('mode') || '';
  const date = url.searchParams.get('date') || '';
  const limit = Math.min(500, +url.searchParams.get('limit') || 30);
  const out = [];
  for (const f of fs.readdirSync(GAMES_DIR)) {
    if (!f.endsWith('.json')) continue;
    const g = readGame(f.slice(0, -5));
    if (!g) continue;
    if (q && !(g.players && Object.values(g.players).some((n) => n && n.toLowerCase().includes(q)))) continue;
    if (mode && g.mode !== mode) continue;
    if (date && localDate(g.createdAt) !== date && localDate(g.updatedAt) !== date) continue;
    out.push({
      id: g.id, mode: g.mode, created: localTime(g.createdAt), updated: localTime(g.updatedAt),
      players: g.players || null, users: g.users || null, owner: g.owner || null,
      moves: g.moves.length, maxMoves: g.maxMoves, finished: g.finished, winner: g.winner, endReason: g.endReason,
      first: (g.record || '').split('\n').slice(0, 4).join(' | '),
    });
  }
  out.sort((a, b) => (a.updated < b.updated ? 1 : -1));
  send(res, 200, out.slice(0, limit));
}

// POST /api/admin/link {game, user, player | color, score}
//   把對局中名字為 player（或顏色為 color：黑／白）的一方歸屬到帳號 user；
//   score: true 時依計分規則補算積分（該方之前沒有得分才會補）。
async function adminLink(req, res) {
  let b;
  try { b = JSON.parse(await readBody(req, 4096)) || {}; } catch { return send(res, 400, { error: 'JSON 格式錯誤' }); }
  const g = ID_RE.test(b.game || '') ? readGame(b.game) : null;
  if (!g) return send(res, 404, { error: '找不到這局' });
  const u = accounts.findByName(b.user);
  if (!u) return send(res, 404, { error: `找不到帳號 ${b.user}` });
  let color = b.color === '黑' || b.color === '白' ? b.color : null;
  if (!color && b.player && g.players) {
    const hits = ['黑', '白'].filter((c) => g.players[c] === b.player);
    if (hits.length !== 1) return send(res, 400, { error: `對局中${hits.length ? '兩方' : '沒有一方'}叫 ${b.player}，請改用 color 指定` });
    color = hits[0];
  }
  if (!color && b.player && !g.players) return send(res, 400, { error: '這局是本機對局，沒有記錄名字，請改用 color（黑／白）指定' });
  if (!color) return send(res, 400, { error: '請提供 player（名字）或 color（黑／白）' });
  const other = color === '黑' ? '白' : '黑';
  const users = { ...(g.users || {}) };
  if (users[other] && users[other].id === u.id) return send(res, 400, { error: '另一方已經是這個帳號' });
  users[color] = { id: u.id, name: u.name };
  patchGame(g.id, { users });
  accounts.indexGame(u.id, g.id);

  let scored = null;
  const already = g.rated && g.rated.points && g.rated.points[color] != null;
  if (b.score === true && !already) {
    const SCORE = require('./rooms.js').SCORE;
    const seat = color === '黑' ? 1 : 2;
    if (!g.finished) scored = { error: '這局沒有下完，不計分' };
    else if (g.mode !== 'online' && g.mode !== 'online-ai') scored = { error: '只有連線對戰／對電腦計分局可以計分' };
    else if (g.moves.length < SCORE.minMoves) scored = { error: `少於 ${SCORE.minMoves} 手，不計分` };
    else {
      const acc = (await engine.analyze(g.moves, 16)).accuracy;
      const a = acc[seat] == null ? 0 : acc[seat];
      const won = g.winner === color;
      const base = g.mode === 'online-ai' ? SCORE.ai[g.level] : SCORE.human;
      const undo = !!(g.options && g.options.undo);
      const pts = Math.round(base[won ? 0 : 1] * (undo ? SCORE.undoFactor : 1) * (a / 100) * 10) / 10;
      accounts.addPoints(u.id, pts, won, { gameId: g.id, kind: g.mode === 'online-ai' ? 'ai' : 'human', level: g.level, undo, accuracy: a, linked: true });
      const cur = readGame(g.id);
      const rated = { ...(cur.rated || {}), accuracy: { ...((cur.rated || {}).accuracy || {}) }, points: { ...((cur.rated || {}).points || {}) } };
      rated.accuracy[color] = Math.round(a * 10) / 10;
      rated.points[color] = pts;
      patchGame(g.id, { rated });
      scored = { accuracy: Math.round(a * 10) / 10, points: pts, won };
    }
  } else if (b.score === true) scored = { error: '這一方之前已經得過分，不重複計分' };
  send(res, 200, { ok: true, game: g.id, color, user: u.name, scored, userNow: accounts.publicUser(u) });
}

// ---------------- 帳號、電腦棋手、連線對戰 ----------------
const accounts = require('./accounts.js')({ DATA, writeAtomic });
const engine = require('./engine.js');
const rooms = require('./rooms.js')({ G, send, readBody, replay, storeGame, patchGame, readGame, NAME, accounts, engine,
  roomsFile: path.join(DATA, 'rooms.json'), writeAtomic, fs });

// 關閉（systemctl restart、Ctrl-C）前把房間寫入硬碟
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => { rooms.saveNow(); process.exit(0); });
}

// ---------------- 路由 ----------------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    // 跨網域（GitHub Pages）存取：只允許 ALLOWED_ORIGINS 裡的來源
    const origin = req.headers.origin;
    if (p.startsWith('/api/') && !p.startsWith('/api/admin/') && origin && ALLOWED_ORIGINS.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          'Access-Control-Max-Age': '86400' });
        return res.end();
      }
    }
    if (p === '/api/health') res.setHeader('Access-Control-Allow-Origin', '*');
    if (p === '/api/games' && req.method === 'POST') return await postGame(req, res);
    if (p === '/api/rooms' || p.startsWith('/api/rooms/')) {
      if (req.method === 'POST' && rateLimited(clientIp(req))) return send(res, 429, { error: '太多請求，請稍後再試' });
      return await rooms.handle(req, res, p, url);
    }
    if (p === '/api/health') return send(res, 200, { ok: true });
    const am = p.match(/^\/api\/auth\/(register|login|logout|me)$/);
    if (am) return await authRoute(req, res, am[1]);
    if (p === '/api/leaderboard') return send(res, 200, accounts.leaderboard(100));
    if (p === '/api/me/games') return myGames(req, res);
    const gm = p.match(/^\/api\/games\/([A-Za-z0-9_-]{8,64})$/);
    if (gm && req.method === 'GET') {
      const g = readGame(gm[1]);
      return g ? send(res, 200, publicGame(g)) : send(res, 404, { error: '找不到這局' });
    }
    if (p.startsWith('/api/admin/')) {
      if (!isAdmin(req, url)) return send(res, 403, { error: '需要管理密碼' });
      if (p === '/api/admin/games') return adminList(res);
      if (p === '/api/admin/find') return adminFind(res, url);
      if (p === '/api/admin/link' && req.method === 'POST') return await adminLink(req, res);
      const m = p.match(/^\/api\/admin\/games\/([A-Za-z0-9_-]{8,64})\.(txt|json)$/);
      if (m) {
        try {
          return send(res, 200, fs.readFileSync(path.join(GAMES_DIR, `${m[1]}.${m[2]}`), 'utf8'),
            m[2] === 'txt' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8');
        } catch { return send(res, 404, { error: '找不到這局' }); }
      }
      return send(res, 404, { error: '找不到' });
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && STATIC[p]) return serveStatic(req, res, STATIC[p]);
    send(res, 404, '找不到頁面');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: '伺服器錯誤' });
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`port ${PORT} 已被其他程式使用（可能是主機上的其他人），請用 PORT=其他號碼 啟動`);
  else console.error(e);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  console.log(`對稱棋伺服器：http://${HOST}:${PORT}  資料夾：${DATA}`);
  console.log(`管理密碼：${process.env.ADMIN_TOKEN ? '使用環境變數 ADMIN_TOKEN' : `存在 ${TOKEN_FILE}（只有你能讀）`}`);
});
