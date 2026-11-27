const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const webpush = require('web-push');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'secret-base-change-me-in-production';
const DATA_DIR = path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'db.json');
const VAPID_PATH = path.join(DATA_DIR, 'vapid.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

function generatePairingCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[crypto.randomInt(0, chars.length)];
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

const vapidKeys = loadOrCreateVapidKeys();
webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@secretbase.local', vapidKeys.publicKey, vapidKeys.privateKey);

// ---------------------------------------------------------
// 2. PERSISTENT JSON STORE (NEVER WIPES EXISTING DATA)
// ---------------------------------------------------------
function loadDb() {
  if (fs.existsSync(DB_PATH)) {
    const parsed = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
    if (!Array.isArray(parsed.friendRequests)) parsed.friendRequests = [];
    if (!Array.isArray(parsed.baseInvites)) parsed.baseInvites = [];
    (parsed.bases || []).forEach(b => { if (!b.inviteCode) b.inviteCode = generatePairingCode(); });
    return parsed;
  }
  const defaultHash = bcrypt.hashSync('1234', 10);
  const initial = {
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
        ownerHandle: '@ayu_photo', inviteCode: generatePairingCode(),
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
  fs.writeFileSync(DB_PATH, JSON.stringify(initial, null, 2));
  return initial;
}

function saveDb(db) {
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
}

const db = loadDb();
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
app.use('/data', (req, res) => res.status(403).end());
const staticDir = fs.existsSync(path.join(__dirname, 'public', 'index.html')) ? path.join(__dirname, 'public') : __dirname;
app.use(express.static(staticDir));

function normalizeHandle(raw = '') {
  const clean = String(raw).trim().toLowerCase().replace(/\s+/g, '');
  return clean ? (clean.startsWith('@') ? clean : '@' + clean) : '';
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: '未登入' });
  try { req.user = jwt.verify(token, JWT_SECRET); next(); }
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
  const alive = [];
  for (const sub of subs) {
    try { await webpush.sendNotification(sub, payload); alive.push(sub); }
    catch (err) { if (err.statusCode !== 404 && err.statusCode !== 410) alive.push(sub); }
  }
  db.pushSubscriptions[handle] = alive;
  saveDb(db);
}

async function notifyBaseMembers(base, actorHandle, title, body) {
  const targets = (base.memberHandles || []).filter(h => h !== actorHandle);
  for (const h of targets) await sendPushToHandle(h, title, body);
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
    bases,
    incomingFriendRequests,
    outgoingFriendRequests,
    incomingBaseInvites
  };
}

// ---------------------------------------------------------
// 4. AUTH ENDPOINTS
// ---------------------------------------------------------
app.post('/api/auth/register', async (req, res) => {
  const name = String(req.body.name || '').trim();
  const handle = normalizeHandle(req.body.handle);
  const password = String(req.body.password || '');
  const avatar = String(req.body.avatar || '🧑‍🎨');
  if (!name || !handle || password.length < 4) return res.status(400).json({ error: '請填寫暱稱、帳號 ID 與至少 4 碼密碼' });
  if (db.users.some(u => u.handle === handle)) return res.status(409).json({ error: '此帳號 ID 已被註冊' });

  const passwordHash = await bcrypt.hash(password, 10);
  db.users.push({ handle, name, avatar, bio: '剛搭好帳篷的新住戶', passwordHash, lastSeen: new Date().toISOString(), friends: [] });
  db.bases.push({
    id: 'base-' + Date.now(), name: `${name} 的小帳篷`, icon: '⛺', type: '私人基地（僅自己）',
    ownerHandle: handle, inviteCode: generatePairingCode(),
    memberHandles: [handle], members: [name], memberStatus: {},
    tools: ['calendar', 'map', 'focus', 'poll', 'ledger'],
    deskNote: { author: name, text: '歡迎來到你的秘密基地！' },
    stickies: [], album: [], notifications: [], chats: [],
    calendarPolls: [], calendarEvents: [], places: [], expenses: [], polls: [], files: [], gear: [],
    whiteboard: { cards: [], strokes: [] }
  });
  saveDb(db);
  const token = jwt.sign({ handle, name }, JWT_SECRET, { expiresIn: '30d' });
  res.json(Object.assign({ token }, getUserStatePayload(handle)));
});

app.post('/api/auth/login', async (req, res) => {
  const handle = normalizeHandle(req.body.handle);
  const password = String(req.body.password || '');
  const user = db.users.find(u => u.handle === handle);
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) return res.status(401).json({ error: '帳號或密碼錯誤' });
  user.lastSeen = new Date().toISOString();
  saveDb(db);
  const token = jwt.sign({ handle: user.handle, name: user.name }, JWT_SECRET, { expiresIn: '30d' });
  res.json(Object.assign({ token }, getUserStatePayload(user.handle)));
});

app.get('/api/sync', authMiddleware, (req, res) => {
  const payload = getUserStatePayload(req.user.handle);
  if (!payload) return res.status(404).json({ error: '找不到帳號' });
  res.json(payload);
});

// ---------------------------------------------------------
// 5. FRIEND REQUESTS (BY ACCOUNT ID, MUST ACCEPT!)
// ---------------------------------------------------------
app.post('/api/friends/request', authMiddleware, async (req, res) => {
  const fromUser = db.users.find(u => u.handle === req.user.handle);
  const toHandle = normalizeHandle(req.body.handle);
  if (!fromUser || !toHandle || toHandle === fromUser.handle) return res.status(400).json({ error: '無效的帳號 ID' });
  const toUser = db.users.find(u => u.handle === toHandle);
  if (!toUser) return res.status(404).json({ error: `找不到帳號 ${toHandle}` });
  if (fromUser.friends.some(f => f.handle === toHandle)) return res.status(409).json({ error: '你們已經是好友了' });
  if (db.friendRequests.some(r => r.fromHandle === fromUser.handle && r.toHandle === toHandle)) {
    return res.status(409).json({ error: '已發送過好友邀請，等待對方同意中' });
  }

  db.friendRequests.push({
    id: 'fr-' + Date.now(),
    fromHandle: fromUser.handle, fromName: fromUser.name, fromAvatar: fromUser.avatar,
    toHandle: toUser.handle, toName: toUser.name,
    createdAt: new Date().toISOString()
  });
  saveDb(db);
  io.emit('requests:updated', { targetHandle: toHandle });
  await sendPushToHandle(toHandle, '👥 新的好友邀請', `${fromUser.name} (${fromUser.handle}) 想加你為好友`);
  res.json(getUserStatePayload(fromUser.handle));
});

app.post('/api/friends/respond', authMiddleware, async (req, res) => {
  const { requestId, accept } = req.body;
  const idx = db.friendRequests.findIndex(r => r.id === requestId && r.toHandle === req.user.handle);
  if (idx < 0) return res.status(404).json({ error: '找不到此好友邀請' });
  const reqObj = db.friendRequests[idx];
  db.friendRequests.splice(idx, 1);

  if (accept) {
    const u1 = db.users.find(u => u.handle === reqObj.fromHandle);
    const u2 = db.users.find(u => u.handle === reqObj.toHandle);
    if (u1 && u2) {
      if (!u1.friends.some(f => f.handle === u2.handle)) u1.friends.push({ handle: u2.handle, name: u2.name, avatar: u2.avatar, tag: '好友' });
      if (!u2.friends.some(f => f.handle === u1.handle)) u2.friends.push({ handle: u1.handle, name: u1.name, avatar: u1.avatar, tag: '好友' });
      await sendPushToHandle(u1.handle, '🤝 好友邀請已通過', `${u2.name} 已同意成為你的好友！`);
    }
  }
  saveDb(db);
  io.emit('requests:updated', { targetHandle: reqObj.fromHandle });
  res.json(getUserStatePayload(req.user.handle));
});

app.delete('/api/friends/:handle', authMiddleware, (req, res) => {
  const user = db.users.find(u => u.handle === req.user.handle);
  if (!user) return res.status(404).json({ error: '找不到使用者' });
  const target = normalizeHandle(req.params.handle);
  user.friends = user.friends.filter(f => f.handle !== target);
  saveDb(db);
  res.json(getUserStatePayload(req.user.handle));
});

// ---------------------------------------------------------
// 6. SHARED BASE PAIRING CODE & CONSENT-BASED JOINING
// ---------------------------------------------------------
app.post('/api/bases', authMiddleware, (req, res) => {
  const user = db.users.find(u => u.handle === req.user.handle);
  const name = String(req.body.name || '').trim();
  if (!user || !name) return res.status(400).json({ error: '請輸入基地名稱' });
  const newBase = {
    id: 'base-' + Date.now(), name, icon: req.body.icon || '⛺', type: '私人基地（僅自己）',
    ownerHandle: user.handle, inviteCode: generatePairingCode(),
    memberHandles: [user.handle], members: [user.name], memberStatus: {},
    tools: Array.isArray(req.body.tools) ? req.body.tools : ['calendar', 'map', 'focus', 'poll', 'ledger'],
    deskNote: { author: user.name, text: `歡迎來到「${name}」！` },
    stickies: [], album: [], notifications: [], chats: [],
    calendarPolls: [], calendarEvents: [], places: [], expenses: [], polls: [], files: [], gear: [],
    whiteboard: { cards: [], strokes: [] }
  };
  db.bases.push(newBase);
  saveDb(db);
  res.json({ base: newBase, sync: getUserStatePayload(user.handle) });
});

app.post('/api/bases/:id/regen-code', authMiddleware, (req, res) => {
  const base = db.bases.find(b => b.id === req.params.id);
  if (!base || !(base.memberHandles || []).includes(req.user.handle)) return res.status(403).json({ error: '無權限' });
  base.inviteCode = generatePairingCode();
  saveDb(db);
  io.to(base.id).emit('base:updated', base);
  res.json({ inviteCode: base.inviteCode });
});

app.post('/api/bases/join-by-code', authMiddleware, async (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase();
  const user = db.users.find(u => u.handle === req.user.handle);
  const base = db.bases.find(b => b.inviteCode === code);
  if (!base) return res.status(404).json({ error: `找不到配對碼為「${code}」的基地` });
  if ((base.memberHandles || []).includes(user.handle)) return res.status(409).json({ error: `你已經在「${base.name}」裡面了` });
  if (db.baseInvites.some(i => i.baseId === base.id && i.fromHandle === user.handle && i.type === 'join_request')) {
    return res.status(409).json({ error: '已送出加入申請，等待基地成員同意中' });
  }
  const ownerHandle = base.ownerHandle || base.memberHandles[0];
  db.baseInvites.push({
    id: 'bi-' + Date.now(), type: 'join_request',
    baseId: base.id, baseName: base.name, baseIcon: base.icon, baseCode: base.inviteCode,
    fromHandle: user.handle, fromName: user.name, fromAvatar: user.avatar,
    toHandle: ownerHandle, createdAt: new Date().toISOString()
  });
  saveDb(db);
  io.emit('requests:updated', { targetHandle: ownerHandle });
  await sendPushToHandle(ownerHandle, `⛺ ${base.name} 加入申請`, `${user.name} 輸入了配對碼申請加入共用基地`);
  res.json({ ok: true, baseName: base.name, sync: getUserStatePayload(user.handle) });
});

app.post('/api/bases/:id/invite', authMiddleware, async (req, res) => {
  const fromUser = db.users.find(u => u.handle === req.user.handle);
  const base = db.bases.find(b => b.id === req.params.id);
  const toHandle = normalizeHandle(req.body.toHandle);
  if (!base || !(base.memberHandles || []).includes(fromUser.handle)) return res.status(403).json({ error: '無權限' });
  if ((base.memberHandles || []).includes(toHandle)) return res.status(409).json({ error: '對方已經在此基地內' });
  if (db.baseInvites.some(i => i.baseId === base.id && i.toHandle === toHandle && i.type === 'invite')) {
    return res.status(409).json({ error: '已發送過基地邀請，等待對方同意' });
  }
  db.baseInvites.push({
    id: 'bi-' + Date.now(), type: 'invite',
    baseId: base.id, baseName: base.name, baseIcon: base.icon, baseCode: base.inviteCode,
    fromHandle: fromUser.handle, fromName: fromUser.name, fromAvatar: fromUser.avatar,
    toHandle, createdAt: new Date().toISOString()
  });
  saveDb(db);
  io.emit('requests:updated', { targetHandle: toHandle });
  await sendPushToHandle(toHandle, `⛺ 共用基地邀請`, `${fromUser.name} 邀請你加入「${base.name}」（配對碼 ${base.inviteCode}）`);
  res.json(getUserStatePayload(fromUser.handle));
});

app.post('/api/bases/invites/respond', authMiddleware, async (req, res) => {
  const { inviteId, accept } = req.body;
  const idx = db.baseInvites.findIndex(i => i.id === inviteId);
  if (idx < 0) return res.status(404).json({ error: '找不到此邀請或申請' });
  const inv = db.baseInvites[idx];
  const base = db.bases.find(b => b.id === inv.baseId);
  db.baseInvites.splice(idx, 1);

  if (accept && base) {
    const joinHandle = inv.type === 'invite' ? inv.toHandle : inv.fromHandle;
    const joinUser = db.users.find(u => u.handle === joinHandle);
    if (joinUser && !(base.memberHandles || []).includes(joinUser.handle)) {
      base.memberHandles.push(joinUser.handle);
      if (!base.members.includes(joinUser.name)) base.members.push(joinUser.name);
      base.type = `${base.members.length} 人共享基地`;
      io.to(base.id).emit('base:updated', base);
      await notifyBaseMembers(base, req.user.handle, `⛺ ${base.name}`, `${joinUser.name} 已正式加入共用基地！`);
    }
  }
  saveDb(db);
  io.emit('requests:updated', { targetHandle: inv.fromHandle });
  res.json(getUserStatePayload(req.user.handle));
});

app.put('/api/bases/:id', authMiddleware, async (req, res) => {
  const idx = db.bases.findIndex(b => b.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: '找不到此基地' });
  const existing = db.bases[idx];
  if (!(existing.memberHandles || []).includes(req.user.handle)) return res.status(403).json({ error: '無權限' });
  db.bases[idx] = Object.assign({}, existing, req.body.base, { id: existing.id, inviteCode: existing.inviteCode });
  saveDb(db);
  io.to(existing.id).emit('base:updated', db.bases[idx]);
  if (req.body.activityText) {
    await notifyBaseMembers(db.bases[idx], req.user.handle, `⛺ ${db.bases[idx].name}｜${req.user.name}`, req.body.activityText);
  }
  res.json({ base: db.bases[idx] });
});

app.get('/api/push/vapid-public-key', (req, res) => res.json({ publicKey: vapidKeys.publicKey }));
app.post('/api/push/subscribe', authMiddleware, (req, res) => {
  const sub = req.body.subscription;
  if (!sub || !sub.endpoint) return res.status(400).json({ error: '無效的推播訂閱' });
  const list = db.pushSubscriptions[req.user.handle] || [];
  if (!list.some(s => s.endpoint === sub.endpoint)) list.push(sub);
  db.pushSubscriptions[req.user.handle] = list;
  saveDb(db);
  res.json({ ok: true });
});

// ---------------------------------------------------------
// 7. SOCKET.IO LIVE SYNC + PRESENCE + WEBRTC SIGNALING
// ---------------------------------------------------------
io.on('connection', socket => {
  socket.on('user:online', ({ handle }) => {
    const h = normalizeHandle(handle); if (!h) return;
    socket.data.handle = h;
    if (!onlineSockets.has(h)) onlineSockets.set(h, new Set());
    onlineSockets.get(h).add(socket.id);
    io.emit('presence:update', { onlineHandles: getOnlineHandleList() });
  });
  socket.on('room:join', ({ baseId, handle, name }) => {
    socket.join(baseId);
    socket.data = Object.assign({}, socket.data, { baseId, handle: normalizeHandle(handle), name });
    socket.to(baseId).emit('peer:joined', { socketId: socket.id, handle, name });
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

server.listen(PORT, () => console.log(`⛺ Secret Base 正式版伺服器已啟動：http://localhost:${PORT}`));
