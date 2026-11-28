const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const webpush = require('web-push');
const { Pool } = require('pg');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'secret-base-change-me-in-production';
const DATABASE_URL = process.env.DATABASE_URL || '';
if (process.env.RENDER && (!DATABASE_URL || !process.env.JWT_SECRET)) {
  throw new Error('Render 必須設定 DATABASE_URL 和 JWT_SECRET');
}
const DATA_DIR = path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'db.json');
const VAPID_PATH = path.join(DATA_DIR, 'vapid.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

function generatePairingCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 6 }, () => chars[crypto.randomInt(chars.length)]).join('');
  } while (db.bases.some(base => base.inviteCode === code));
  return code;
}

// ---------------------------------------------------------
// 1. VAPID KEYS FOR CLOSED-TAB WEB PUSH NOTIFICATIONS
// ---------------------------------------------------------
function loadOrCreateVapidKeys() {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  }
  if (fs.existsSync(VAPID_PATH)) return JSON.parse(fs.readFileSync(VAPID_PATH, 'utf8'));
  const keys = webpush.generateVAPIDKeys();
  fs.writeFileSync(VAPID_PATH, JSON.stringify(keys, null, 2));
  return keys;
}

let vapidKeys = loadOrCreateVapidKeys();
webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@secretbase.local', vapidKeys.publicKey, vapidKeys.privateKey);

// ---------------------------------------------------------
// 2. PERSISTENT STORE (SUPABASE POSTGRESQL + LOCAL FALLBACK)
// ---------------------------------------------------------
let pgPool = null;
if (DATABASE_URL) {
  pgPool = new Pool({
    connectionString: DATABASE_URL,
    ssl: DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false }
  });
}

function createInitialDb() {
  const defaultHash = bcrypt.hashSync('1234', 10);
  return {
    users: [
      {
        handle: '@ayu_photo', name: '阿宇', avatar: '🧑‍🎨', bio: '白天拍花拍鳥、晚上躲帳篷開語音防怪物',
        passwordHash: defaultHash, lastSeen: new Date().toISOString(),
        friends: [{ handle: '@xiaoqing', name: '小晴', avatar: '🌷', tag: '攝影旅伴' }]
      },
      {
        handle: '@xiaoqing', name: '小晴', avatar: '🌷', bio: '咖啡廳口袋名單收集狂',
        passwordHash: defaultHash, lastSeen: new Date().toISOString(),
        friends: [{ handle: '@ayu_photo', name: '阿宇', avatar: '🧑‍🎨', tag: '週末小窩夥伴' }]
      }
    ],
    bases: [
      {
        id: 'base-couple', name: '週末小窩', icon: '⛺', type: '雙人基地',
        ownerHandle: '@ayu_photo', inviteCode: 'W8K2P9',
        memberHandles: ['@ayu_photo', '@xiaoqing'], members: ['阿宇', '小晴'], memberStatus: {},
        tools: ['calendar', 'map', 'ledger', 'poll', 'focus'],
        deskNote: { author: '小晴', text: '歡迎來到雲端同步的週末小窩！' },
        stickies: [], album: [], notifications: [], chats: [],
        calendarPolls: [], calendarEvents: [], places: [], expenses: [], polls: [], files: [], gear: [],
        whiteboard: { cards: [], strokes: [] }
      }
    ],
    friendRequests: [],
    baseInvites: [],
    pushSubscriptions: {}
  };
}

let db = createInitialDb();

async function initStore() {
  if (pgPool) {
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS secret_base_store (
        id TEXT PRIMARY KEY,
        payload JSONB NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    const res = await pgPool.query("SELECT payload FROM secret_base_store WHERE id = 'main'");
    if (res.rows.length > 0 && res.rows[0].payload) {
      db = res.rows[0].payload;
      console.log('☁️ 已從 Supabase 雲端資料庫載入所有帳號與基地資料');
    } else {
      db = createInitialDb();
      await pgPool.query(
        "INSERT INTO secret_base_store (id, payload) VALUES ('main', $1::jsonb)",
        [JSON.stringify(db)]
      );
      console.log('☁️ 已在 Supabase 建立初始資料表');
    }
  } else if (fs.existsSync(DB_PATH)) {
    db = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
    console.log('💾 使用本機 data/db.json 模式（設定 DATABASE_URL 即可切換為 Supabase 永久保存）');
  } else {
    fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
  }

  if (!Array.isArray(db.friendRequests)) db.friendRequests = [];
  if (!Array.isArray(db.baseInvites)) db.baseInvites = [];
  db.pushSubscriptions ||= {};
  const missingCodes = db.bases.filter(base => !base.inviteCode);
  for (const base of missingCodes) base.inviteCode = generatePairingCode();
  let saveNeeded = missingCodes.length > 0;
  if (pgPool && !(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY)) {
    if (!db.vapidKeys) {
      db.vapidKeys = vapidKeys;
      saveNeeded = true;
    }
    vapidKeys = db.vapidKeys;
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@secretbase.local', vapidKeys.publicKey, vapidKeys.privateKey);
  }
  if (saveNeeded) await saveDb(db);
}

let saveQueue = Promise.resolve();
function saveDb(currentDb) {
  if (pgPool) {
    const snap = JSON.stringify(currentDb);
    const write = saveQueue
      .then(() => pgPool.query(
        "INSERT INTO secret_base_store (id, payload, updated_at) VALUES ('main', $1::jsonb, NOW()) ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()",
        [snap]
      ));
    saveQueue = write.catch(err => console.error('Supabase 寫入失敗:', err.message));
    return write;
  } else {
    fs.writeFileSync(DB_PATH, JSON.stringify(currentDb, null, 2));
  }
}

const onlineSockets = new Map();
function isHandleOnline(handle) {
  const set = onlineSockets.get(handle);
  return Boolean(set && set.size > 0);
}
function getOnlineHandleList() {
  return Array.from(onlineSockets.entries()).filter(([, s]) => s.size > 0).map(([h]) => h);
}

// ---------------------------------------------------------
// 3. EXPRESS + SOCKET.IO SERVER
// ---------------------------------------------------------
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(cors());
app.use(express.json({ limit: '8mb' }));

// Protect data/ and support both public/ folder or flat root uploads
app.use('/data', (req, res) => res.status(403).end());
const staticDir = fs.existsSync(path.join(__dirname, 'public', 'index.html'))
  ? path.join(__dirname, 'public')
  : __dirname;
app.use(express.static(staticDir));

function persist(handler) {
  return (req, res, next) => handler(req, res).catch(next);
}

function normalizeHandle(raw = '') {
  const clean = String(raw).normalize('NFKC').trim().toLowerCase().replace(/\s+/g, '');
  return clean ? (clean.startsWith('@') ? clean : '@' + clean) : '';
}

const sessionCookie = { httpOnly: true, sameSite: 'lax', secure: Boolean(process.env.RENDER), path: '/' };
function setSession(res, token) {
  res.cookie('sb_session', token, { ...sessionCookie, maxAge: 30 * 86400000 });
}
app.post('/api/auth/logout', (req, res) => res.clearCookie('sb_session', sessionCookie).sendStatus(204));

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const cookie = /(?:^|;\s*)sb_session=([^;]+)/.exec(req.headers.cookie || '');
  const token = header.startsWith('Bearer ') ? header.slice(7) : cookie?.[1];
  if (!token) return res.status(401).json({ error: '未登入' });
  try { req.user = jwt.verify(token, JWT_SECRET); req.sessionToken = token; next(); }
  catch (e) { res.status(401).json({ error: '登入憑證已過期' }); }
}

function enrichFriends(friends = []) {
  return friends.map(f => {
    const acc = db.users.find(u => u.handle === f.handle);
    return {
      handle: f.handle,
      name: (acc && acc.name) || f.name,
      avatar: (acc && acc.avatar) || f.avatar || '🙂',
      tag: f.tag || '好友',
      online: isHandleOnline(f.handle),
      lastSeen: (acc && acc.lastSeen) || null
    };
  });
}

async function sendPushToHandle(handle, title, body) {
  const subs = db.pushSubscriptions[handle] || [];
  const payload = JSON.stringify({ title, body, url: './' });
  const expired = new Set();
  for (const sub of subs) {
    try { await webpush.sendNotification(sub, payload, { TTL: 3600, timeout: 8000 }); }
    catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) expired.add(sub);
      else console.error('推播服務回應:', err.statusCode || err.code || 'unknown');
    }
  }
  if (expired.size) {
    db.pushSubscriptions[handle] = (db.pushSubscriptions[handle] || []).filter(sub => !expired.has(sub));
    await saveDb(db);
  }
}

async function notifyBaseMembers(base, actorHandle, title, body) {
  const targets = (base.memberHandles || []).filter(h => h !== actorHandle);
  await Promise.all(targets.map(handle => sendPushToHandle(handle, title, body)));
}

function publicBase(base) {
  return {
    ...base,
    memberProfiles: (base.memberHandles || []).flatMap(handle => {
      const user = db.users.find(account => account.handle === handle);
      return user ? [{ handle, name: user.name, avatar: user.avatar, online: isHandleOnline(handle) }] : [];
    })
  };
}

function publishBase(base) {
  for (const handle of base.memberHandles || []) {
    io.to('account:' + handle).emit('base:updated', publicBase(base));
  }
}

function getUserStatePayload(handle) {
  const user = db.users.find(u => u.handle === handle);
  if (!user) return null;
  const bases = db.bases.filter(b => (b.memberHandles || []).includes(handle));
  const incomingFriendRequests = db.friendRequests.filter(r => r.toHandle === handle);
  const outgoingFriendRequests = db.friendRequests.filter(r => r.fromHandle === handle);
  const myOwnedBaseIds = bases.filter(b => (b.ownerHandle || b.memberHandles[0]) === handle).map(b => b.id);
  const incomingBaseInvites = db.baseInvites.filter(inv =>
    (inv.type === 'invite' && inv.toHandle === handle) ||
    (inv.type === 'join_request' && myOwnedBaseIds.includes(inv.baseId))
  );
  return {
    user: { handle: user.handle, name: user.name, avatar: user.avatar, bio: user.bio, friends: enrichFriends(user.friends) },
    bases: bases.map(publicBase),
    incomingFriendRequests,
    outgoingFriendRequests,
    incomingBaseInvites
  };
}

// ---------------------------------------------------------
// 4. AUTH ENDPOINTS
// ---------------------------------------------------------
app.post('/api/auth/register', persist(async (req, res) => {
  const name = String(req.body.name || '').trim();
  const handle = normalizeHandle(req.body.handle);
  const password = String(req.body.password || '');
  const avatar = String(req.body.avatar || '🧑‍🎨');
  if (!name || !handle || password.length < 4) return res.status(400).json({ error: '請填寫暱稱、帳號 ID 與至少 4 碼密碼' });
  if (db.users.some(u => u.handle === handle)) return res.status(409).json({ error: '此帳號 ID 已被註冊' });

  const passwordHash = await bcrypt.hash(password, 10);
  if (db.users.some(u => u.handle === handle)) return res.status(409).json({ error: '此帳號 ID 已被註冊' });
  db.users.push({ handle, name, avatar, bio: '剛搭好帳篷的新住戶', passwordHash, lastSeen: new Date().toISOString(), friends: [] });
  db.bases.push({
    id: 'base-' + crypto.randomUUID(), name: `${name} 的小帳篷`, icon: '⛺', type: '私人基地（僅自己）',
    ownerHandle: handle, inviteCode: generatePairingCode(),
    memberHandles: [handle], members: [name], memberStatus: {},
    tools: ['calendar', 'map', 'focus', 'poll', 'ledger'],
    deskNote: { author: name, text: '歡迎來到你的秘密基地！' },
    stickies: [], album: [], notifications: [], chats: [],
    calendarPolls: [], calendarEvents: [], places: [], expenses: [], polls: [], files: [], gear: [],
    whiteboard: { cards: [], strokes: [] }
  });
  await saveDb(db);
  const token = jwt.sign({ handle, name }, JWT_SECRET, { expiresIn: '30d' });
  setSession(res, token);
  res.json(Object.assign({ token }, getUserStatePayload(handle)));
}));

app.post('/api/auth/login', persist(async (req, res) => {
  const handle = normalizeHandle(req.body.handle);
  const password = String(req.body.password || '');
  const user = db.users.find(u => u.handle === handle);
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) return res.status(401).json({ error: '帳號或密碼錯誤' });
  user.lastSeen = new Date().toISOString();
  await saveDb(db);
  const token = jwt.sign({ handle: user.handle, name: user.name }, JWT_SECRET, { expiresIn: '30d' });
  setSession(res, token);
  res.json(Object.assign({ token }, getUserStatePayload(user.handle)));
}));

app.patch('/api/profile', authMiddleware, persist(async (req, res) => {
  const user = db.users.find(account => account.handle === req.user.handle);
  if (!user) return res.status(401).json({ error: '請重新登入' });
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : user.name;
  const avatar = typeof req.body.avatar === 'string' ? req.body.avatar : user.avatar;
  if (!name || name.length > 40 || !avatar || avatar.length > 24 || /[<>&]/.test(avatar)) {
    return res.status(400).json({ error: '請輸入有效的暱稱和頭像' });
  }
  user.name = name;
  user.avatar = avatar;
  const bases = db.bases.filter(base => (base.memberHandles || []).includes(user.handle));
  for (const base of bases) {
    base.members = base.memberHandles.map(handle => db.users.find(account => account.handle === handle)?.name || handle);
  }
  await saveDb(db);
  for (const base of bases) publishBase(base);
  for (const friend of user.friends || []) io.to('account:' + friend.handle).emit('requests:updated', { targetHandle: friend.handle });
  res.json(getUserStatePayload(user.handle));
}));

app.get('/api/sync', authMiddleware, (req, res) => {
  const payload = getUserStatePayload(req.user.handle);
  if (!payload) return res.status(404).json({ error: '找不到帳號' });
  if (req.headers.authorization) setSession(res, req.sessionToken);
  res.set('Cache-Control', 'no-store').json(payload);
});

// ---------------------------------------------------------
// 5. FRIEND REQUESTS & SHARED BASE PAIRING CODES
// ---------------------------------------------------------
app.post('/api/friends/request', authMiddleware, persist(async (req, res) => {
  const fromUser = db.users.find(u => u.handle === req.user.handle);
  const toHandle = normalizeHandle(req.body.handle);
  if (!fromUser || !toHandle || toHandle === fromUser.handle) return res.status(400).json({ error: '無效的帳號 ID' });
  const toUser = db.users.find(u => u.handle === toHandle);
  if (!toUser) return res.status(404).json({ error: `找不到帳號 ${toHandle}` });
  if (fromUser.friends.some(f => f.handle === toHandle)) return res.status(409).json({ error: '你們已經是好友了' });
  if (db.friendRequests.some(r => r.fromHandle === fromUser.handle && r.toHandle === toHandle)) {
    return res.status(409).json({ error: '已送出好友邀請，等待對方同意中' });
  }
  db.friendRequests.push({
    id: 'fr-' + crypto.randomUUID(), fromHandle: fromUser.handle, fromName: fromUser.name, fromAvatar: fromUser.avatar,
    toHandle: toUser.handle, toName: toUser.name, createdAt: new Date().toISOString()
  });
  await saveDb(db);
  io.emit('requests:updated', { targetHandle: toHandle });
  sendPushToHandle(toHandle, '👥 新的好友邀請', `${fromUser.name} (${fromUser.handle}) 想加你為好友`).catch(err => console.error('推播失敗:', err.message));
  res.json(getUserStatePayload(fromUser.handle));
}));

app.post('/api/friends/respond', authMiddleware, persist(async (req, res) => {
  const { requestId, accept } = req.body;
  const idx = db.friendRequests.findIndex(r => r.id === requestId && r.toHandle === req.user.handle);
  if (idx < 0) return res.status(404).json({ error: '找不到此好友邀請' });
  const reqObj = db.friendRequests[idx];
  db.friendRequests.splice(idx, 1);
  if (accept) {
    const u1 = db.users.find(u => u.handle === reqObj.fromHandle), u2 = db.users.find(u => u.handle === reqObj.toHandle);
    if (u1 && u2) {
      if (!u1.friends.some(f => f.handle === u2.handle)) u1.friends.push({ handle: u2.handle, name: u2.name, avatar: u2.avatar, tag: '好友' });
      if (!u2.friends.some(f => f.handle === u1.handle)) u2.friends.push({ handle: u1.handle, name: u1.name, avatar: u1.avatar, tag: '好友' });
      sendPushToHandle(u1.handle, '🤝 好友邀請已通過', `${u2.name} 已同意成為你的好友！`).catch(err => console.error('推播失敗:', err.message));
    }
  }
  await saveDb(db);
  io.emit('requests:updated', { targetHandle: reqObj.fromHandle });
  res.json(getUserStatePayload(req.user.handle));
}));

app.delete('/api/friends/:handle', authMiddleware, persist(async (req, res) => {
  const user = db.users.find(u => u.handle === req.user.handle);
  if (!user) return res.status(404).json({ error: '找不到使用者' });
  const handle = normalizeHandle(req.params.handle);
  const friend = db.users.find(account => account.handle === handle);
  user.friends = user.friends.filter(f => f.handle !== handle);
  if (friend) friend.friends = friend.friends.filter(f => f.handle !== user.handle);
  await saveDb(db);
  io.to('account:' + handle).emit('requests:updated', { targetHandle: handle });
  res.json(getUserStatePayload(req.user.handle));
}));

app.post('/api/bases', authMiddleware, persist(async (req, res) => {
  const user = db.users.find(u => u.handle === req.user.handle);
  const name = String(req.body.name || '').trim();
  if (!user || !name) return res.status(400).json({ error: '請輸入基地名稱' });
  const newBase = {
    id: 'base-' + crypto.randomUUID(), name, icon: req.body.icon || '⛺', type: '私人基地（僅自己）',
    ownerHandle: user.handle, inviteCode: generatePairingCode(),
    memberHandles: [user.handle], members: [user.name], memberStatus: {},
    tools: Array.isArray(req.body.tools) ? req.body.tools : ['calendar', 'map', 'focus', 'poll', 'ledger'],
    deskNote: { author: user.name, text: `歡迎來到「${name}」！` },
    stickies: [], album: [], notifications: [], chats: [],
    calendarPolls: [], calendarEvents: [], places: [], expenses: [], polls: [], files: [], gear: [],
    whiteboard: { cards: [], strokes: [] }
  };
  db.bases.push(newBase);
  await saveDb(db);
  res.json({ base: newBase, sync: getUserStatePayload(user.handle) });
}));

app.post('/api/bases/:id/regen-code', authMiddleware, persist(async (req, res) => {
  const base = db.bases.find(b => b.id === req.params.id);
  if (!base || !(base.memberHandles || []).includes(req.user.handle)) return res.status(403).json({ error: '無權限' });
  base.inviteCode = generatePairingCode();
  await saveDb(db);
  publishBase(base);
  res.json({ inviteCode: base.inviteCode });
}));

app.post('/api/bases/join-by-code', authMiddleware, persist(async (req, res) => {
  const code = String(req.body.code || '').normalize('NFKC').replace(/\s+/g, '').toUpperCase();
  const user = db.users.find(u => u.handle === req.user.handle);
  const base = db.bases.find(b => b.inviteCode === code);
  if (!user) return res.status(401).json({ error: '請重新登入' });
  if (!base) return res.status(404).json({ error: `找不到配對碼為「${code}」的基地` });
  if ((base.memberHandles || []).includes(user.handle)) return res.status(409).json({ error: `你已經在「${base.name}」裡面了` });
  if (db.baseInvites.some(i => i.baseId === base.id && i.fromHandle === user.handle && i.type === 'join_request')) {
    return res.status(409).json({ error: '已送出加入申請，等待基地成員同意中' });
  }
  const ownerHandle = base.ownerHandle || base.memberHandles[0];
  db.baseInvites.push({
    id: 'bi-' + crypto.randomUUID(), type: 'join_request', baseId: base.id, baseName: base.name, baseIcon: base.icon, baseCode: base.inviteCode,
    fromHandle: user.handle, fromName: user.name, fromAvatar: user.avatar, toHandle: ownerHandle, createdAt: new Date().toISOString()
  });
  await saveDb(db);
  io.emit('requests:updated', { targetHandle: ownerHandle });
  sendPushToHandle(ownerHandle, `⛺ ${base.name} 加入申請`, `${user.name} 輸入了配對碼申請加入共用基地`).catch(err => console.error('推播失敗:', err.message));
  res.json({ ok: true, baseName: base.name, sync: getUserStatePayload(user.handle) });
}));

app.post('/api/bases/:id/invite', authMiddleware, persist(async (req, res) => {
  const fromUser = db.users.find(u => u.handle === req.user.handle);
  const base = db.bases.find(b => b.id === req.params.id);
  const toHandle = normalizeHandle(req.body.toHandle);
  if (!fromUser || !base || !(base.memberHandles || []).includes(fromUser.handle)) return res.status(403).json({ error: '無權限' });
  if (!db.users.some(account => account.handle === toHandle)) return res.status(404).json({ error: '找不到受邀帳號' });
  if ((base.memberHandles || []).includes(toHandle)) return res.status(409).json({ error: '對方已經在此基地內' });
  if (db.baseInvites.some(i => i.baseId === base.id && i.toHandle === toHandle && i.type === 'invite')) {
    return res.status(409).json({ error: '已發送過基地邀請，等待對方同意' });
  }
  db.baseInvites.push({
    id: 'bi-' + crypto.randomUUID(), type: 'invite', baseId: base.id, baseName: base.name, baseIcon: base.icon, baseCode: base.inviteCode,
    fromHandle: fromUser.handle, fromName: fromUser.name, fromAvatar: fromUser.avatar, toHandle, createdAt: new Date().toISOString()
  });
  await saveDb(db);
  io.emit('requests:updated', { targetHandle: toHandle });
  sendPushToHandle(toHandle, '⛺ 共用基地邀請', `${fromUser.name} 邀請你加入「${base.name}」（配對碼 ${base.inviteCode}）`).catch(err => console.error('推播失敗:', err.message));
  res.json(getUserStatePayload(fromUser.handle));
}));

app.post('/api/bases/invites/respond', authMiddleware, persist(async (req, res) => {
  const { inviteId, accept } = req.body;
  const idx = db.baseInvites.findIndex(i => i.id === inviteId && i.toHandle === req.user.handle);
  if (idx < 0) return res.status(404).json({ error: '找不到此邀請或申請' });
  const inv = db.baseInvites[idx];
  const base = db.bases.find(b => b.id === inv.baseId);
  db.baseInvites.splice(idx, 1);
  if (accept && base) {
    const joinHandle = inv.type === 'invite' ? inv.toHandle : inv.fromHandle;
    const joinUser = db.users.find(u => u.handle === joinHandle);
    if (joinUser && !(base.memberHandles || []).includes(joinUser.handle)) {
      base.memberHandles.push(joinUser.handle);
      base.members.push(joinUser.name);
      base.type = `${base.memberHandles.length} 人共享基地`;
      publishBase(base);
      notifyBaseMembers(base, req.user.handle, `⛺ ${base.name}`, `${joinUser.name} 已正式加入共用基地！`).catch(err => console.error('推播失敗:', err.message));
    }
  }
  await saveDb(db);
  io.emit('requests:updated', { targetHandle: inv.fromHandle });
  res.json(getUserStatePayload(req.user.handle));
}));

app.put('/api/bases/:id', authMiddleware, persist(async (req, res) => {
  const idx = db.bases.findIndex(b => b.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: '找不到此基地' });
  const existing = db.bases[idx];
  if (!(existing.memberHandles || []).includes(req.user.handle)) return res.status(403).json({ error: '無權限' });
  const patch = { ...req.body.base };
  delete patch.memberProfiles;
  const newNotices = (Array.isArray(patch.notifications) ? patch.notifications : [])
    .filter(notice => !existing.notifications?.some(saved => saved.id === notice.id));
  if (Array.isArray(patch.notifications)) {
    const notices = new Map((existing.notifications || []).map(notice => [notice.id, notice]));
    for (const notice of patch.notifications) {
      const saved = notices.get(notice.id);
      if (saved) notices.set(notice.id, {
        ...saved, readBy: [...new Set([...(saved.readBy || []), ...(notice.readBy || [])])]
      });
    }
    patch.notifications = [...newNotices, ...notices.values()].slice(0, 40);
  }
  if (Array.isArray(patch.chats)) {
    const chats = new Map((existing.chats || []).map(chat => [chat.id, chat]));
    for (const chat of patch.chats) if (!chats.has(chat.id)) chats.set(chat.id, chat);
    patch.chats = [...chats.values()];
  }
  db.bases[idx] = Object.assign({}, existing, patch, {
    id: existing.id, inviteCode: existing.inviteCode, ownerHandle: existing.ownerHandle,
    members: existing.members, memberHandles: existing.memberHandles, type: existing.type
  });
  await saveDb(db);
  publishBase(db.bases[idx]);
  if (newNotices.length) {
    const notices = newNotices.filter(notice => notice.sendSystemAlert !== false);
    const body = notices.map(notice => [notice.icon, notice.text].join(' ')).join('\n').slice(0, 500);
    if (body) notifyBaseMembers(db.bases[idx], req.user.handle, `⛺ ${db.bases[idx].name}｜${req.user.name}`, body)
      .catch(err => console.error('推播失敗:', err.message));
  }
  res.json({ base: publicBase(db.bases[idx]) });
}));

app.get('/api/push/vapid-public-key', (req, res) => res.json({ publicKey: vapidKeys.publicKey }));
app.post('/api/push/subscribe', authMiddleware, persist(async (req, res) => {
  const sub = req.body.subscription;
  let endpoint;
  try { endpoint = new URL(sub?.endpoint); } catch {}
  const pushHosts = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com', 'notify.windows.com'];
  if (endpoint?.protocol !== 'https:' || endpoint.port || endpoint.username || endpoint.password ||
      !pushHosts.some(host => endpoint.hostname === host || endpoint.hostname.endsWith('.' + host)) ||
      typeof sub.keys?.p256dh !== 'string' || typeof sub.keys?.auth !== 'string') {
    return res.status(400).json({ error: '無效的推播訂閱' });
  }
  const list = db.pushSubscriptions[req.user.handle] || [];
  if (list.some(item => item.endpoint === sub.endpoint && item.keys?.auth === sub.keys.auth && item.keys?.p256dh === sub.keys.p256dh) &&
      !Object.entries(db.pushSubscriptions).some(([handle, items]) => handle !== req.user.handle && items.some(item => item.endpoint === sub.endpoint))) {
    return res.json({ ok: true });
  }
  for (const [handle, subscriptions] of Object.entries(db.pushSubscriptions)) {
    db.pushSubscriptions[handle] = subscriptions.filter(item => item.endpoint !== sub.endpoint);
  }
  db.pushSubscriptions[req.user.handle] = [...list.filter(item => item.endpoint !== sub.endpoint), sub];
  await saveDb(db);
  res.json({ ok: true });
}));

app.post('/api/push/test', authMiddleware, persist(async (req, res) => {
  const subscription = (db.pushSubscriptions[req.user.handle] || []).find(sub => sub.endpoint === req.body.endpoint);
  if (!subscription) return res.status(404).json({ error: '找不到這台裝置的推播訂閱' });
  try {
    await webpush.sendNotification(subscription, JSON.stringify({
      title: '⛺ 秘密基地', body: '背景推播已開啟', url: './'
    }), { TTL: 3600, timeout: 8000 });
  } catch (err) {
    console.error('測試推播服務回應:', err.statusCode || err.code || 'unknown');
    return res.status(502).json({ error: '推播服務未接受測試通知，請稍後再試' });
  }
  res.json({ ok: true });
}));

io.on('connection', socket => {
  const cookie = /(?:^|;\s*)sb_session=([^;]+)/.exec(socket.request.headers.cookie || '');
  let user;
  try {
    const token = jwt.verify(cookie?.[1], JWT_SECRET);
    user = db.users.find(account => account.handle === token.handle);
  } catch {}
  if (!user) return socket.disconnect(true);
  const h = user.handle;
  socket.data.handle = h;
  socket.join('account:' + h);
  if (!onlineSockets.has(h)) onlineSockets.set(h, new Set());
  onlineSockets.get(h).add(socket.id);
  io.emit('presence:update', { onlineHandles: getOnlineHandleList() });
  socket.on('room:join', ({ baseId }) => {
    if (!db.bases.some(base => base.id === baseId && (base.memberHandles || []).includes(h))) return;
    if (socket.data.baseId) socket.leave(socket.data.baseId);
    socket.join(baseId);
    socket.data = Object.assign({}, socket.data, { baseId, name: user.name });
    socket.to(baseId).emit('peer:joined', { socketId: socket.id, handle: h, name: user.name });
  });
  socket.on('char:move', ({ baseId, handle, x, y }) => socket.to(baseId).emit('char:moved', { handle, x, y }));
  socket.on('rtc:offer', ({ to, offer }) => io.to(to).emit('rtc:offer', { from: socket.id, name: socket.data.name, offer }));
  socket.on('rtc:answer', ({ to, answer }) => io.to(to).emit('rtc:answer', { from: socket.id, answer }));
  socket.on('rtc:ice', ({ to, candidate }) => io.to(to).emit('rtc:ice', { from: socket.id, candidate }));
  socket.on('disconnect', () => {
    const h = socket.data && socket.data.handle;
    if (h && onlineSockets.has(h)) {
      onlineSockets.get(h).delete(socket.id);
      if (onlineSockets.get(h).size === 0) onlineSockets.delete(h);
      io.emit('presence:update', { onlineHandles: getOnlineHandleList() });
    }
    if (socket.data && socket.data.baseId) socket.to(socket.data.baseId).emit('peer:left', { socketId: socket.id, handle: h });
  });
});

app.use((err, req, res, next) => {
  console.error('API 失敗:', err.message);
  if (res.headersSent) return next(err);
  res.status(err.status || 503).json({ error: '伺服器暫時無法完成操作，請稍後重試' });
});

initStore()
  .then(() => {
    server.listen(PORT, () => console.log(`⛺ Secret Base 正式版伺服器已啟動：http://localhost:${PORT}`));
  })
  .catch(err => {
    console.error('❌ 資料庫初始化失敗:', err);
    process.exit(1);
  });
