// 連線對戰 / 對電腦計分局 / 觀戰。
// 房間存在記憶體中，並隨時寫入 DATA_DIR/rooms.json；伺服器重啟後會還原所有房間（含已結束的），
// 棋手的連線會自動重新接上、座位不變。限時對局在伺服器停機期間不扣時間。
// 即時更新用 Server-Sent Events（GET /api/rooms/<代碼>/events），動作用 POST。
//
// API（以 Authorization: Bearer <登入憑證> 識別帳號；未登入也能下，但不計分）：
//   GET  /api/rooms                          大廳：目前的房間列表
//   POST /api/rooms   {name, color, opponent, level, options}
//        color: black | white | random；opponent: human | ai；level（對電腦）: 0 | 8 | 24
//        options: { undo, showX, axes, eval: all | spectators | none, clock: { total 秒, inc 秒 } | null }
//        → {code, token, color}
//   POST /api/rooms/<代碼>/join   {name, token?}   加入空位；token 正確則回到原本的座位
//   GET  /api/rooms/<代碼>/events?token=         SSE（沒有 token 或 token 不對 = 觀戰）
//   POST /api/rooms/<代碼>/move     {token, ply, move: {r, c, pull}}
//   POST /api/rooms/<代碼>/undo     {token}           悔棋（對電腦立即生效；對人需對手同意）
//   POST /api/rooms/<代碼>/undo-reply {token, accept}
//   POST /api/rooms/<代碼>/resign   {token}
//   POST /api/rooms/<代碼>/rematch  {token}           對局結束後再來一局（交換顏色）
'use strict';

const crypto = require('crypto');

// 計分表：[贏, 輸] 的基本分，實得 = 基本分 × 準確度（0～1）
const SCORE = {
  ai: { 24: [20, 10], 8: [12, 6], 0: [4, 2] }, // 電腦強度：強 / 標準 / 快速
  human: [20, 10],
  undoFactor: 0.5, // 開放悔棋的房間分數減半
  minMoves: 10, // 少於這個手數就結束（例如開局就認輸）不計分，避免開分身洗分
};
const LEVEL_NAME = { 0: '快速', 8: '標準', 24: '強' };

module.exports = function createRooms({ G, send, readBody, replay, storeGame, patchGame, readGame, NAME, accounts, engine,
  roomsFile, writeAtomic, fs }) {
  const rooms = new Map();

  // ---------- 保存與還原房間 ----------
  const KEEP = ['code', 'gameNo', 'gameId', 'kind', 'level', 'options', 'moves', 'result', 'undoReq', 'scores', 'scoresNote',
    'clock', 'createdAt', 'updatedAt'];
  function serialize(room) {
    const o = {};
    for (const k of KEEP) o[k] = room[k];
    o.seats = {};
    for (const s of [1, 2]) {
      const x = room.seats[s];
      o.seats[s] = x ? { token: x.token, name: x.name, userId: x.userId || null, ai: !!x.ai } : null;
    }
    if (o.clock && o.clock.turnStart !== null && !room.result) {
      // 存「此刻的剩餘時間」，還原時從那時重新開始計
      const t = room.moves.length % 2 === 0 ? 1 : 2;
      o.clock = { remain: { ...o.clock.remain, [t]: o.clock.remain[t] - (Date.now() - o.clock.turnStart) }, turnStart: 0 };
    }
    return o;
  }
  let persistTimer = null;
  function saveNow() {
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    try { writeAtomic(roomsFile, JSON.stringify([...rooms.values()].map(serialize))); } catch (e) { console.error('保存房間失敗', e); }
  }
  const persist = () => { if (!persistTimer) persistTimer = setTimeout(saveNow, 500); };
  const MAX_ROOMS = 500;
  const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 去掉容易混淆的 I O L 0 1

  const newCode = () => {
    for (;;) {
      let c = '';
      for (const b of crypto.randomBytes(5)) c += CODE_CHARS[b % CODE_CHARS.length];
      if (!rooms.has(c)) return c;
    }
  };
  const newToken = () => crypto.randomBytes(18).toString('base64url');
  const cleanName = (x) => (typeof x === 'string' ? x.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 20) : '') || '匿名';
  const sameToken = (a, b) => {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const x = Buffer.from(a), y = Buffer.from(b);
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  };
  const seatOf = (room, token) => [1, 2].find((s) => room.seats[s] && !room.seats[s].ai && sameToken(room.seats[s].token, token)) || 0;
  const turnOf = (room) => (room.moves.length % 2 === 0 ? 1 : 2);
  const moverOf = (i) => (i % 2 === 0 ? 1 : 2); // 第 i 手（0 起算）是誰下的
  const bothSeated = (room) => !!(room.seats[1] && room.seats[2]);

  function parseOptions(o) {
    o = o && typeof o === 'object' ? o : {};
    let clock = null;
    if (o.clock && typeof o.clock === 'object') {
      const total = Math.round(+o.clock.total), inc = Math.round(+o.clock.inc || 0);
      if (total >= 30 && total <= 7200 && inc >= 0 && inc <= 600) clock = { total, inc };
    }
    return {
      undo: o.undo === true,
      showX: o.showX === true,
      axes: o.axes === true,
      eval: ['all', 'spectators', 'none'].includes(o.eval) ? o.eval : 'spectators',
      clock,
    };
  }

  function newGameId(room) {
    room.gameId = `room-${room.code}-${Date.now().toString(36)}-${room.gameNo}`;
  }

  // ---------- 計時 ----------
  function resetClock(room) {
    if (room.timer) clearTimeout(room.timer);
    room.timer = null;
    const c = room.options.clock;
    room.clock = c ? { remain: { 1: c.total * 1000, 2: c.total * 1000 }, turnStart: null } : null;
  }
  // 雙方都入座後開始計時
  function startClock(room) {
    if (!room.clock || room.result || !bothSeated(room)) return;
    if (room.clock.turnStart === null) room.clock.turnStart = Date.now();
    scheduleTimeout(room);
  }
  function remaining(room, seat) {
    const c = room.clock;
    if (!c) return null;
    let r = c.remain[seat];
    if (c.turnStart !== null && !room.result && turnOf(room) === seat) r -= Date.now() - c.turnStart;
    return r;
  }
  function scheduleTimeout(room) {
    if (room.timer) clearTimeout(room.timer);
    room.timer = null;
    if (!room.clock || room.clock.turnStart === null || room.result) return;
    const seat = turnOf(room), gameNo = room.gameNo, ply = room.moves.length;
    room.timer = setTimeout(() => {
      if (room.gameNo !== gameNo || room.moves.length !== ply || room.result) return;
      if (remaining(room, seat) <= 0) {
        room.clock.remain[seat] = 0;
        endGame(room, { winner: G.other(seat), reason: 'timeout' });
      } else scheduleTimeout(room);
    }, Math.max(0, remaining(room, seat)) + 30);
  }
  // 一手下完後扣掉用掉的時間並加秒（不超過總時間）；超時回傳 false
  function chargeClock(room, seat) {
    const c = room.clock;
    if (!c || c.turnStart === null) return true;
    const left = remaining(room, seat);
    if (left <= 0) return false;
    c.remain[seat] = Math.min(room.options.clock.total * 1000, left + room.options.clock.inc * 1000);
    c.turnStart = Date.now();
    return true;
  }

  // ---------- 狀態推送 ----------
  function publicState(room) {
    const seat = (s) => {
      const x = room.seats[s];
      return x ? { name: x.name, online: x.ai || x.conns > 0, ai: !!x.ai, registered: !!x.userId } : null;
    };
    let spectators = 0;
    for (const c of room.clients) if (!c.seat) spectators++;
    return {
      code: room.code, gameNo: room.gameNo, kind: room.kind, level: room.level, options: room.options,
      seats: { 1: seat(1), 2: seat(2) }, moves: room.moves, result: room.result, spectators,
      clock: room.clock ? { remain: { 1: remaining(room, 1), 2: remaining(room, 2) },
        running: room.clock.turnStart !== null && !room.result ? turnOf(room) : null } : null,
      undoReq: room.undoReq, scores: room.scores, scoresNote: room.scoresNote || null,
    };
  }
  // you = 這個連線所坐的座位（0 = 觀戰），交換顏色後也會跟著更新
  function broadcast(room) {
    room.updatedAt = Date.now();
    persist();
    const base = publicState(room);
    for (const c of room.clients) c.res.write(`event: state\ndata: ${JSON.stringify({ ...base, you: c.seat })}\n\n`);
  }

  // ---------- 存檔與計分 ----------
  function save(room) {
    try {
      const users = {}, players = {};
      for (const s of [1, 2]) {
        const x = room.seats[s];
        players[NAME[s]] = x ? x.name : null;
        users[NAME[s]] = x && x.userId ? { id: x.userId, name: x.name } : null;
      }
      storeGame({
        id: room.gameId, mode: room.kind === 'ai' ? 'online-ai' : 'online', moves: room.moves,
        level: room.kind === 'ai' ? room.level : null, result: room.result, players, users,
        options: room.options, room: room.code,
      }, replay(room.moves));
      for (const s of [1, 2]) if (room.seats[s] && room.seats[s].userId) accounts.indexGame(room.seats[s].userId, room.gameId);
    } catch (e) {
      console.error('儲存連線對局失敗', e);
    }
  }

  async function score(room) {
    const { gameId, gameNo } = room;
    const moves = room.moves.slice(), result = room.result;
    const seats = { 1: room.seats[1], 2: room.seats[2] }; // 分析期間可能按了再來一局，先記下
    let acc;
    try { acc = (await engine.analyze(moves, 16)).accuracy; } catch (e) {
      console.error('賽後分析失敗', e.message);
      return;
    }
    const scores = {}, rated = { accuracy: {}, points: {} };
    for (const s of [1, 2]) {
      const seat = seats[s];
      const a = acc[s] == null ? 0 : acc[s];
      scores[s] = { accuracy: acc[s] == null ? null : Math.round(acc[s] * 10) / 10, points: null };
      rated.accuracy[NAME[s]] = scores[s].accuracy;
      if (!seat || seat.ai || !seat.userId) continue;
      if (moves.length < SCORE.minMoves) continue;
      const other = seats[G.other(s)];
      if (room.kind === 'human' && (!other || other.userId === seat.userId)) continue; // 自己對自己不計分
      const won = result.winner === s;
      const base = room.kind === 'ai' ? SCORE.ai[room.level] : SCORE.human;
      const pts = Math.round(base[won ? 0 : 1] * (room.options.undo ? SCORE.undoFactor : 1) * (a / 100) * 10) / 10;
      scores[s].points = pts;
      rated.points[NAME[s]] = pts;
      accounts.addPoints(seat.userId, pts, won, { gameId, kind: room.kind, level: room.level, undo: room.options.undo, accuracy: a });
    }
    patchGame(gameId, { rated: { ...rated, kind: room.kind, level: room.level, undo: room.options.undo,
      unrated: moves.length < SCORE.minMoves ? `少於 ${SCORE.minMoves} 手，不計分` : undefined } });
    room.scoresNote = moves.length < SCORE.minMoves ? `少於 ${SCORE.minMoves} 手，不計分` : null;
    if (room.gameNo === gameNo) { room.scores = scores; broadcast(room); }
  }

  function endGame(room, result) {
    if (room.result) return;
    room.result = result;
    room.undoReq = null;
    if (room.timer) clearTimeout(room.timer);
    room.timer = null;
    save(room);
    broadcast(room);
    score(room);
  }

  // ---------- 下棋 ----------
  // 套用一手（已確認輪到 seat）。回傳錯誤訊息或 null。
  function applyMove(room, seat, m, by) {
    const moves = room.moves.concat([{ r: m.r, c: m.c, pull: m.pull ? {
      from: { r: (m.pull.from || {}).r, c: (m.pull.from || {}).c }, to: { r: (m.pull.to || {}).r, c: (m.pull.to || {}).c },
    } : null, ...by }]);
    let rep;
    try { rep = replay(moves); } catch (e) { return e.message; }
    if (!chargeClock(room, seat)) {
      room.clock.remain[seat] = 0;
      endGame(room, { winner: G.other(seat), reason: 'timeout' });
      return '時間到了';
    }
    room.moves = moves;
    room.undoReq = null;
    if (rep.finished) { endGame(room, { winner: seat, reason: 'nomoves' }); return null; }
    save(room);
    scheduleTimeout(room);
    broadcast(room);
    maybeAiMove(room);
    return null;
  }

  function boardOf(room) {
    let b = G.newBoard(), p = 1;
    for (const m of room.moves) { b = G.applyMove(b, m.r, m.c, p, { pull: m.pull }); p = 3 - p; }
    return b;
  }

  function maybeAiMove(room) {
    const t = turnOf(room);
    if (room.result || !room.seats[t] || !room.seats[t].ai) return;
    const gameNo = room.gameNo, ply = room.moves.length;
    setTimeout(async () => {
      if (room.gameNo !== gameNo || room.moves.length !== ply || room.result) return;
      let mv;
      try { mv = await engine.chooseMove(boardOf(room), t, room.level); } catch (e) {
        console.error('電腦下棋失敗', e.message);
        return;
      }
      if (room.gameNo !== gameNo || room.moves.length !== ply || room.result) return;
      if (!mv) { endGame(room, { winner: G.other(t), reason: 'nomoves' }); return; }
      const err = applyMove(room, t, mv, { by: 'ai', k2: room.level });
      if (err) console.error('電腦的著法被拒絕：', err);
    }, 350);
  }

  // 退回到 seat 上一次下棋之前（seat 最近的一手與之後的棋步都撤銷）
  function undoTo(room, seat) {
    let i = room.moves.length - 1;
    while (i >= 0 && moverOf(i) !== seat) i--;
    if (i < 0) return false;
    room.moves = room.moves.slice(0, i);
    room.undoReq = null;
    if (room.clock && room.clock.turnStart !== null) room.clock.turnStart = Date.now();
    save(room);
    scheduleTimeout(room);
    broadcast(room);
    maybeAiMove(room);
    return true;
  }

  async function body(req) {
    try { return JSON.parse(await readBody(req, 16 * 1024)) || {}; } catch { return null; }
  }

  // 房間清理：沒人連線且閒置太久的房間刪除
  setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms) {
      const idle = now - room.updatedAt;
      if (room.clients.size === 0 && (idle > 2 * 3600e3 || (room.moves.length === 0 && idle > 30 * 60e3))) {
        if (room.timer) clearTimeout(room.timer);
        rooms.delete(code);
        persist();
      }
    }
  }, 5 * 60e3).unref();

  // 每 25 秒送一次心跳，避免連線被中間的代理切斷
  setInterval(() => {
    for (const room of rooms.values()) for (const c of room.clients) c.res.write(': ping\n\n');
  }, 25e3).unref();

  // ---------- API ----------
  function listRooms(res) {
    const out = [];
    for (const room of rooms.values()) {
      const st = publicState(room);
      if (![1, 2].some((s) => room.seats[s] && !room.seats[s].ai)) continue;
      out.push({
        code: room.code, kind: room.kind, level: room.level, options: room.options,
        black: st.seats[1] && st.seats[1].name, white: st.seats[2] && st.seats[2].name,
        waiting: !bothSeated(room), moves: room.moves.length, result: room.result,
        spectators: st.spectators, updatedAt: room.updatedAt,
      });
    }
    out.sort((a, b) => (a.waiting !== b.waiting ? (a.waiting ? -1 : 1) : b.updatedAt - a.updatedAt));
    send(res, 200, out.slice(0, 100));
  }

  function seatFor(req, name) {
    const u = accounts.userFromReq(req);
    return { token: newToken(), name: u ? u.name : cleanName(name), userId: u ? u.id : null, conns: 0 };
  }

  async function create(req, res) {
    const b = await body(req);
    if (!b) return send(res, 400, { error: 'JSON 格式錯誤' });
    if (rooms.size >= MAX_ROOMS) return send(res, 503, { error: '房間數已達上限，請稍後再試' });
    const kind = b.opponent === 'ai' ? 'ai' : 'human';
    const level = kind === 'ai' ? (LEVEL_NAME[b.level] !== undefined ? +b.level : 8) : null;
    if (kind === 'ai' && !engine.isReady()) return send(res, 503, { error: '電腦棋手目前無法使用' });
    const color = b.color === 'black' ? 1 : b.color === 'white' ? 2 : 1 + crypto.randomInt(2);
    const room = {
      code: newCode(), gameNo: 1, kind, level, options: parseOptions(b.options), seats: { 1: null, 2: null },
      moves: [], result: null, undoReq: null, scores: null, clients: new Set(),
      createdAt: Date.now(), updatedAt: Date.now(),
    };
    const seat = seatFor(req, b.name);
    room.seats[color] = seat;
    if (kind === 'ai') room.seats[G.other(color)] = { ai: true, name: `電腦（${LEVEL_NAME[level]}）`, conns: 0 };
    newGameId(room);
    resetClock(room);
    rooms.set(room.code, room);
    if (kind === 'ai') { startClock(room); maybeAiMove(room); }
    send(res, 200, { code: room.code, token: seat.token, color });
  }

  async function join(req, res, room) {
    const b = await body(req);
    if (!b) return send(res, 400, { error: 'JSON 格式錯誤' });
    const mine = seatOf(room, b.token);
    if (mine) return send(res, 200, { token: b.token, color: mine });
    const free = [1, 2].find((s) => !room.seats[s]);
    if (!free) return send(res, 409, { error: '房間已滿，可以觀戰' });
    const seat = seatFor(req, b.name);
    room.seats[free] = seat;
    startClock(room);
    save(room);
    broadcast(room);
    send(res, 200, { token: seat.token, color: free });
  }

  function events(req, res, room, url) {
    const seat = seatOf(room, url.searchParams.get('token'));
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    const client = { res, seat };
    room.clients.add(client);
    if (seat) room.seats[seat].conns++;
    broadcast(room);
    res.on('close', () => {
      room.clients.delete(client);
      const s = client.seat; // 交換顏色後座位可能已改變
      if (s && room.seats[s] && !room.seats[s].ai) room.seats[s].conns = Math.max(0, room.seats[s].conns - 1);
      broadcast(room);
    });
  }

  async function move(req, res, room) {
    const b = await body(req);
    if (!b) return send(res, 400, { error: 'JSON 格式錯誤' });
    const seat = seatOf(room, b.token);
    if (!seat) return send(res, 403, { error: '你不是這個房間的棋手' });
    if (room.result) return send(res, 409, { error: '對局已經結束' });
    if (!bothSeated(room)) return send(res, 409, { error: '還在等待對手加入' });
    if (seat !== turnOf(room)) return send(res, 409, { error: '還沒輪到你' });
    if (b.ply !== room.moves.length) return send(res, 409, { error: '棋局已更新，請重新整理' });
    if (!b.move || typeof b.move !== 'object') return send(res, 400, { error: '缺少棋步' });
    const err = applyMove(room, seat, b.move, { by: 'h' });
    if (err) return send(res, err === '時間到了' ? 409 : 400, { error: err });
    send(res, 200, { ok: true });
  }

  async function undo(req, res, room) {
    const b = await body(req);
    const seat = b && seatOf(room, b.token);
    if (!seat) return send(res, 403, { error: '你不是這個房間的棋手' });
    if (!room.options.undo) return send(res, 403, { error: '這個房間不開放悔棋' });
    if (room.result) return send(res, 409, { error: '對局已經結束' });
    if (!room.moves.some((_, i) => moverOf(i) === seat)) return send(res, 409, { error: '你還沒下過棋' });
    if (room.kind === 'ai') { undoTo(room, seat); return send(res, 200, { ok: true }); }
    if (room.undoReq) return send(res, 409, { error: '已經有一個悔棋請求' });
    room.undoReq = { from: seat, ply: room.moves.length };
    broadcast(room);
    send(res, 200, { ok: true, pending: true });
  }

  async function undoReply(req, res, room) {
    const b = await body(req);
    const seat = b && seatOf(room, b.token);
    if (!seat) return send(res, 403, { error: '你不是這個房間的棋手' });
    const rq = room.undoReq;
    if (!rq || rq.from === seat) return send(res, 409, { error: '沒有需要回應的悔棋請求' });
    if (rq.ply !== room.moves.length || room.result) { room.undoReq = null; broadcast(room); return send(res, 409, { error: '請求已失效' }); }
    if (b.accept === true) undoTo(room, rq.from);
    else { room.undoReq = null; broadcast(room); }
    send(res, 200, { ok: true });
  }

  async function resign(req, res, room) {
    const b = await body(req);
    const seat = b && seatOf(room, b.token);
    if (!seat) return send(res, 403, { error: '你不是這個房間的棋手' });
    if (room.result) return send(res, 409, { error: '對局已經結束' });
    if (!bothSeated(room)) return send(res, 409, { error: '對局還沒開始' });
    endGame(room, { winner: G.other(seat), reason: 'resign' });
    send(res, 200, { ok: true });
  }

  async function rematch(req, res, room) {
    const b = await body(req);
    const seat = b && seatOf(room, b.token);
    if (!seat) return send(res, 403, { error: '你不是這個房間的棋手' });
    if (!room.result) return send(res, 409, { error: '對局還沒結束' });
    room.seats = { 1: room.seats[2], 2: room.seats[1] }; // 交換顏色
    for (const c of room.clients) if (c.seat) c.seat = G.other(c.seat);
    room.moves = [];
    room.result = null;
    room.undoReq = null;
    room.scores = null;
    room.scoresNote = null;
    room.gameNo++;
    newGameId(room);
    resetClock(room);
    startClock(room);
    broadcast(room);
    maybeAiMove(room);
    send(res, 200, { ok: true, color: G.other(seat) });
  }

  async function handle(req, res, p, url) {
    if (p === '/api/rooms') {
      if (req.method === 'GET') return listRooms(res);
      if (req.method === 'POST') return create(req, res);
      return send(res, 405, { error: '不支援的方法' });
    }
    const m = p.match(/^\/api\/rooms\/([A-Z0-9]{5})\/(join|events|move|undo|undo-reply|resign|rematch)$/);
    if (!m) return send(res, 404, { error: '找不到' });
    const room = rooms.get(m[1]);
    if (!room) return send(res, 404, { error: '找不到這個房間（可能已過期）' });
    const action = m[2];
    if (action === 'events') return req.method === 'GET' ? events(req, res, room, url) : send(res, 405, { error: '不支援的方法' });
    if (req.method !== 'POST') return send(res, 405, { error: '不支援的方法' });
    return ({ join, move, undo, 'undo-reply': undoReply, resign, rematch })[action](req, res, room);
  }

  // 啟動時還原上次的房間
  function restore() {
    let list = [];
    try { list = JSON.parse(fs.readFileSync(roomsFile, 'utf8')); } catch { return; }
    for (const o of list) {
      const room = { ...o, clients: new Set(), timer: null, seats: { 1: null, 2: null } };
      for (const s of [1, 2]) if (o.seats[s]) room.seats[s] = { ...o.seats[s], conns: 0 };
      if (room.clock && room.clock.turnStart !== null) room.clock.turnStart = room.result ? null : Date.now();
      room.updatedAt = Date.now(); // 給棋手時間重新連上
      rooms.set(room.code, room);
    }
    for (const room of rooms.values()) {
      if (room.result && !room.scores) {
        // 結束後還沒算完分就重啟了：確認沒算過才補算，避免重複加分
        const g = readGame(room.gameId);
        if (!(g && g.rated)) score(room);
      }
      startClock(room);
      maybeAiMove(room);
    }
    console.log(`已還原 ${rooms.size} 個房間`);
  }
  restore();

  return { handle, saveNow, count: () => rooms.size };
};
module.exports.SCORE = SCORE;
