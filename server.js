const fs = require('fs');
const path = require('path');
const http = require('http');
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

// ---------------------------------------------------------
// 1. VAPID KEYS FOR CLOSED-TAB WEB PUSH NOTIFICATIONS
// ---------------------------------------------------------
function loadOrCreateVapidKeys() {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return {
      publicKey: process.env.VAPID_PUBLIC_KEY,
      privateKey: process.env.VAPID_PRIVATE_KEY
    };
  }
  if (fs.existsSync(VAPID_PATH)) {
    return JSON.parse(fs.readFileSync(VAPID_PATH, 'utf8'));
  }
  const keys = webpush.generateVAPIDKeys();
  fs.writeFileSync(VAPID_PATH, JSON.stringify(keys, null, 2));
  return keys;
}

const vapidKeys = loadOrCreateVapidKeys();
webpush.setVapidDetails(
  process.env.VAPID_SUBJECT || 'mailto:admin@secretbase.local',
  vapidKeys.publicKey,
  vapidKeys.privateKey
);

// ---------------------------------------------------------
// 2. PERSISTENT JSON STORE (DROP-IN READY, NO DB SETUP)
// ---------------------------------------------------------
function loadDb() {
  if (fs.existsSync(DB_PATH)) {
    return JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
  }
  return { users: [], bases: [], pushSubscriptions: {} };
}

function saveDb(db) {
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
}

const db = loadDb();

// ---------------------------------------------------------
// 3. EXPRESS + SOCKET.IO SERVER
// ---------------------------------------------------------
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(cors());
app.use(express.json({ limit: '8mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function normalizeHandle(raw = '') {
  const clean = String(raw).trim().toLowerCase().replace(/\s+/g, '');
  if (!clean) return '';
  return clean.startsWith('@') ? clean : '@' + clean;
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: '未登入' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (e) {
    res.status(401).json({ error: '登入憑證已過期' });
  }
}

async function notifyBaseMembers(base, actorHandle, title, body) {
  const targets = (base.memberHandles || []).filter(h => h !== actorHandle);
  const payload = JSON.stringify({ title, body, url: '/' });

  for (const handle of targets) {
    const subs = db.pushSubscriptions[handle] || [];
    const alive = [];
    for (const sub of subs) {
      try {
        await webpush.sendNotification(sub, payload);
        alive.push(sub);
      } catch (err) {
        if (err.statusCode !== 404 && err.statusCode !== 410) alive.push(sub);
      }
    }
    db.pushSubscriptions[handle] = alive;
  }
  saveDb(db);
}

// ---------------------------------------------------------
// 4. AUTH & ACCOUNT ENDPOINTS
// ---------------------------------------------------------
app.post('/api/auth/register', async (req, res) => {
  const name = String(req.body.name || '').trim();
  const handle = normalizeHandle(req.body.handle);
  const password = String(req.body.password || '');
  const avatar = String(req.body.avatar || '🧑‍🎨');

  if (!name || !handle || password.length < 4) {
    return res.status(400).json({ error: '請填寫暱稱、帳號 ID 與至少 4 碼密碼' });
  }
  if (db.users.some(u => u.handle === handle)) {
    return res.status(409).json({ error: '此帳號 ID 已被註冊' });
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const user = { handle, name, avatar, bio: '剛搭好帳篷的新住戶', passwordHash, friends: [] };
  db.users.push(user);

  const starterBase = {
    id: 'base-' + Date.now(),
    name: `${name} 的小帳篷`,
    icon: '⛺',
    type: '私人基地（僅自己）',
    memberHandles: [handle],
    members: [name],
    memberStatus: {},
    tools: ['calendar', 'map', 'focus', 'poll', 'ledger'],
    deskNote: { author: name, text: '歡迎來到你的秘密基地！' },
    stickies: [],
    album: [],
    notifications: [],
    chats: [],
    calendarPolls: [],
    calendarEvents: [],
    places: [],
    expenses: [],
    polls: [],
    files: [],
    gear: [],
    whiteboard: { cards: [], strokes: [] }
  };
  db.bases.push(starterBase);
  saveDb(db);

  const token = jwt.sign({ handle, name }, JWT_SECRET, { expiresIn: '30d' });
  res.json({ token, user: { handle, name, avatar, bio: user.bio, friends: user.friends }, bases: [starterBase] });
});

app.post('/api/auth/login', async (req, res) => {
  const handle = normalizeHandle(req.body.handle);
  const password = String(req.body.password || '');
  const user = db.users.find(u => u.handle === handle);
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    return res.status(401).json({ error: '帳號或密碼錯誤' });
  }
  const token = jwt.sign({ handle: user.handle, name: user.name }, JWT_SECRET, { expiresIn: '30d' });
  const bases = db.bases.filter(b => (b.memberHandles || []).includes(user.handle));
  res.json({
    token,
    user: { handle: user.handle, name: user.name, avatar: user.avatar, bio: user.bio, friends: user.friends },
    bases
  });
});

// ---------------------------------------------------------
// 5. WEB PUSH SUBSCRIPTION & BASE SYNC ENDPOINTS
// ---------------------------------------------------------
app.get('/api/push/vapid-public-key', (req, res) => {
  res.json({ publicKey: vapidKeys.publicKey });
});

app.post('/api/push/subscribe', authMiddleware, (req, res) => {
  const sub = req.body.subscription;
  if (!sub || !sub.endpoint) return res.status(400).json({ error: '無效的推播訂閱資料' });
  const list = db.pushSubscriptions[req.user.handle] || [];
  if (!list.some(s => s.endpoint === sub.endpoint)) list.push(sub);
  db.pushSubscriptions[req.user.handle] = list;
  saveDb(db);
  res.json({ ok: true });
});

app.get('/api/bases', authMiddleware, (req, res) => {
  const bases = db.bases.filter(b => (b.memberHandles || []).includes(req.user.handle));
  res.json({ bases });
});

app.put('/api/bases/:id', authMiddleware, async (req, res) => {
  const idx = db.bases.findIndex(b => b.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: '找不到此秘密基地' });
  const existing = db.bases[idx];
  if (!(existing.memberHandles || []).includes(req.user.handle)) {
    return res.status(403).json({ error: '沒有此基地存取權限' });
  }
  db.bases[idx] = Object.assign({}, existing, req.body.base);
  saveDb(db);

  io.to(existing.id).emit('base:updated', db.bases[idx]);

  if (req.body.activityText) {
    await notifyBaseMembers(
      db.bases[idx],
      req.user.handle,
      `⛺ ${db.bases[idx].name}｜${req.user.name}`,
      req.body.activityText
    );
  }
  res.json({ base: db.bases[idx] });
});

// ---------------------------------------------------------
// 6. REAL-TIME SOCKET.IO (ROOM SYNC + AUTOMATIC WEBRTC SIGNALING)
// ---------------------------------------------------------
io.on('connection', socket => {
  socket.on('room:join', ({ baseId, handle, name }) => {
    socket.join(baseId);
    socket.data = { baseId, handle, name };
    socket.to(baseId).emit('peer:joined', { socketId: socket.id, handle, name });
  });

  socket.on('char:move', ({ baseId, handle, x, y }) => {
    socket.to(baseId).emit('char:moved', { handle, x, y });
  });

  // Automatic WebRTC Voice + Camera Signaling (No copy-paste needed when hosted!)
  socket.on('rtc:offer', ({ to, offer }) => {
    io.to(to).emit('rtc:offer', { from: socket.id, name: socket.data.name, offer });
  });
  socket.on('rtc:answer', ({ to, answer }) => {
    io.to(to).emit('rtc:answer', { from: socket.id, answer });
  });
  socket.on('rtc:ice', ({ to, candidate }) => {
    io.to(to).emit('rtc:ice', { from: socket.id, candidate });
  });

  socket.on('disconnect', () => {
    if (socket.data && socket.data.baseId) {
      socket.to(socket.data.baseId).emit('peer:left', { socketId: socket.id, handle: socket.data.handle });
    }
  });
});

server.listen(PORT, () => {
  console.log(`⛺ Secret Base 正式版伺服器已啟動：http://localhost:${PORT}`);
});
