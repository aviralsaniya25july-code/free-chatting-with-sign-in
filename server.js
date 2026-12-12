const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');
const multer = require('multer');
const fs = require('fs');
const crypto = require('crypto');
const admin = require('firebase-admin');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const app = express();
const server = http.createServer(app);
const io = socketIo(server);

// Secret chat mein ek baar mein kitne messages / media laane hain
const HISTORY_PAGE = 100;
const MEDIA_PAGE = 60;

// Notes / points
const POINTS_HISTORY_PAGE = 50;
const NOTES_LIMIT = 50;

// ---------- Firebase setup ----------
let db = null;
if (
  process.env.FIREBASE_PROJECT_ID &&
  process.env.FIREBASE_CLIENT_EMAIL &&
  process.env.FIREBASE_PRIVATE_KEY
) {
  try {
    admin.initializeApp({
      credential: admin.credential.cert({
        projectId: process.env.FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n')
      })
    });
    db = admin.firestore();
    db.settings({ ignoreUndefinedProperties: true });
    console.log('Firebase connected');
  } catch (err) {
    console.error('Firebase setup failed:', err.message);
  }
} else {
  console.log('Firebase env variables missing - permanent rooms disabled');
}

// ---------- Backblaze B2 setup (permanent media) ----------
// Do accounts:
//  - mainStore (tumhara main account, env variables bina _2 ke): nayi files PEHLE yahin jaati hain, hamesha ke liye rehti hain
//  - tempStore (dost ka account, env variables ..._2): file ki 2 din ki copy, dekhne mein pehle yahi use hota hai
const TEMP_TTL_MS = 48 * 60 * 60 * 1000;       // dost wale account mein file 2 din rahegi
const TEMP_SERVE_MS = 46 * 60 * 60 * 1000;     // itni purani file ke liye seedha main account use hoga
const SWEEP_EVERY_MS = 60 * 60 * 1000;         // har ghante safai

function makeStore(label, keyId, appKey, endpointRaw, bucket) {
  if (!keyId || !appKey || !endpointRaw || !bucket) return null;
  try {
    const endpoint = endpointRaw.replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const region = endpoint.split('.')[1];
    const s3 = new S3Client({
      endpoint: 'https://' + endpoint,
      region,
      credentials: {
        accessKeyId: keyId,
        secretAccessKey: appKey
      },
      forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED'
    });
    console.log('Backblaze B2 connected: ' + label);
    return { label, bucket, s3 };
  } catch (err) {
    console.error('B2 setup failed (' + label + '):', err.message);
    return null;
  }
}

const mainStore = makeStore(
  'main',
  process.env.B2_KEY_ID,
  process.env.B2_APPLICATION_KEY,
  process.env.B2_ENDPOINT,
  process.env.B2_BUCKET
);

const tempStore = makeStore(
  'friend',
  process.env.B2_KEY_ID_2,
  process.env.B2_APPLICATION_KEY_2,
  process.env.B2_ENDPOINT_2,
  process.env.B2_BUCKET_2
);

// uploadStore = jahan nayi files seedha jaati hain (main account)
// primary     = dekhte waqt pehle yahan dhoondhte hain (dost wala account)
// backup      = main account (dost wale mein na mile ya limit poori ho to yahan se)
const uploadStore = mainStore || tempStore;
const primary = tempStore || mainStore;
const backup = tempStore && mainStore ? mainStore : null;

if (!primary) {
  console.log('B2 env variables missing - media will be saved on server (temporary)');
} else if (backup) {
  console.log('B2 mode: upload main account mein, dost wale account mein 2 din ki copy');
} else {
  console.log('B2 mode: single account (' + primary.label + ')');
}

// ---------- B2 helpers ----------
function isNotFound(err) {
  return (
    err &&
    (err.name === 'NotFound' ||
      err.name === 'NoSuchKey' ||
      (err.$metadata && err.$metadata.httpStatusCode === 404))
  );
}

// File hai to uski jaankari (head) deta hai, nahi hai to null
async function headOrNull(store, key) {
  try {
    return await store.s3.send(new HeadObjectCommand({ Bucket: store.bucket, Key: key }));
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

// Key mein makeId() ka time chhupa hota hai: normal-XXXXXXXXrrrrrr.ext -> file kitni purani hai
function keyAge(key) {
  const m = /^(?:normal|secret)-([0-9a-z]{8})[0-9a-z]{6}/.exec(key);
  if (!m) return null;
  const t = parseInt(m[1], 36);
  if (!Number.isFinite(t)) return null;
  return Date.now() - t;
}

function keyFromUrl(url) {
  if (typeof url !== 'string') return null;
  const m = /^\/media\/([a-zA-Z0-9._-]+)$/.exec(url);
  return m ? m[1] : null;
}

// Voice message ka url / type sahi hai ya nahi
function validVoice(url, type) {
  if (typeof type !== 'string' || !/^audio\/[a-zA-Z0-9.+-]+$/.test(type)) return false;
  if (keyFromUrl(url)) return true;
  return typeof url === 'string' && /^\/uploads\/[a-zA-Z0-9._-]+$/.test(url);
}

function cleanDuration(x) {
  const d = Number(x);
  return Number.isFinite(d) ? Math.max(0, Math.min(65, Math.round(d))) : 0;
}

// Main account se file ki copy dost wale account mein (pehle se hai to kuch nahi karta)
const backingUp = new Set();

async function copyToFriend(key) {
  if (!backup) return;
  if (await headOrNull(primary, key)) return;

  const obj = await backup.s3.send(new GetObjectCommand({ Bucket: backup.bucket, Key: key }));
  await primary.s3.send(
    new PutObjectCommand({
      Bucket: primary.bucket,
      Key: key,
      Body: obj.Body,
      ContentLength: obj.ContentLength,
      ContentType: obj.ContentType
    })
  );
}

// Purani files (jo sirf dost wale mein hain) ko main mein bachane ke liye
async function copyFriendToMain(key) {
  if (!backup) return;
  if (await headOrNull(backup, key)) return;

  const obj = await primary.s3.send(new GetObjectCommand({ Bucket: primary.bucket, Key: key }));
  await backup.s3.send(
    new PutObjectCommand({
      Bucket: backup.bucket,
      Key: key,
      Body: obj.Body,
      ContentLength: obj.ContentLength,
      ContentType: obj.ContentType
    })
  );
}

// Peeche se (background mein) copy, fail ho to 30 second baad dobara (3 baar tak)
function queueFriendCopy(key, attempt = 1) {
  if (!backup || !key || backingUp.has(key)) return;
  backingUp.add(key);
  copyToFriend(key)
    .catch((err) => {
      console.error('Friend copy failed (' + key + ', try ' + attempt + '):', err.message);
      if (attempt < 3) setTimeout(() => queueFriendCopy(key, attempt + 1), 30 * 1000);
    })
    .finally(() => backingUp.delete(key));
}

// Har ghante: dost wale account ki 2 din se purani file, sirf tab hatao jab main mein
// wahi file (barabar size ki) maujood ho.
let sweeping = false;
async function sweepTemp() {
  if (!backup || sweeping) return;
  sweeping = true;
  let rescued = 0;
  let deleted = 0;
  try {
    let token;
    do {
      const page = await primary.s3.send(
        new ListObjectsV2Command({
          Bucket: primary.bucket,
          ContinuationToken: token,
          MaxKeys: 200
        })
      );
      for (const o of page.Contents || []) {
        try {
          let inMain = await headOrNull(backup, o.Key);
          if (!inMain) {
            // Purani file jo main mein nahi pahunchi thi: pehle main mein bachao
            await copyFriendToMain(o.Key);
            rescued += 1;
            inMain = await headOrNull(backup, o.Key);
          }
          const old = o.LastModified && Date.now() - new Date(o.LastModified).getTime() > TEMP_TTL_MS;
          // Delete tabhi jab main mein file maujood ho aur size bilkul barabar ho
          if (old && inMain && inMain.ContentLength === o.Size) {
            await primary.s3.send(new DeleteObjectCommand({ Bucket: primary.bucket, Key: o.Key }));
            tempSeen.delete(o.Key);
            deleted += 1;
          }
        } catch (err) {
          console.error('Sweep failed for ' + o.Key + ':', err.message);
        }
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    if (rescued || deleted) console.log('Sweep done: saved to main ' + rescued + ', removed ' + deleted);
  } catch (err) {
    console.error('Sweep failed:', err.message);
  } finally {
    sweeping = false;
  }
}

// Kaun si file kahan se dikhani hai (dost wala pehle, nahi to main)
const tempSeen = new Map();
let tempDownUntil = 0;

async function chooseStore(key) {
  if (!backup) return primary;

  const age = keyAge(key);
  if (age !== null && age > TEMP_SERVE_MS) return backup;
  if (Date.now() < tempDownUntil) return backup;

  const seen = tempSeen.get(key);
  if (seen && seen > Date.now()) return primary;

  try {
    const found = await headOrNull(primary, key);
    if (!found) return backup;
    tempSeen.set(key, Date.now() + 50 * 60 * 1000);
    if (tempSeen.size > 5000) tempSeen.delete(tempSeen.keys().next().value);
    return primary;
  } catch (err) {
    // Dost wale account ki limit poori / koi dikkat: 5 minute main se kaam chalao
    console.error('Friend account unavailable, using main for 5 min:', err.message);
    tempDownUntil = Date.now() + 5 * 60 * 1000;
    return backup;
  }
}

// File ko dono accounts se hatao (admin delete ke liye)
async function deleteFromStores(key) {
  for (const store of [tempStore, mainStore]) {
    if (!store) continue;
    try {
      await store.s3.send(new DeleteObjectCommand({ Bucket: store.bucket, Key: key }));
    } catch (err) {
      console.error('B2 delete failed (' + store.label + ', ' + key + '):', err.message);
    }
  }
  tempSeen.delete(key);
}

// ---------- Upload setup ----------
const uploadDir = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const upload = multer({ dest: uploadDir, limits: { fileSize: 100 * 1024 * 1024 } });

app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Seedha upload: phone ko B2 (main account) mein file bhejne ka chhota temporary link do.
// File server se nahi guzarti, isliye Render ka data nahi lagta.
app.post('/presign-upload', async (req, res) => {
  if (!uploadStore) return res.status(503).json({ error: 'B2 not configured' });

  const { type, name, secret } = req.body || {};
  if (typeof type !== 'string' || !/^(image|video|audio)\/[a-zA-Z0-9.+-]+$/.test(type)) {
    return res.status(400).json({ error: 'Bad type' });
  }

  try {
    const ext = path
      .extname(typeof name === 'string' ? name : '')
      .toLowerCase()
      .replace(/[^a-z0-9.]/g, '')
      .slice(0, 10);
    const key = (secret === true ? 'secret-' : 'normal-') + makeId() + ext;

    const uploadUrl = await getSignedUrl(
      uploadStore.s3,
      new PutObjectCommand({ Bucket: uploadStore.bucket, Key: key, ContentType: type }),
      { expiresIn: 600 }
    );

    res.json({ uploadUrl, url: '/media/' + key, key, type });
  } catch (err) {
    console.error('Presign failed:', err.message);
    res.status(500).json({ error: 'Presign failed' });
  }
});

// Purana tareeka (backup ke liye): file server se hokar B2 jati hai
app.post('/upload', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' });

  if (!uploadStore) {
    return res.json({
      url: '/uploads/' + req.file.filename,
      type: req.file.mimetype
    });
  }

  try {
    const ext = path
      .extname(req.file.originalname || '')
      .toLowerCase()
      .replace(/[^a-z0-9.]/g, '')
      .slice(0, 10);
    const key = (req.query.secret === '1' ? 'secret-' : 'normal-') + makeId() + ext;

    await uploadStore.s3.send(
      new PutObjectCommand({
        Bucket: uploadStore.bucket,
        Key: key,
        Body: fs.createReadStream(req.file.path),
        ContentLength: req.file.size,
        ContentType: req.file.mimetype
      })
    );

    res.json({ url: '/media/' + key, type: req.file.mimetype });
    queueFriendCopy(key);
  } catch (err) {
    console.error('B2 upload failed:', err.message);
    res.status(500).json({ error: 'Upload failed' });
  } finally {
    fs.unlink(req.file.path, () => {});
  }
});

// B2 ki private file dikhane ke liye: ek ghante ka temporary link
// Pehle dost wala account, wahan na mile (2 din se purani) ya limit poori ho to main account
app.get('/media/:key', async (req, res) => {
  if (!primary) return res.status(404).end();
  const key = req.params.key;
  if (!/^[a-zA-Z0-9._-]+$/.test(key)) return res.status(400).end();
  try {
    const store = await chooseStore(key);
    const url = await getSignedUrl(
      store.s3,
      new GetObjectCommand({ Bucket: store.bucket, Key: key }),
      { expiresIn: 3600 }
    );
    res.set('Cache-Control', 'private, max-age=3000');
    res.redirect(url);
  } catch (err) {
    console.error('Media link failed:', err.message);
    res.status(500).end();
  }
});

// Call ke liye STUN (aur chaho to TURN) servers
app.get('/ice-config', (req, res) => {
  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ];
  if (process.env.TURN_URL && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    iceServers.push({
      urls: process.env.TURN_URL.split(','),
      username: process.env.TURN_USERNAME,
      credential: process.env.TURN_CREDENTIAL
    });
  }
  res.json({ iceServers });
});

// ---------- Helpers ----------
function makeId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function roomRef(roomCode) {
  return db.collection('rooms').doc(encodeURIComponent(roomCode));
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function checkPassword(password, salt, savedHash) {
  const a = Buffer.from(hashPassword(password, salt), 'hex');
  const b = Buffer.from(savedHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Admin password: Render ke Environment Variable ADMIN_PASSWORD mein rakha hai, code mein nahi
function adminOk(password) {
  const real = process.env.ADMIN_PASSWORD;
  if (!real || typeof password !== 'string') return false;
  const a = crypto.createHash('sha256').update(password).digest();
  const b = crypto.createHash('sha256').update(real).digest();
  return crypto.timingSafeEqual(a, b);
}

// Admin password jaanch (5 galat par 1 minute ka lock). Sahi ho to true.
function checkAdmin(socket, password) {
  if (Date.now() < socket.data.adminLockUntil) {
    socket.emit('admin-error', 'Bahut galat try ho gaye, thodi der baad try karo');
    return false;
  }
  if (!process.env.ADMIN_PASSWORD) {
    socket.emit('admin-error', 'Admin password abhi set nahi hai');
    return false;
  }
  if (!adminOk(password)) {
    socket.data.adminFails += 1;
    if (socket.data.adminFails >= 5) {
      socket.data.adminLockUntil = Date.now() + 60 * 1000;
      socket.data.adminFails = 0;
    }
    socket.emit('admin-error', 'Galat admin password');
    return false;
  }
  socket.data.adminFails = 0;
  return true;
}

// Kaun si rooms permanent hain (baar baar database na dekhna pade)
const permanentRooms = new Map();

async function isPermanent(roomCode) {
  if (!db) return false;
  if (permanentRooms.has(roomCode)) return permanentRooms.get(roomCode);
  const snap = await roomRef(roomCode).get();
  const value = snap.exists && snap.data().permanent === true;
  permanentRooms.set(roomCode, value);
  return value;
}

async function saveSecretMessage(roomCode, msg) {
  if (!db) return;
  try {
    await roomRef(roomCode).collection('secretMessages').doc(msg.id).set(msg);
  } catch (err) {
    console.error('Secret message save failed:', err.message);
  }
}

// Secret chat ki saari media ki alag list (media button ke liye). Voice message isme nahi aata.
async function saveSecretMedia(roomCode, msg) {
  if (!db) return;
  try {
    await roomRef(roomCode).collection('secretMedia').doc(msg.id).set({
      id: msg.id,
      name: msg.name,
      url: msg.url,
      type: msg.type,
      ts: msg.ts
    });
  } catch (err) {
    console.error('Secret media save failed:', err.message);
  }
}

// Sirf un sockets ko bhejo jo isi room mein secret chat unlock kar chuke hain
function emitToUnlocked(roomCode, event, payload, exceptSocket) {
  for (const [, s] of io.sockets.sockets) {
    if (exceptSocket && s.id === exceptSocket.id) continue;
    if (s.data.roomCode === roomCode && s.data.unlocked) {
      s.emit(event, payload);
    }
  }
}

// Room mein kaun-kaun hai (naam unique), database mein kuch save nahi hota
function rosterOf(roomCode, excludeId) {
  const names = new Set();
  for (const [, s] of io.sockets.sockets) {
    if (s.id === excludeId) continue;
    if (s.data.roomCode === roomCode && s.data.name) names.add(s.data.name);
  }
  return [...names];
}

function broadcastRoster(roomCode, excludeId) {
  const names = rosterOf(roomCode, excludeId);
  io.to(roomCode).emit('room-members', { count: names.length, names });
}

// Normal chat ke text messages kisne bheje (edit ke time check karne ke liye).
const normalMessageOwners = new Map();
const MAX_TRACKED_MESSAGES = 5000;
const MAX_MESSAGE_LENGTH = 2000;

function trackNormalMessage(id, roomCode, name) {
  normalMessageOwners.set(id, { roomCode, name });
  if (normalMessageOwners.size > MAX_TRACKED_MESSAGES) {
    const oldestKey = normalMessageOwners.keys().next().value;
    normalMessageOwners.delete(oldestKey);
  }
}

// "left the room" ka message thodi der ruk kar jata hai
const LEAVE_GRACE_MS = 8000;
const leaveTimers = new Map();
const leftAnnounced = new Set();

function leaveKey(roomCode, name) {
  return roomCode + '|' + name;
}

// Koi room mein aaya / gaya: chat mein line + upar chhota notification (normal aur secret dono mein dikhta hai)
function announcePresence(roomCode, name, kind) {
  io.to(roomCode).emit('system-message', `${name} ${kind === 'join' ? 'joined' : 'left'} the room`);
  io.to(roomCode).emit('presence', { name, kind });
}

// ---------- Notes / points helpers ----------
function pointsUserRef(roomCode, name) {
  return roomRef(roomCode).collection('pointsUsers').doc(encodeURIComponent(name));
}

// Jo database mein pehle se dikh chuke hain (baar baar read na ho)
const pointsKnown = new Set();

// Secret room mein jo bhi aata hai uska points box ban jata hai.
// Delete kiya hua user dobara kabhi nahi banta (uska nishan database mein rehta hai).
async function registerPointsUser(roomCode, name) {
  if (!db || typeof name !== 'string' || !name || name.length > 100) return;
  const key = leaveKey(roomCode, name);
  if (pointsKnown.has(key)) return;
  try {
    const ref = pointsUserRef(roomCode, name);
    const snap = await ref.get();
    if (!snap.exists) await ref.set({ name, points: 0 });
    pointsKnown.add(key);
  } catch (err) {
    console.error('Points user save failed:', err.message);
  }
}

async function deleteCollection(colRef) {
  while (true) {
    const snap = await colRef.limit(400).get();
    if (snap.empty) return;
    const batch = db.batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }
}

// ---------- Call helpers ----------
function callTarget(socket, targetId) {
  if (typeof targetId !== 'string') return null;
  const target = io.sockets.sockets.get(targetId);
  if (!target || !socket.data.roomCode || target.data.roomCode !== socket.data.roomCode) return null;
  const secret = socket.data.callSecret || target.data.callSecret;
  if (secret && !(socket.data.unlocked && target.data.unlocked)) return null;
  return target;
}

function endCall(socket) {
  const peerId = socket.data.callPeer;
  socket.data.callPeer = null;
  socket.data.callSecret = false;
  if (!peerId) return;
  const peer = io.sockets.sockets.get(peerId);
  if (peer) {
    peer.data.callPeer = null;
    peer.data.callSecret = false;
    peer.emit('call-ended', { from: socket.id });
  }
}

function emitToOthersForCall(socket, isSecret, event, payload) {
  const { roomCode } = socket.data;
  for (const [, s] of io.sockets.sockets) {
    if (s.id === socket.id || s.data.roomCode !== roomCode) continue;
    if (isSecret && !s.data.unlocked) continue;
    s.emit(event, payload);
  }
}

// ---------- Sockets ----------
io.on('connection', (socket) => {
  socket.data.failedAttempts = 0;
  socket.data.lockUntil = 0;
  socket.data.unlocked = false;
  socket.data.callPeer = null;
  socket.data.callSecret = false;
  socket.data.adminFails = 0;
  socket.data.adminLockUntil = 0;

  socket.on('join-room', async ({ name, roomCode, rejoin }) => {
    socket.join(roomCode);
    socket.data.name = name;
    socket.data.roomCode = roomCode;
    socket.data.unlocked = false;

    const key = leaveKey(roomCode, name);
    let announce = !rejoin;
    const timer = leaveTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      leaveTimers.delete(key);
      if (!rejoin) announcePresence(roomCode, name, 'leave');
    }
    if (leftAnnounced.delete(key)) announce = true;
    if (announce) announcePresence(roomCode, name, 'join');

    broadcastRoster(roomCode);

    try {
      socket.emit('room-info', { permanent: await isPermanent(roomCode) });
    } catch (err) {
      console.error('Room check failed:', err.message);
      socket.emit('room-info', { permanent: false });
    }
  });

  socket.on('make-permanent', async ({ password }) => {
    const { roomCode } = socket.data;
    if (!roomCode) return;
    if (!db) return socket.emit('permanent-error', 'Permanent room abhi available nahi hai');
    if (typeof password !== 'string' || password.length < 4) {
      return socket.emit('permanent-error', 'Password kam se kam 4 characters ka rakho');
    }
    try {
      if (await isPermanent(roomCode)) {
        return socket.emit('permanent-error', 'Ye room pehle se permanent hai');
      }
      const salt = crypto.randomBytes(16).toString('hex');
      await roomRef(roomCode).set({
        permanent: true,
        salt,
        passwordHash: hashPassword(password, salt),
        createdAt: Date.now()
      });
      permanentRooms.set(roomCode, true);
      io.to(roomCode).emit('room-info', { permanent: true });
      io.to(roomCode).emit('system-message', 'Ye room ab permanent hai');
    } catch (err) {
      console.error('Make permanent failed:', err.message);
      socket.emit('permanent-error', 'Kuch gadbad hui, dobara try karo');
    }
  });

  socket.on('unlock-history', async ({ password }) => {
    const { roomCode } = socket.data;
    if (!roomCode || !db) return;

    if (Date.now() < socket.data.lockUntil) {
      return socket.emit('history-error', 'Bahut galat try ho gaye, thodi der baad try karo');
    }

    try {
      const snap = await roomRef(roomCode).get();
      if (!snap.exists || snap.data().permanent !== true) {
        return socket.emit('history-error', 'Ye room permanent nahi hai');
      }
      const { salt, passwordHash } = snap.data();

      if (typeof password !== 'string' || !checkPassword(password, salt, passwordHash)) {
        socket.data.failedAttempts += 1;
        if (socket.data.failedAttempts >= 5) {
          socket.data.lockUntil = Date.now() + 60 * 1000;
          socket.data.failedAttempts = 0;
        }
        return socket.emit('history-error', 'Galat password');
      }

      socket.data.failedAttempts = 0;
      socket.data.unlocked = true;

      // Notes ke liye is user ka points box (pehli baar ho to)
      await registerPointsUser(roomCode, socket.data.name);

      const msgs = await roomRef(roomCode)
        .collection('secretMessages')
        .orderBy('ts', 'desc')
        .limit(HISTORY_PAGE)
        .get();
      const history = msgs.docs.map((d) => d.data()).reverse();
      socket.emit('history', history);
    } catch (err) {
      console.error('History load failed:', err.message);
      socket.emit('history-error', 'History load nahi ho payi');
    }
  });

  // Upar scroll karne par aur purane secret messages
  socket.on('load-more-history', async ({ before } = {}) => {
    const { roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked || !db) return;
    if (typeof before !== 'number') return socket.emit('history-more-error');

    try {
      const msgs = await roomRef(roomCode)
        .collection('secretMessages')
        .where('ts', '<', before)
        .orderBy('ts', 'desc')
        .limit(HISTORY_PAGE)
        .get();
      socket.emit('history-more', msgs.docs.map((d) => d.data()).reverse());
    } catch (err) {
      console.error('More history failed:', err.message);
      socket.emit('history-more-error');
    }
  });

  // Secret chat ki media ki list, MEDIA_PAGE ki kishton mein
  socket.on('get-media', async ({ before } = {}) => {
    const { roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked || !db) return;
    const append = typeof before === 'number';
    try {
      let q = roomRef(roomCode).collection('secretMedia');
      if (append) q = q.where('ts', '<', before);
      const snap = await q.orderBy('ts', 'desc').limit(MEDIA_PAGE).get();
      const items = snap.docs.map((d) => d.data());
      socket.emit('media-list', { items, append, done: items.length < MEDIA_PAGE });
    } catch (err) {
      console.error('Media list failed:', err.message);
      socket.emit('media-list', { items: [], append, done: true });
    }
  });

  // Secret media delete: koi bhi chun sakta hai, delete admin password se hota hai.
  // File dono B2 accounts se aur Firebase se, sab jagah se hat jati hai.
  socket.on('delete-secret-media', async ({ ids, password } = {}) => {
    const { name, roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked || !db) return;
    if (!Array.isArray(ids) || !ids.length || ids.length > 50) return;
    if (!checkAdmin(socket, password)) return;

    let count = 0;
    for (const id of ids) {
      if (typeof id !== 'string' || id.length > 60) continue;
      try {
        const ref = roomRef(roomCode).collection('secretMedia').doc(id);
        const snap = await ref.get();
        if (!snap.exists) continue;
        const key = keyFromUrl(snap.data().url);
        if (key) await deleteFromStores(key);
        await ref.delete();
        await roomRef(roomCode).collection('secretMessages').doc(id).delete();
        emitToUnlocked(roomCode, 'secret-media-deleted', { id });
        count += 1;
      } catch (err) {
        console.error('Delete media failed:', err.message);
      }
    }
    if (count) {
      emitToUnlocked(roomCode, 'secret-notice', { text: name + ' ने ' + count + ' मीडिया डिलीट की' }, socket);
    }
    socket.emit('admin-ok');
  });

  // Voice message delete (normal aur secret dono chat), admin password se
  socket.on('delete-voice', async ({ id, url, secret, password } = {}) => {
    const { name, roomCode, unlocked } = socket.data;
    if (!roomCode || typeof id !== 'string' || id.length > 60) return;
    const isSecret = secret === true;
    if (isSecret && (!unlocked || !db)) return;
    if (!checkAdmin(socket, password)) return;

    try {
      let key = null;
      if (isSecret) {
        const ref = roomRef(roomCode).collection('secretMessages').doc(id);
        const snap = await ref.get();
        if (!snap.exists || snap.data().kind !== 'voice') return socket.emit('admin-ok');
        key = keyFromUrl(snap.data().url);
        await ref.delete();
      } else {
        key = keyFromUrl(url);
        if (!key || key.indexOf('normal-') !== 0) {
          return socket.emit('admin-error', 'Ye voice delete nahi ho sakti');
        }
      }
      if (key) await deleteFromStores(key);

      if (isSecret) {
        emitToUnlocked(roomCode, 'secret-media-deleted', { id });
        emitToUnlocked(roomCode, 'secret-notice', { text: name + ' ने एक वॉइस मैसेज डिलीट किया' }, socket);
      } else {
        io.to(roomCode).emit('voice-deleted', { id });
      }
      socket.emit('admin-ok');
    } catch (err) {
      console.error('Delete voice failed:', err.message);
      socket.emit('admin-error', 'Delete nahi ho paya, dobara try karo');
    }
  });

  // Secret chat se normal chat mein jaana: baaki secret walon ko ek minute ki suchna
  // (ye kahin save nahi hoti)
  socket.on('secret-left', () => {
    const { name, roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked) return;
    socket.data.unlocked = false;
    emitToUnlocked(roomCode, 'secret-notice', { text: name + ' नॉर्मल चैट में चला गया' }, socket);
  });

  // ---------- Notes: points + shared notes (sirf secret chat mein, sab Firebase mein) ----------

  // Points boxes + abhi pending / denied requests
  socket.on('points-get', async () => {
    const { name, roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked || !db) return;
    try {
      const usersSnap = await roomRef(roomCode).collection('pointsUsers').get();
      const users = usersSnap.docs
        .map((d) => d.data())
        .filter((u) => u.deleted !== true)
        .map((u) => ({ name: u.name, points: u.points || 0 }))
        .sort((a, b) => a.name.localeCompare(b.name));

      const reqSnap = await roomRef(roomCode)
        .collection('pointRequests')
        .where('status', 'in', ['pending', 'denied'])
        .get();
      const requests = reqSnap.docs
        .map((d) => d.data())
        .filter((r) => r.status === 'pending' || r.by === name)
        .sort((a, b) => a.ts - b.ts)
        .slice(-50);

      socket.emit('points-data', { users, requests });
    } catch (err) {
      console.error('Points load failed:', err.message);
      socket.emit('points-error', 'Points load nahi ho paye');
    }
  });

  // Point badhane / ghatane ki request (reason ke saath), baaki logon ko jaati hai
  socket.on('points-request', async ({ target, delta, reason } = {}) => {
    const { name, roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked || !db) return;
    if (typeof target !== 'string' || (delta !== 1 && delta !== -1) || typeof reason !== 'string') return;

    const text = reason.trim().slice(0, 200);
    if (!text) return socket.emit('points-error', 'Reason likhna zaroori hai');

    try {
      const uSnap = await pointsUserRef(roomCode, target).get();
      if (!uSnap.exists || uSnap.data().deleted === true) {
        return socket.emit('points-error', 'Ye points box nahi mila');
      }
      const req = {
        id: makeId(),
        target: uSnap.data().name,
        delta,
        reason: text,
        by: name,
        status: 'pending',
        ts: Date.now()
      };
      await roomRef(roomCode).collection('pointRequests').doc(req.id).set(req);
      emitToUnlocked(roomCode, 'points-new-request', req);
    } catch (err) {
      console.error('Points request failed:', err.message);
      socket.emit('points-error', 'Request nahi ja payi');
    }
  });

  // Dusra koi ek approve kare to point badalta hai; mana kare to requester ko "Denied"
  socket.on('points-decide', async ({ id, approve } = {}) => {
    const { name, roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked || !db || typeof id !== 'string' || id.length > 60) return;

    const reqRef = roomRef(roomCode).collection('pointRequests').doc(id);
    try {
      let result = null;
      await db.runTransaction(async (t) => {
        result = null;
        const snap = await t.get(reqRef);
        if (!snap.exists) return;
        const r = snap.data();
        if (r.status !== 'pending' || r.by === name) return;

        if (approve === true) {
          const uRef = pointsUserRef(roomCode, r.target);
          const uSnap = await t.get(uRef);
          if (!uSnap.exists || uSnap.data().deleted === true) return;
          const next = (uSnap.data().points || 0) + r.delta;
          const entry = {
            id: makeId(),
            target: r.target,
            delta: r.delta,
            reason: r.reason,
            by: r.by,
            approvedBy: name,
            ts: Date.now()
          };
          t.update(uRef, { points: next });
          t.set(uRef.collection('history').doc(entry.id), entry);
          t.update(reqRef, { status: 'approved', decidedBy: name, decidedAt: entry.ts });
          result = { id, approved: true, target: r.target, points: next, entry };
        } else {
          t.update(reqRef, { status: 'denied', decidedBy: name, decidedAt: Date.now() });
          result = { id, approved: false, target: r.target };
        }
      });

      if (result) {
        result.decidedBy = name;
        emitToUnlocked(roomCode, 'points-decided', result);
      } else {
        socket.emit('points-decided', { id, gone: true });
      }
    } catch (err) {
      console.error('Points decide failed:', err.message);
      socket.emit('points-error', 'Kuch gadbad hui, dobara try karo');
    }
  });

  // Requester ne "Denied" wala card dekh liya
  socket.on('points-dismiss', async ({ id } = {}) => {
    const { name, roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked || !db || typeof id !== 'string' || id.length > 60) return;
    try {
      const ref = roomRef(roomCode).collection('pointRequests').doc(id);
      const snap = await ref.get();
      if (!snap.exists) return;
      const r = snap.data();
      if (r.by !== name || r.status !== 'denied') return;
      await ref.update({ status: 'denied-seen' });
    } catch (err) {
      console.error('Points dismiss failed:', err.message);
    }
  });

  // Kisi ek user ki point history (naye se purane)
  socket.on('points-history', async ({ name: who, before } = {}) => {
    const { roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked || !db || typeof who !== 'string' || !who) return;
    const append = typeof before === 'number';
    try {
      let q = pointsUserRef(roomCode, who).collection('history');
      if (append) q = q.where('ts', '<', before);
      const snap = await q.orderBy('ts', 'desc').limit(POINTS_HISTORY_PAGE).get();
      const items = snap.docs.map((d) => d.data());
      socket.emit('points-history-list', {
        name: who,
        items,
        append,
        done: items.length < POINTS_HISTORY_PAGE
      });
    } catch (err) {
      console.error('Points history failed:', err.message);
      socket.emit('points-history-list', { name: who, items: [], append, done: true });
    }
  });

  // Admin: kisi ka points box (aur uski history, reasons, requests) hamesha ke liye hatao
  socket.on('points-delete-user', async ({ name: who, password } = {}) => {
    const { roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked || !db || typeof who !== 'string' || !who) return;

    if (Date.now() < socket.data.adminLockUntil) {
      return socket.emit('admin-error', 'Bahut galat try ho gaye, thodi der baad try karo');
    }
    if (!process.env.ADMIN_PASSWORD) {
      return socket.emit('admin-error', 'Admin password abhi set nahi hai');
    }
    if (!adminOk(password)) {
      socket.data.adminFails += 1;
      if (socket.data.adminFails >= 5) {
        socket.data.adminLockUntil = Date.now() + 60 * 1000;
        socket.data.adminFails = 0;
      }
      return socket.emit('admin-error', 'Chalaki mat karo');
    }
    socket.data.adminFails = 0;

    try {
      const uRef = pointsUserRef(roomCode, who);
      const snap = await uRef.get();
      if (!snap.exists || snap.data().deleted === true) {
        return socket.emit('admin-error', 'Ye box pehle hi hat chuka hai');
      }
      const target = snap.data().name;

      await deleteCollection(uRef.collection('history'));
      const reqs = await roomRef(roomCode)
        .collection('pointRequests')
        .where('target', '==', target)
        .get();
      if (!reqs.empty) {
        const batch = db.batch();
        reqs.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
      }
      // Nishan chhod do taaki ye user dobara kabhi na bane
      await uRef.set({ name: target, points: 0, deleted: true });

      emitToUnlocked(roomCode, 'points-user-deleted', { name: target });
    } catch (err) {
      console.error('Points user delete failed:', err.message);
      socket.emit('admin-error', 'Delete nahi ho paya, dobara try karo');
    }
  });

  // Shared notes: koi bhi kuch bhi likh sakta hai (delete nahi hota)
  socket.on('notes-get', async () => {
    const { roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked || !db) return;
    try {
      const snap = await roomRef(roomCode)
        .collection('notes')
        .orderBy('ts', 'desc')
        .limit(NOTES_LIMIT)
        .get();
      socket.emit('notes-list', snap.docs.map((d) => d.data()).reverse());
    } catch (err) {
      console.error('Notes load failed:', err.message);
      socket.emit('notes-list', []);
    }
  });

  socket.on('note-add', async ({ text } = {}) => {
    const { name, roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked || !db || typeof text !== 'string') return;
    const t = text.trim().slice(0, 1000);
    if (!t) return;
    try {
      const note = { id: makeId(), by: name, text: t, ts: Date.now() };
      await roomRef(roomCode).collection('notes').doc(note.id).set(note);
      emitToUnlocked(roomCode, 'note-added', note);
    } catch (err) {
      console.error('Note save failed:', err.message);
      socket.emit('points-error', 'Note save nahi hua');
    }
  });

  socket.on('typing', () => {
    const { name, roomCode } = socket.data;
    if (roomCode) socket.to(roomCode).emit('typing', { name });
  });

  socket.on('stop-typing', () => {
    const { name, roomCode } = socket.data;
    if (roomCode) socket.to(roomCode).emit('stop-typing', { name });
  });

  socket.on('secret-typing', () => {
    const { name, roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked) return;
    emitToUnlocked(roomCode, 'secret-typing', { name }, socket);
  });

  socket.on('secret-stop-typing', () => {
    const { name, roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked) return;
    emitToUnlocked(roomCode, 'secret-stop-typing', { name }, socket);
  });

  socket.on('chat-message', (data) => {
    const { name, roomCode } = socket.data;
    if (!roomCode) return;

    const isObj = typeof data === 'object' && data !== null;
    const message = isObj ? data.message : data;
    const replyTo = isObj ? (data.replyTo || null) : null;

    const id = makeId();
    trackNormalMessage(id, roomCode, name);
    io.to(roomCode).emit('chat-message', { id, name, message, replyTo });
  });

  socket.on('edit-message', ({ id, newText } = {}) => {
    const { name, roomCode } = socket.data;
    if (!roomCode || typeof id !== 'string' || typeof newText !== 'string') return;

    const text = newText.trim().slice(0, MAX_MESSAGE_LENGTH);
    if (!text) return;

    const owner = normalMessageOwners.get(id);
    if (!owner || owner.roomCode !== roomCode || owner.name !== name) return;

    io.to(roomCode).emit('message-edited', { id, newText: text });
  });

  socket.on('heart', ({ id, on } = {}) => {
    const { name, roomCode } = socket.data;
    if (!roomCode || typeof id !== 'string' || id.length > 60 || typeof on !== 'boolean') return;
    io.to(roomCode).emit('heart', { id, name, on });
  });

  socket.on('media-message', ({ url, type, replyTo }) => {
    const { name, roomCode } = socket.data;
    if (!roomCode) return;

    io.to(roomCode).emit('media-message', {
      id: makeId(),
      name,
      url,
      type,
      replyTo: replyTo || null
    });

    // Upload poora ho chuka hai (main mein): ab dost wale account mein 2 din ki copy banao
    queueFriendCopy(keyFromUrl(url));
  });

  // Normal chat ka voice message
  socket.on('voice-message', ({ url, type, duration, replyTo } = {}) => {
    const { name, roomCode } = socket.data;
    if (!roomCode || !validVoice(url, type)) return;

    io.to(roomCode).emit('voice-message', {
      id: makeId(),
      name,
      url,
      type,
      duration: cleanDuration(duration),
      replyTo: replyTo || null
    });

    queueFriendCopy(keyFromUrl(url));
  });

  socket.on('secret-message', (data) => {
    const { name, roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked) return;

    const isObj = typeof data === 'object' && data !== null;
    const message = isObj ? data.message : data;
    const replyTo = isObj ? (data.replyTo || null) : null;

    const msg = { id: makeId(), name, message, replyTo, kind: 'text', ts: Date.now() };

    emitToUnlocked(roomCode, 'secret-message', msg);
    saveSecretMessage(roomCode, msg);
  });

  socket.on('edit-secret-message', async ({ id, newText } = {}) => {
    const { name, roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked || !db) return;
    if (typeof id !== 'string' || typeof newText !== 'string') return;

    const text = newText.trim().slice(0, MAX_MESSAGE_LENGTH);
    if (!text) return;

    try {
      const ref = roomRef(roomCode).collection('secretMessages').doc(id);
      const snap = await ref.get();
      if (!snap.exists) return;

      const data = snap.data();
      if (data.kind !== 'text' || data.name !== name) return;

      await ref.update({ message: text, edited: true });

      emitToUnlocked(roomCode, 'secret-message-edited', { id, newText: text });
    } catch (err) {
      console.error('Secret message edit failed:', err.message);
    }
  });

  socket.on('secret-heart', async ({ id, on } = {}) => {
    const { name, roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked || !db) return;
    if (typeof id !== 'string' || id.length > 60 || typeof on !== 'boolean') return;

    try {
      const ref = roomRef(roomCode).collection('secretMessages').doc(id);
      const snap = await ref.get();
      if (!snap.exists) return;

      const FieldValue = admin.firestore.FieldValue;
      await ref.update({
        hearts: on ? FieldValue.arrayUnion(name) : FieldValue.arrayRemove(name)
      });

      emitToUnlocked(roomCode, 'secret-heart', { id, name, on });
    } catch (err) {
      console.error('Secret heart failed:', err.message);
    }
  });

  socket.on('secret-media-message', ({ url, type, replyTo }) => {
    const { name, roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked) return;

    const msg = { id: makeId(), name, url, type, replyTo: replyTo || null, kind: 'media', ts: Date.now() };

    emitToUnlocked(roomCode, 'secret-message', msg);
    saveSecretMessage(roomCode, msg);
    saveSecretMedia(roomCode, msg);

    // Upload poora ho chuka hai (main mein): ab dost wale account mein 2 din ki copy banao
    queueFriendCopy(keyFromUrl(url));
  });

  // Secret chat ka voice message (media list / gallery mein nahi aata)
  socket.on('secret-voice-message', ({ url, type, duration, replyTo } = {}) => {
    const { name, roomCode, unlocked } = socket.data;
    if (!roomCode || !unlocked || !validVoice(url, type)) return;

    const msg = {
      id: makeId(),
      name,
      url,
      type,
      duration: cleanDuration(duration),
      replyTo: replyTo || null,
      kind: 'voice',
      ts: Date.now()
    };

    emitToUnlocked(roomCode, 'secret-message', msg);
    saveSecretMessage(roomCode, msg);

    queueFriendCopy(keyFromUrl(url));
  });

  // ---------- Call (audio / video) ----------
  socket.on('call-start', ({ secret } = {}) => {
    const { name, roomCode, unlocked } = socket.data;
    if (!roomCode || socket.data.callPeer) return;
    const isSecret = secret === true;
    if (isSecret && !unlocked) return;

    socket.data.callSecret = isSecret;
    emitToOthersForCall(socket, isSecret, 'incoming-call', {
      from: socket.id,
      name,
      secret: isSecret
    });
  });

  socket.on('call-cancel', () => {
    if (!socket.data.roomCode || socket.data.callPeer) return;
    emitToOthersForCall(socket, socket.data.callSecret, 'call-cancelled', { from: socket.id });
    socket.data.callSecret = false;
  });

  socket.on('call-response', ({ to, accepted } = {}) => {
    const caller = callTarget(socket, to);
    if (!caller) return;

    if (accepted !== true) {
      caller.emit('call-response', { from: socket.id, accepted: false });
      return;
    }

    if (caller.data.callPeer || socket.data.callPeer) {
      socket.emit('call-ended', { from: to, busy: true });
      return;
    }

    caller.data.callPeer = socket.id;
    socket.data.callPeer = caller.id;
    socket.data.callSecret = caller.data.callSecret;
    caller.emit('call-response', { from: socket.id, name: socket.data.name, accepted: true });
  });

  socket.on('call-signal', ({ to, data } = {}) => {
    if (socket.data.callPeer !== to) return;
    const target = callTarget(socket, to);
    if (!target) return;
    target.emit('call-signal', { from: socket.id, data });
  });

  socket.on('call-end', () => endCall(socket));

  socket.on('disconnect', () => {
    endCall(socket);

    const { name, roomCode } = socket.data;
    if (!roomCode) return;

    socket.to(roomCode).emit('stop-typing', { name });
    emitToUnlocked(roomCode, 'secret-stop-typing', { name }, socket);
    broadcastRoster(roomCode, socket.id);

    let stillHere = false;
    for (const [, s] of io.sockets.sockets) {
      if (s.id !== socket.id && s.data.roomCode === roomCode && s.data.name === name) {
        stillHere = true;
        break;
      }
    }
    if (stillHere) return;

    const key = leaveKey(roomCode, name);
    if (leaveTimers.has(key)) clearTimeout(leaveTimers.get(key));
    leaveTimers.set(key, setTimeout(() => {
      leaveTimers.delete(key);
      leftAnnounced.add(key);
      announcePresence(roomCode, name, 'leave');
    }, LEAVE_GRACE_MS));
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);

  // Dost wale account ki safai: start ke 1 minute baad, phir har ghante
  if (backup) {
    setTimeout(sweepTemp, 60 * 1000);
    setInterval(sweepTemp, SWEEP_EVERY_MS);
  }
});
