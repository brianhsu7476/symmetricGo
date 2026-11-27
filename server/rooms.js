// 連線對戰 / 觀戰：房間存在記憶體中（伺服器重啟後房間消失，但對局紀錄已存檔）。
// 即時更新用 Server-Sent Events（GET /api/rooms/<代碼>/events），動作用 POST。
//
// API：
//   GET  /api/rooms                         大廳：目前的房間列表
//   POST /api/rooms            {name, color}  建立房間（color: black | white | random）→ {code, token, color}
//   POST /api/rooms/<代碼>/join {name, token?} 加入空位；token 正確則回到原本的座位 → {token, color}
//   GET  /api/rooms/<代碼>/events?token=      SSE：推送房間狀態（沒有 token 或 token 不對 = 觀戰）
//   POST /api/rooms/<代碼>/move   {token, ply, move: {r, c, pull}}
//   POST /api/rooms/<代碼>/resign {token}
//   POST /api/rooms/<代碼>/rematch {token}    對局結束後再來一局（交換顏色）
'use strict';

const crypto = require('crypto');

module.exports = function createRooms({ G, send, readBody, replay, storeGame, NAME }) {
  const rooms = new Map();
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
  const seatOf = (room, token) => [1, 2].find((s) => room.seats[s] && sameToken(room.seats[s].token, token)) || 0;

  function newGameId(room) {
    room.gameId = `room-${room.code}-${Date.now().toString(36)}-${room.gameNo}`;
  }

  function publicState(room) {
    const seat = (s) => (room.seats[s] ? { name: room.seats[s].name, online: room.seats[s].conns > 0 } : null);
    let spectators = 0;
    for (const c of room.clients) if (!c.seat) spectators++;
    return {
      code: room.code, gameNo: room.gameNo, seats: { 1: seat(1), 2: seat(2) }, moves: room.moves,
      result: room.result, spectators,
    };
  }

  // 推送房間狀態；you = 這個連線所坐的座位（0 = 觀戰），交換顏色後也會跟著更新
  function broadcast(room) {
    room.updatedAt = Date.now();
    const base = publicState(room);
    for (const c of room.clients) c.res.write(`event: state\ndata: ${JSON.stringify({ ...base, you: c.seat })}\n\n`);
  }

  function save(room, resign) {
    try {
      storeGame({
        id: room.gameId, mode: 'online', moves: room.moves, resign,
        players: { 黑: room.seats[1] && room.seats[1].name, 白: room.seats[2] && room.seats[2].name },
      }, replay(room.moves));
    } catch (e) {
      console.error('儲存連線對局失敗', e);
    }
  }

  async function body(req) {
    try { return JSON.parse(await readBody(req, 16 * 1024)) || {}; } catch { return null; }
  }

  // 房間清理：沒人連線且閒置太久的房間刪除
  setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms) {
      const idle = now - room.updatedAt;
      if (room.clients.size === 0 && (idle > 2 * 3600e3 || (room.moves.length === 0 && idle > 30 * 60e3))) rooms.delete(code);
    }
  }, 5 * 60e3).unref();

  // 每 25 秒送一次心跳，避免連線被中間的代理切斷
  setInterval(() => {
    for (const room of rooms.values()) for (const c of room.clients) c.res.write(': ping\n\n');
  }, 25e3).unref();

  function listRooms(res) {
    const out = [];
    for (const room of rooms.values()) {
      if (!room.seats[1] && !room.seats[2]) continue;
      const st = publicState(room);
      out.push({
        code: room.code, black: st.seats[1] && st.seats[1].name, white: st.seats[2] && st.seats[2].name,
        waiting: !room.seats[1] || !room.seats[2], moves: room.moves.length, result: room.result,
        spectators: st.spectators, updatedAt: room.updatedAt,
      });
    }
    out.sort((a, b) => (a.waiting !== b.waiting ? (a.waiting ? -1 : 1) : b.updatedAt - a.updatedAt));
    send(res, 200, out.slice(0, 100));
  }

  async function create(req, res) {
    const b = await body(req);
    if (!b) return send(res, 400, { error: 'JSON 格式錯誤' });
    if (rooms.size >= MAX_ROOMS) return send(res, 503, { error: '房間數已達上限，請稍後再試' });
    const color = b.color === 'black' ? 1 : b.color === 'white' ? 2 : 1 + crypto.randomInt(2);
    const room = {
      code: newCode(), gameNo: 1, seats: { 1: null, 2: null }, moves: [], result: null,
      clients: new Set(), createdAt: Date.now(), updatedAt: Date.now(),
    };
    const token = newToken();
    room.seats[color] = { token, name: cleanName(b.name), conns: 0 };
    newGameId(room);
    rooms.set(room.code, room);
    send(res, 200, { code: room.code, token, color });
  }

  async function join(req, res, room) {
    const b = await body(req);
    if (!b) return send(res, 400, { error: 'JSON 格式錯誤' });
    const mine = seatOf(room, b.token);
    if (mine) return send(res, 200, { token: b.token, color: mine });
    const free = [1, 2].find((s) => !room.seats[s]);
    if (!free) return send(res, 409, { error: '房間已滿，可以觀戰' });
    const token = newToken();
    room.seats[free] = { token, name: cleanName(b.name), conns: 0 };
    broadcast(room);
    send(res, 200, { token, color: free });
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
      if (seat && room.seats[seat]) room.seats[seat].conns = Math.max(0, room.seats[seat].conns - 1);
      broadcast(room);
    });
  }

  async function move(req, res, room) {
    const b = await body(req);
    if (!b) return send(res, 400, { error: 'JSON 格式錯誤' });
    const seat = seatOf(room, b.token);
    if (!seat) return send(res, 403, { error: '你不是這個房間的棋手' });
    if (room.result) return send(res, 409, { error: '對局已經結束' });
    if (!room.seats[1] || !room.seats[2]) return send(res, 409, { error: '還在等待對手加入' });
    const turn = room.moves.length % 2 === 0 ? 1 : 2;
    if (seat !== turn) return send(res, 409, { error: '還沒輪到你' });
    if (b.ply !== room.moves.length) return send(res, 409, { error: '棋局已更新，請重新整理' });
    const m = b.move;
    // 連線對局的每一手都是人下的（棋手不能使用電腦提示）
    const moves = room.moves.concat([m && { r: m.r, c: m.c, pull: m.pull ? { from: { r: (m.pull.from || {}).r, c: (m.pull.from || {}).c }, to: { r: (m.pull.to || {}).r, c: (m.pull.to || {}).c } } : null, by: 'h' }]);
    let rep;
    try { rep = replay(moves); } catch (e) { return send(res, 400, { error: e.message }); }
    room.moves = moves;
    if (rep.finished) room.result = { winner: seat, reason: 'nomoves' };
    save(room);
    broadcast(room);
    send(res, 200, { ok: true });
  }

  async function resign(req, res, room) {
    const b = await body(req);
    const seat = b && seatOf(room, b.token);
    if (!seat) return send(res, 403, { error: '你不是這個房間的棋手' });
    if (room.result) return send(res, 409, { error: '對局已經結束' });
    if (!room.seats[1] || !room.seats[2]) return send(res, 409, { error: '對局還沒開始' });
    room.result = { winner: G.other(seat), reason: 'resign' };
    save(room, seat);
    broadcast(room);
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
    room.gameNo++;
    newGameId(room);
    broadcast(room);
    send(res, 200, { ok: true, color: G.other(seat) });
  }

  async function handle(req, res, p, url) {
    if (p === '/api/rooms') {
      if (req.method === 'GET') return listRooms(res);
      if (req.method === 'POST') return create(req, res);
      return send(res, 405, { error: '不支援的方法' });
    }
    const m = p.match(/^\/api\/rooms\/([A-Z0-9]{5})\/(join|events|move|resign|rematch)$/);
    if (!m) return send(res, 404, { error: '找不到' });
    const room = rooms.get(m[1]);
    if (!room) return send(res, 404, { error: '找不到這個房間（可能已過期）' });
    const action = m[2];
    if (action === 'events') return req.method === 'GET' ? events(req, res, room, url) : send(res, 405, { error: '不支援的方法' });
    if (req.method !== 'POST') return send(res, 405, { error: '不支援的方法' });
    if (action === 'join') return join(req, res, room);
    if (action === 'move') return move(req, res, room);
    if (action === 'resign') return resign(req, res, room);
    return rematch(req, res, room);
  }

  return { handle };
};
