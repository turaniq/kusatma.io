// index.js — Kuşatma.io sunucusu. Express statik dosya + auth route'ları sunar,
// ws WebSocket bağlantılarını yönetir (oturum çerezini okumak için manuel upgrade).

const path = require('path');
const http = require('http');
const express = require('express');
const WebSocket = require('ws');

const { Room, genRoomCode, MAX_SLOTS } = require('./server/room');
const db = require('./server/db');
const auth = require('./server/auth');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true });

const PORT = process.env.PORT || 3000;
const DISCONNECT_GRACE_MS = 90 * 1000; // lobide bağlantı koparsa bu süre sonra oyuncu tamamen düşer
const ROOM_MAX_AGE_MS = 3 * 60 * 60 * 1000; // 3 saat sonra boş/eski odaları temizle

/** @type {Map<string, Room>} */
const rooms = new Map();
const pendingRemoval = new Map(); // playerId -> timeoutHandle

/* ============================================================
   EXPRESS ROUTE'LARI
   ============================================================ */

app.get('/healthz', (req, res) => {
  res.json({ ok: true, rooms: rooms.size, dbEnabled: db.isReady() });
});

app.get('/auth/google', auth.handleGoogleStart);
app.get('/auth/google/callback', auth.handleGoogleCallback);
app.get('/auth/logout', auth.handleLogout);
app.get('/api/me', auth.handleMe);
app.get('/api/leaderboard', auth.handleLeaderboard);

app.use(express.static(path.join(__dirname, 'public')));

/* ============================================================
   YARDIMCI FONKSİYONLAR
   ============================================================ */

function genPlayerId() {
  return 'pl_' + Math.random().toString(36).slice(2, 11);
}

function safeName(raw) {
  return String(raw || '').trim().slice(0, 16);
}

function sendJSON(ws, obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function createRoom(isSolo) {
  let code = genRoomCode();
  let attempts = 0;
  while (rooms.has(code) && attempts < 12) { code = genRoomCode(); attempts++; }
  const room = new Room(code, { isSolo });
  rooms.set(code, room);
  return room;
}

function scheduleRoomCleanupCheck(room) {
  if (room.players.length === 0) {
    room.destroy();
    rooms.delete(room.code);
  }
}

function broadcastLobby(room) {
  const view = room.publicLobbyView();
  for (const p of room.players) {
    if (!p.isBot) sendJSON(p.ws, { type: 'lobbyUpdate', room: view });
  }
}

/* ============================================================
   WEBSOCKET — manuel upgrade (oturum çerezini okumak için)
   ============================================================ */

server.on('upgrade', (request, socket, head) => {
  const userId = auth.getUserIdFromRequest(request);
  wss.handleUpgrade(request, socket, head, (ws) => {
    ws.__userId = userId; // giriş yapılmamışsa null
    wss.emit('connection', ws, request);
  });
});

wss.on('connection', (ws) => {
  let myPlayerId = null;
  let myRoomCode = null;
  const myUserId = ws.__userId || null;

  ws.on('message', (raw, isBinary) => {
    if (isBinary) return; // istemciden ikili mesaj beklemiyoruz, görmezden gel
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (e) {
      return;
    }

    const { type } = msg;

    if (type === 'createRoom') {
      const name = safeName(msg.name);
      if (!name) return sendJSON(ws, { type: 'error', error: 'Komutan adı gerekli.' });

      const room = createRoom(!!msg.solo);
      const playerId = genPlayerId();
      room.addPlayer({ playerId, ws, name, isBot: false, userId: myUserId });
      myPlayerId = playerId;
      myRoomCode = room.code;

      sendJSON(ws, { type: 'roomCreated', roomCode: room.code, playerId, isSolo: room.isSolo });

      if (room.isSolo) {
        const res = room.start();
        if (!res.ok) sendJSON(ws, { type: 'error', error: res.error });
      } else {
        broadcastLobby(room);
      }
      return;
    }

    if (type === 'joinRoom') {
      const code = String(msg.code || '').trim().toUpperCase();
      const name = safeName(msg.name);
      const room = rooms.get(code);

      if (!room) return sendJSON(ws, { type: 'error', error: 'Bu kodla bir oda bulunamadı.' });
      if (!name) return sendJSON(ws, { type: 'error', error: 'Komutan adı gerekli.' });
      if (room.status !== 'lobby') return sendJSON(ws, { type: 'error', error: 'Bu oyun zaten başlamış.' });
      if (room.humanCount() >= MAX_SLOTS) return sendJSON(ws, { type: 'error', error: 'Oda dolu.' });
      if (room.players.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
        return sendJSON(ws, { type: 'error', error: 'Bu isim odada zaten kullanılıyor.' });
      }

      const playerId = genPlayerId();
      room.addPlayer({ playerId, ws, name, isBot: false, userId: myUserId });
      myPlayerId = playerId;
      myRoomCode = room.code;

      sendJSON(ws, { type: 'roomJoined', roomCode: room.code, playerId });
      broadcastLobby(room);
      return;
    }

    if (type === 'rejoin') {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return sendJSON(ws, { type: 'error', error: 'Oda bulunamadı.' });
      const player = room.getPlayer(msg.playerId);
      if (!player) return sendJSON(ws, { type: 'error', error: 'Oyuncu bulunamadı.' });

      player.ws = ws;
      player.connected = true;
      myPlayerId = player.playerId;
      myRoomCode = room.code;

      const pending = pendingRemoval.get(player.playerId);
      if (pending) { clearTimeout(pending); pendingRemoval.delete(player.playerId); }

      sendJSON(ws, { type: 'rejoined', roomCode: room.code, playerId: player.playerId, status: room.status });
      if (room.status === 'lobby') {
        broadcastLobby(room);
      } else if (room.status === 'playing' || room.status === 'finished') {
        room.sendFullStateTo(player);
      }
      return;
    }

    if (type === 'startGame') {
      const room = rooms.get(myRoomCode);
      if (!room) return;
      if (room.hostId !== myPlayerId) return sendJSON(ws, { type: 'error', error: 'Sadece kurucu başlatabilir.' });
      const res = room.start();
      if (!res.ok) sendJSON(ws, { type: 'error', error: res.error });
      return;
    }

    if (type === 'setTarget') {
      const room = rooms.get(myRoomCode);
      if (!room) return;
      const x = Number(msg.x), y = Number(msg.y);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        room.setPlayerTarget(myPlayerId, x, y);
      }
      return;
    }

    if (type === 'clearTarget') {
      const room = rooms.get(myRoomCode);
      if (!room) return;
      room.clearPlayerTarget(myPlayerId);
      return;
    }

    if (type === 'leaveRoom') {
      const room = rooms.get(myRoomCode);
      if (room) {
        room.removePlayer(myPlayerId);
        if (room.status === 'lobby') broadcastLobby(room);
        scheduleRoomCleanupCheck(room);
      }
      myRoomCode = null;
      myPlayerId = null;
      return;
    }
  });

  ws.on('close', () => {
    if (!myRoomCode || !myPlayerId) return;
    const room = rooms.get(myRoomCode);
    if (!room) return;

    room.markConnected(myPlayerId, false);
    room.clearPlayerTarget(myPlayerId); // bağlantı koparsa büyüme de hemen dursun

    if (room.status === 'lobby') {
      broadcastLobby(room);
      const handle = setTimeout(() => {
        const r = rooms.get(myRoomCode);
        if (!r || r.status !== 'lobby') return;
        r.removePlayer(myPlayerId);
        broadcastLobby(r);
        scheduleRoomCleanupCheck(r);
        pendingRemoval.delete(myPlayerId);
      }, DISCONNECT_GRACE_MS);
      pendingRemoval.set(myPlayerId, handle);
    }
  });
});

// Periyodik temizlik: eski/boş odaları bellekten kaldır.
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const allDisconnected = room.players.length > 0 && room.players.every((p) => p.isBot || !p.connected);
    const tooOld = now - room.createdAt > ROOM_MAX_AGE_MS;
    const emptyAndIdle = room.players.length === 0;
    if (emptyAndIdle || tooOld || (room.status !== 'lobby' && allDisconnected && now - room.lastActivity > 5 * 60 * 1000)) {
      room.destroy();
      rooms.delete(code);
    }
  }
}, 60 * 1000);

async function main() {
  await db.init();
  server.listen(PORT, () => {
    console.log(`Kuşatma.io sunucusu ${PORT} portunda çalışıyor.`);
    console.log(`Hesap/liderlik tablosu: ${db.isReady() ? 'AKTİF' : 'devre dışı (DATABASE_URL yok)'}`);
    console.log(`Google girişi: ${auth.isGoogleLoginEnabled() ? 'AKTİF' : 'devre dışı (GOOGLE_CLIENT_ID/SECRET yok)'}`);
  });
}

main();
