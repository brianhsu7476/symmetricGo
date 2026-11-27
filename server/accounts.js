// 帳號、登入、積分與排行榜。資料存在 DATA_DIR（權限 600）：
//   users.json            帳號（密碼以 scrypt 加鹽雜湊，不存明碼）與累積積分
//   sessions.json         登入憑證（90 天有效）
//   points.jsonl          每次得分的明細（只增不改）
//   userindex/<id>.jsonl  每個帳號參與過的對局 id
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SESSION_DAYS = 90;

module.exports = function createAccounts({ DATA, writeAtomic }) {
  const USERS = path.join(DATA, 'users.json');
  const SESSIONS = path.join(DATA, 'sessions.json');
  const POINTS = path.join(DATA, 'points.jsonl');
  const INDEX_DIR = path.join(DATA, 'userindex');
  fs.mkdirSync(INDEX_DIR, { recursive: true, mode: 0o700 });

  const load = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
  const db = load(USERS, { users: {} });
  const sessions = load(SESSIONS, {});
  const saveUsers = () => writeAtomic(USERS, JSON.stringify(db));
  const saveSessions = () => writeAtomic(SESSIONS, JSON.stringify(sessions));

  // 清掉過期的登入
  const now0 = Date.now();
  for (const [t, s] of Object.entries(sessions)) if (now0 - s.t > SESSION_DAYS * 86400e3) delete sessions[t];

  const byName = new Map(Object.values(db.users).map((u) => [u.name.toLowerCase(), u]));
  const hash = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString('hex');

  function cleanName(name) {
    if (typeof name !== 'string') return null;
    const n = name.replace(/[\u0000-\u001f\u007f<>&"'`\\/]/g, '').trim();
    return n.length >= 2 && n.length <= 20 ? n : null;
  }
  const publicUser = (u) => ({ id: u.id, name: u.name, points: Math.round(u.points * 10) / 10, games: u.games, wins: u.wins });

  function newSession(u) {
    const token = crypto.randomBytes(32).toString('base64url');
    sessions[token] = { userId: u.id, t: Date.now() };
    saveSessions();
    return { token, user: publicUser(u) };
  }

  function register(name, password) {
    const n = cleanName(name);
    if (!n) throw Object.assign(new Error('名稱需為 2～20 個字，不能含特殊符號'), { code: 400 });
    if (typeof password !== 'string' || password.length < 6 || password.length > 200)
      throw Object.assign(new Error('密碼至少 6 個字元'), { code: 400 });
    if (byName.has(n.toLowerCase())) throw Object.assign(new Error('這個名稱已經有人使用'), { code: 409 });
    const salt = crypto.randomBytes(16).toString('hex');
    const u = { id: crypto.randomBytes(9).toString('base64url'), name: n, salt, hash: hash(password, salt),
      createdAt: new Date().toISOString(), points: 0, games: 0, wins: 0 };
    db.users[u.id] = u;
    byName.set(n.toLowerCase(), u);
    saveUsers();
    return newSession(u);
  }

  function login(name, password) {
    const u = typeof name === 'string' && byName.get(name.trim().toLowerCase());
    const ok = u && typeof password === 'string' &&
      crypto.timingSafeEqual(Buffer.from(hash(password, u.salt), 'hex'), Buffer.from(u.hash, 'hex'));
    if (!ok) throw Object.assign(new Error('帳號或密碼錯誤'), { code: 401 });
    return newSession(u);
  }

  function tokenOf(req) {
    const a = req.headers.authorization || '';
    return a.startsWith('Bearer ') ? a.slice(7).trim() : '';
  }
  function userFromReq(req) {
    const s = sessions[tokenOf(req)];
    if (!s || Date.now() - s.t > SESSION_DAYS * 86400e3) return null;
    return db.users[s.userId] || null;
  }
  function logout(req) {
    const t = tokenOf(req);
    if (sessions[t]) { delete sessions[t]; saveSessions(); }
  }

  // 記分：delta 可為小數；won = 這局是否獲勝
  function addPoints(userId, delta, won, detail) {
    const u = db.users[userId];
    if (!u) return;
    u.points += delta;
    u.games += 1;
    if (won) u.wins += 1;
    saveUsers();
    fs.appendFileSync(POINTS, JSON.stringify({ t: new Date().toISOString(), userId, name: u.name, delta, won, ...detail }) + '\n');
  }

  function leaderboard(limit = 100) {
    return Object.values(db.users).filter((u) => u.games > 0)
      .sort((a, b) => b.points - a.points || b.wins - a.wins).slice(0, limit).map(publicUser);
  }

  // 對局索引：記下帳號參與過哪些對局
  const indexCache = new Map();
  function gameIds(userId) {
    if (indexCache.has(userId)) return indexCache.get(userId);
    const set = new Set();
    try {
      for (const line of fs.readFileSync(path.join(INDEX_DIR, `${userId}.jsonl`), 'utf8').split('\n'))
        if (line) set.add(line);
    } catch { /* 還沒有對局 */ }
    indexCache.set(userId, set);
    return set;
  }
  function indexGame(userId, gameId) {
    if (!userId || !db.users[userId]) return;
    const set = gameIds(userId);
    if (set.has(gameId)) return;
    set.add(gameId);
    fs.appendFileSync(path.join(INDEX_DIR, `${userId}.jsonl`), gameId + '\n');
  }

  const findByName = (name) => (typeof name === 'string' && byName.get(name.trim().toLowerCase())) || null;

  return { register, login, logout, userFromReq, publicUser, addPoints, leaderboard, indexGame, gameIds, findByName };
};
