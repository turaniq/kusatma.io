// room.js — Bir oyun odasının tüm yaşam döngüsünü yönetir: lobi, başlatma, tick döngüsü, bitiş.

const { generateMap } = require('./mapgen');
const { GameSimulation } = require('./simulation');
const { BotController } = require('./bots');
const { encodeFullState, encodeTickDiff } = require('./protocol');
const db = require('./db');

const MAP_WIDTH = 3000;
const MAP_HEIGHT = 2000;
const MAX_SLOTS = 20;
const TICK_MS = 100; // 10 tick/sn
const XP_MILESTONE_RATIO = 0.5; // haritanın %50'sini ele geçirince +1 XP
const BOT_NAMES = [
  'Şahin', 'Kartal', 'Boran', 'Yıldırım', 'Kasırga', 'Atmaca', 'Çakal', 'Bora',
  'Tufan', 'Volkan', 'Sancar', 'Mertcan', 'Demirhan', 'Korkut', 'Tarkan', 'Aslan',
  'Doruk', 'Kaplan', 'Çelik', 'Berkay',
];

class Room {
  constructor(code, options = {}) {
    this.code = code;
    this.status = 'lobby'; // lobby | playing | finished
    this.hostId = null;
    this.players = []; // { playerId, ws, name, colorIdx, slotId, isBot, connected, userId, xpAwarded }
    this.nextSlotId = 1;
    this.isSolo = !!options.isSolo;

    this.map = null;
    this.sim = null;
    this.bots = null;
    this.tickTimer = null;
    this.tickCount = 0;
    this.winnerSlotId = null;
    this.createdAt = Date.now();
    this.lastActivity = Date.now();
    this.totalLandCells = 0;
  }

  /* ---------------- Lobi yönetimi ---------------- */

  addPlayer({ playerId, ws, name, isBot = false, userId = null }) {
    const colorIdx = this._nextFreeColorIdx();
    const player = { playerId, ws, name, colorIdx, slotId: null, isBot, connected: true, userId, xpAwarded: false };
    this.players.push(player);
    if (!this.hostId && !isBot) this.hostId = playerId;
    this.lastActivity = Date.now();
    return player;
  }

  _nextFreeColorIdx() {
    const used = new Set(this.players.map((p) => p.colorIdx));
    let idx = 0;
    while (used.has(idx) && idx < MAX_SLOTS) idx++;
    return idx;
  }

  removePlayer(playerId) {
    const idx = this.players.findIndex((p) => p.playerId === playerId);
    if (idx === -1) return;
    const wasHost = this.hostId === playerId;
    this.players.splice(idx, 1);
    if (wasHost) {
      const nextHuman = this.players.find((p) => !p.isBot);
      this.hostId = nextHuman ? nextHuman.playerId : null;
    }
    this.lastActivity = Date.now();
  }

  getPlayer(playerId) {
    return this.players.find((p) => p.playerId === playerId);
  }

  humanCount() {
    return this.players.filter((p) => !p.isBot).length;
  }

  /* ---------------- Oyun başlatma ---------------- */

  start() {
    if (this.status !== 'lobby') return { ok: false, error: 'Oyun zaten başlamış.' };
    if (this.humanCount() < 1) return { ok: false, error: 'En az 1 oyuncu gerekli.' };

    const usedNames = new Set(this.players.map((p) => p.name.toLowerCase()));
    let botNameIdx = 0;
    while (this.players.length < MAX_SLOTS) {
      let botName = BOT_NAMES[botNameIdx % BOT_NAMES.length];
      let suffix = Math.floor(botNameIdx / BOT_NAMES.length);
      let finalName = suffix > 0 ? `${botName} ${suffix + 1}` : botName;
      while (usedNames.has(finalName.toLowerCase())) {
        botNameIdx++;
        botName = BOT_NAMES[botNameIdx % BOT_NAMES.length];
        suffix = Math.floor(botNameIdx / BOT_NAMES.length);
        finalName = suffix > 0 ? `${botName} ${suffix + 1}` : botName;
      }
      usedNames.add(finalName.toLowerCase());
      this.addPlayer({ playerId: 'bot_' + Math.random().toString(36).slice(2, 9), ws: null, name: finalName, isBot: true });
      botNameIdx++;
    }

    this.map = generateMap({ width: MAP_WIDTH, height: MAP_HEIGHT, seed: Date.now() ^ ((Math.random() * 1e9) | 0), maxSpawns: MAX_SLOTS });
    this.sim = new GameSimulation(this.map);
    this.bots = new BotController(MAP_WIDTH, MAP_HEIGHT);

    let landCount = 0;
    for (let i = 0; i < this.map.landMask.length; i++) if (this.map.landMask[i] === 1) landCount++;
    this.totalLandCells = landCount;

    const shuffledSpawns = [...this.map.spawnPoints];
    for (let i = shuffledSpawns.length - 1; i > 0; i--) {
      const j = (Math.random() * (i + 1)) | 0;
      [shuffledSpawns[i], shuffledSpawns[j]] = [shuffledSpawns[j], shuffledSpawns[i]];
    }

    this.players.forEach((p, i) => {
      p.slotId = this.nextSlotId++;
      p.spawnX = shuffledSpawns[i] % MAP_WIDTH;
      p.spawnY = (shuffledSpawns[i] / MAP_WIDTH) | 0;
      this.sim.spawnPlayer(p.slotId, shuffledSpawns[i]);
    });

    this.status = 'playing';
    this.tickCount = 0;
    this._broadcastGameStart();
    this._startTickLoop();
    return { ok: true };
  }

  /* ---------------- Tick döngüsü ---------------- */

  _startTickLoop() {
    this._stopTickLoop();
    this.tickTimer = setInterval(() => this._tick(), TICK_MS);
  }

  _stopTickLoop() {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  _tick() {
    this.tickCount++;

    const botSlotIds = this.players.filter((p) => p.isBot && p.slotId).map((p) => p.slotId);
    const activeSlotIds = this.players
      .filter((p) => p.slotId && this.sim.alive.get(p.slotId) && (p.isBot || p.connected))
      .map((p) => p.slotId);

    this.bots.update(this.sim, botSlotIds, this.tickCount);
    const { changes, eliminated } = this.sim.step(activeSlotIds);

    if (changes.length > 0) {
      const scores = this.players
        .filter((p) => p.slotId)
        .map((p) => ({ slotId: p.slotId, count: this.sim.getTerritoryCount(p.slotId) }));
      const buf = encodeTickDiff(changes, scores);
      this._broadcastBinary(buf);
      this._checkXpMilestones();
    }

    // İsim etiketi konumları (centroid) — her tick'te değil, ~1 saniyede bir yayınlanır.
    if (this.tickCount % 10 === 0) {
      this._broadcastNameLabels();
    }

    if (eliminated.length > 0) {
      for (const slotId of eliminated) {
        const p = this.players.find((pl) => pl.slotId === slotId);
        if (p) this._broadcastJSON({ type: 'eliminated', name: p.name, slotId });
      }
    }

    const stillAlive = this.players.filter((p) => p.slotId && this.sim.alive.get(p.slotId));
    if (stillAlive.length <= 1 && this.players.length > 1) {
      this.winnerSlotId = stillAlive[0] ? stillAlive[0].slotId : null;
      this._finishGame();
    }
  }

  _finishGame() {
    this.status = 'finished';
    this._stopTickLoop();
    const winner = this.players.find((p) => p.slotId === this.winnerSlotId);
    const standings = this.players
      .filter((p) => p.slotId)
      .map((p) => ({ name: p.name, colorIdx: p.colorIdx, isBot: p.isBot, count: this.sim.getTerritoryCount(p.slotId) }))
      .sort((a, b) => b.count - a.count);

    this._broadcastJSON({
      type: 'gameOver',
      winnerName: winner ? winner.name : null,
      standings,
    });
  }

  /* ---------------- XP / hesap entegrasyonu ---------------- */

  _checkXpMilestones() {
    if (!db.isReady() || !this.totalLandCells) return;
    for (const p of this.players) {
      if (p.isBot || !p.userId || p.xpAwarded || !p.slotId) continue;
      const count = this.sim.getTerritoryCount(p.slotId);
      if (count / this.totalLandCells >= XP_MILESTONE_RATIO) {
        p.xpAwarded = true;
        db.addXp(p.userId, 1).catch((err) => console.error('[room] XP eklenemedi:', err.message));
        this._broadcastJSON({ type: 'xpAwarded', name: p.name });
      }
    }
  }

  _broadcastNameLabels() {
    const labels = [];
    for (const p of this.players) {
      if (!p.slotId || !this.sim.alive.get(p.slotId)) continue;
      const c = this.sim.getCentroid(p.slotId);
      if (c) labels.push({ slotId: p.slotId, x: Math.round(c.x), y: Math.round(c.y) });
    }
    if (labels.length > 0) this._broadcastJSON({ type: 'nameLabels', labels });
  }

  /* ---------------- Oyuncu aksiyonları ---------------- */

  setPlayerTarget(playerId, x, y) {
    const p = this.getPlayer(playerId);
    if (!p || !p.slotId || this.status !== 'playing') return;
    if (!this.sim.alive.get(p.slotId)) return;
    this.sim.setTarget(p.slotId, x, y);
  }

  clearPlayerTarget(playerId) {
    const p = this.getPlayer(playerId);
    if (!p || !p.slotId || this.status !== 'playing') return;
    this.sim.clearTarget(p.slotId);
  }

  /* ---------------- Bağlantı yönetimi ---------------- */

  markConnected(playerId, connected) {
    const p = this.getPlayer(playerId);
    if (p) p.connected = connected;
  }

  /* ---------------- Yayın yardımcıları ---------------- */

  _broadcastJSON(obj) {
    const msg = JSON.stringify(obj);
    for (const p of this.players) {
      if (!p.isBot && p.ws && p.ws.readyState === 1) p.ws.send(msg);
    }
  }

  _broadcastBinary(buf) {
    for (const p of this.players) {
      if (!p.isBot && p.ws && p.ws.readyState === 1) p.ws.send(buf);
    }
  }

  _broadcastGameStart() {
    this.players.forEach((p) => this.sendFullStateTo(p));
  }

  publicLobbyView() {
    return {
      code: this.code,
      status: this.status,
      hostId: this.hostId,
      isSolo: this.isSolo,
      players: this.players
        .filter((p) => !p.isBot)
        .map((p) => ({ id: p.playerId, name: p.name, colorIdx: p.colorIdx, connected: p.connected })),
    };
  }

  sendFullStateTo(player) {
    if (player.isBot || !player.ws || player.ws.readyState !== 1) return;
    if (this.status !== 'playing' && this.status !== 'finished') return;
    player.ws.send(JSON.stringify({
      type: 'gameStart',
      width: this.map.width,
      height: this.map.height,
      yourSlotId: player.slotId,
      spawnX: player.spawnX,
      spawnY: player.spawnY,
      totalLandCells: this.totalLandCells,
      players: this.players.filter((pl) => pl.slotId).map((pl) => ({ slotId: pl.slotId, name: pl.name, colorIdx: pl.colorIdx, isBot: pl.isBot })),
    }));
    const buf = encodeFullState(this.map.width, this.map.height, this.map.landMask, this.sim.owner);
    player.ws.send(buf);
  }

  destroy() {
    this._stopTickLoop();
  }
}

function genRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 5; i++) code += chars[(Math.random() * chars.length) | 0];
  return code;
}

module.exports = { Room, genRoomCode, MAX_SLOTS, MAP_WIDTH, MAP_HEIGHT, TICK_MS };
