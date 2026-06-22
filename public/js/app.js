/* app.js — Kuşatma.io istemci uygulaması.
   Performans ilkesi: harita Canvas+ImageData bitmap olarak tutulur, DOM/SVG elemanı YOK.
   Sunucu tek doğru kaynaktır; bu dosya sadece görüntüler ve aksiyon gönderir. */

(function () {
  "use strict";

  /* ============================================================
     RENK PALETİ (20 oyuncu için, HSL ile üretilip RGB'ye çevrilir)
     ============================================================ */

  function hslToRgb(h, s, l) {
    s /= 100; l /= 100;
    const k = (n) => (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
  }

  function rgbToHex([r, g, b]) {
    return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
  }

  const PLAYER_COLORS = [];
  const HUES = [4, 28, 48, 95, 145, 165, 195, 220, 255, 285, 320, 345];
  for (let i = 0; i < 20; i++) {
    const hue = HUES[i % HUES.length];
    const band = i < HUES.length ? 0 : 1;
    const sat = band === 0 ? 72 : 65;
    const light = band === 0 ? 56 : 40;
    const rgb = hslToRgb(hue, sat, light);
    PLAYER_COLORS.push({ rgb, hex: rgbToHex(rgb) });
  }

  const WATER_RGB = [16, 22, 26];
  const NEUTRAL_RGB = [58, 62, 44];
  const NEUTRAL_HEX = "#3a3e2c";

  /* ============================================================
     PROTOKOL DECODE (sunucudakiyle birebir uyumlu)
     ============================================================ */

  const MSG_FULL_STATE = 0x01;
  const MSG_TICK_DIFF = 0x02;

  function decodeFullState(buf) {
    const arr = new Uint8Array(buf);
    let o = 0;
    const type = arr[o]; o += 1;
    const width = arr[o] | (arr[o + 1] << 8); o += 2;
    const height = arr[o] | (arr[o + 1] << 8); o += 2;
    const landMaskLen = arr[o] | (arr[o+1]<<8) | (arr[o+2]<<16) | (arr[o+3]<<24); o += 4;
    const landMask = arr.slice(o, o + landMaskLen); o += landMaskLen;
    const ownerLen = arr[o] | (arr[o+1]<<8) | (arr[o+2]<<16) | (arr[o+3]<<24); o += 4;
    const owner = arr.slice(o, o + ownerLen); o += ownerLen;
    return { type, width, height, landMask, owner };
  }

  function decodeTickDiff(buf) {
    const view = new DataView(buf);
    let o = 0;
    const type = view.getUint8(o); o += 1;
    const numChanges = view.getUint16(o, true); o += 2;
    const changes = new Array(numChanges);
    for (let i = 0; i < numChanges; i++) {
      const idx = view.getUint32(o, true); o += 4;
      const owner = view.getUint8(o); o += 1;
      changes[i] = { idx, owner };
    }
    const numScores = view.getUint8(o); o += 1;
    const scores = new Array(numScores);
    for (let i = 0; i < numScores; i++) {
      const slotId = view.getUint8(o); o += 1;
      const count = view.getUint32(o, true); o += 4;
      scores[i] = { slotId, count };
    }
    return { type, changes, scores };
  }

  /* ============================================================
     OTURUM / DURUM
     ============================================================ */

  const STORAGE_KEY = "kusatma_io_session";

  let ws = null;
  let session = {
    screen: "start", // start | lobby | game
    roomCode: null,
    playerId: null,
    playerName: null,
    lobbyRoom: null,
  };

  let gameState = null; // aktif oyun durumu (renderGame içinde kurulur)

  function root() { return document.getElementById("root"); }

  function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = str == null ? "" : String(str);
    return div.innerHTML;
  }

  function saveSession() {
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify({
        roomCode: session.roomCode, playerId: session.playerId, playerName: session.playerName,
      }));
    } catch (e) {}
  }

  function loadSavedSession() {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function clearSession() {
    try { sessionStorage.removeItem(STORAGE_KEY); } catch (e) {}
  }

  function showToast(msg) {
    const existing = document.querySelector(".toast");
    if (existing) existing.remove();
    const el = document.createElement("div");
    el.className = "toast fade-in";
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  /* ============================================================
     WEBSOCKET KURULUMU
     ============================================================ */

  function wsUrl() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${location.host}`;
  }

  function connectWS(onOpen) {
    ws = new WebSocket(wsUrl());
    ws.binaryType = "arraybuffer";

    ws.addEventListener("open", () => { if (onOpen) onOpen(); });

    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        handleJSONMessage(JSON.parse(event.data));
      } else {
        handleBinaryMessage(event.data);
      }
    });

    ws.addEventListener("close", () => {
      if (session.screen === "game") showToast("Sunucu bağlantısı koptu. Yeniden bağlanılıyor…");
      setTimeout(() => connectWS(() => {
        const saved = loadSavedSession();
        if (saved && saved.roomCode && saved.playerId) {
          sendJSON({ type: "rejoin", code: saved.roomCode, playerId: saved.playerId });
        }
      }), 1500);
    });

    ws.addEventListener("error", () => {});
  }

  function sendJSON(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  /* ============================================================
     MESAJ İŞLEME
     ============================================================ */

  function handleJSONMessage(msg) {
    switch (msg.type) {
      case "roomCreated":
        session.roomCode = msg.roomCode;
        session.playerId = msg.playerId;
        saveSession();
        if (!msg.isSolo) {
          session.screen = "lobby";
          renderLobby();
        }
        // solo ise gameStart mesajı zaten geliyor olacak
        break;

      case "roomJoined":
        session.roomCode = msg.roomCode;
        session.playerId = msg.playerId;
        saveSession();
        session.screen = "lobby";
        renderLobby();
        break;

      case "rejoined":
        session.roomCode = msg.roomCode;
        session.playerId = msg.playerId;
        saveSession();
        if (msg.status === "lobby") {
          session.screen = "lobby";
        }
        break;

      case "lobbyUpdate":
        session.lobbyRoom = msg.room;
        if (session.screen === "lobby") renderLobby();
        break;

      case "gameStart":
        session.screen = "game";
        startGameScreen(msg);
        break;

      case "eliminated":
        if (gameState) pushFeed(`${msg.name} elendi.`);
        break;

      case "nameLabels":
        if (gameState) {
          for (const l of msg.labels) gameState.nameLabels.set(l.slotId, { x: l.x, y: l.y });
          gameState.dirty = true;
        }
        break;

      case "xpAwarded":
        if (gameState) pushFeed(`🏆 ${msg.name} haritanın yarısını ele geçirdi! (+1 XP)`);
        break;

      case "gameOver":
        showGameOver(msg);
        break;

      case "error":
        showToast(msg.error || "Bir hata oluştu.");
        if (session.screen === "start") {
          const errEl = document.getElementById("start-error");
          if (errEl) errEl.textContent = msg.error || "";
          resetStartButtons();
        }
        break;
    }
  }

  function handleBinaryMessage(buf) {
    const view = new Uint8Array(buf);
    const type = view[0];
    if (type === MSG_FULL_STATE) {
      const decoded = decodeFullState(buf);
      applyFullState(decoded);
    } else if (type === MSG_TICK_DIFF) {
      const decoded = decodeTickDiff(buf);
      applyTickDiff(decoded);
    }
  }

  function renderCurrentScreen() {
    if (session.screen === "start") renderStart();
    else if (session.screen === "lobby") renderLobby();
    else if (session.screen === "game") { /* startGameScreen tarafından yönetilir */ }
  }

  /* ============================================================
     EKRAN: BAŞLANGIÇ
     ============================================================ */

  function renderStart() {
    session.screen = "start";
    root().innerHTML = `
      <div class="start-screen fade-in">
        <h1 class="start-title">Kuşatma<span class="dot-io">.io</span></h1>
        <p class="start-sub">20 kişilik gerçek zamanlı bölge fetih oyunu</p>

        <div id="account-section" style="margin-bottom:14px; min-height:20px;"></div>

        <div class="start-card">
          <div class="field">
            <label class="label-eyebrow">Komutan adın</label>
            <input type="text" id="player-name" placeholder="örn. Mehmet" maxlength="16">
          </div>
          <button class="primary block lg" id="play-btn">Oyna</button>

          <div class="start-divider">veya arkadaşlarınla</div>
          <div class="room-actions">
            <button id="create-room-btn">Oda kur</button>
            <button id="show-join-btn">Koda katıl</button>
          </div>
          <div id="join-row" class="join-code-row hidden">
            <input type="text" id="join-code" placeholder="ÖRN: A7K3X" maxlength="5">
            <button class="primary" id="join-room-btn">Katıl</button>
          </div>
        </div>
        <div class="error-text" id="start-error" style="margin-top:12px;"></div>
        <div style="text-align:center; margin-top:14px;">
          <button class="ghost" id="leaderboard-btn" style="font-size:12px;">🏆 Liderlik Tablosu</button>
        </div>
      </div>
    `;

    const nameInput = document.getElementById("player-name");
    const saved = loadSavedSession();
    if (saved && saved.playerName) nameInput.value = saved.playerName;

    document.getElementById("play-btn").onclick = () => handlePlaySolo();
    document.getElementById("create-room-btn").onclick = () => handleCreateRoom();
    document.getElementById("show-join-btn").onclick = () => {
      document.getElementById("join-row").classList.toggle("hidden");
    };
    document.getElementById("join-room-btn").onclick = () => handleJoinRoom();
    document.getElementById("leaderboard-btn").onclick = () => openLeaderboardModal();

    const joinCodeInput = document.getElementById("join-code");
    joinCodeInput.oninput = (e) => { e.target.value = e.target.value.toUpperCase(); };

    const params = new URLSearchParams(window.location.search);
    const codeFromUrl = params.get("oda");
    if (codeFromUrl) {
      document.getElementById("join-row").classList.remove("hidden");
      joinCodeInput.value = codeFromUrl.toUpperCase();
    }

    nameInput.addEventListener("keydown", (e) => { if (e.key === "Enter") handlePlaySolo(); });
    joinCodeInput.addEventListener("keydown", (e) => { if (e.key === "Enter") handleJoinRoom(); });

    loadAndRenderAccountSection();
  }

  /* ============================================================
     HESAP / GOOGLE GİRİŞİ
     ============================================================ */

  let cachedMe = null;

  async function loadAndRenderAccountSection() {
    try {
      const res = await fetch("/api/me");
      const me = await res.json();
      cachedMe = me;
      renderAccountSection(me);
    } catch (e) {
      renderAccountSection({ loggedIn: false, googleLoginEnabled: false });
    }
  }

  function renderAccountSection(me) {
    const el = document.getElementById("account-section");
    if (!el) return;

    if (me.loggedIn) {
      el.innerHTML = `
        <div style="display:flex; align-items:center; justify-content:center; gap:10px; font-size:13px;">
          ${me.avatarUrl ? `<img src="${me.avatarUrl}" style="width:22px;height:22px;border-radius:50%;">` : ""}
          <span>${escapeHtml(me.name)} · <strong style="color:var(--brass);">${me.xp} XP</strong></span>
          <a href="/auth/logout" style="font-size:11px; color:var(--paper-dim);">çıkış yap</a>
        </div>
      `;
      const nameInput = document.getElementById("player-name");
      if (nameInput && !nameInput.value) nameInput.value = me.name;
    } else if (me.googleLoginEnabled) {
      el.innerHTML = `
        <div style="text-align:center;">
          <button id="google-login-btn" style="font-size:12px;">
            Google ile giriş yap — XP kazan, liderlik tablosuna gir
          </button>
        </div>
      `;
      document.getElementById("google-login-btn").onclick = () => { window.location.href = "/auth/google"; };
    } else {
      el.innerHTML = `
        <p style="text-align:center; font-size:11px; color:var(--paper-faint);">
          Misafir olarak oynuyorsun — XP kazanmak için giriş gerekir.
        </p>
      `;
    }
  }

  /* ============================================================
     LİDERLİK TABLOSU (kalıcı, hesap bazlı XP)
     ============================================================ */

  async function openLeaderboardModal() {
    const overlay = document.createElement("div");
    overlay.className = "overlay fade-in";
    overlay.innerHTML = `
      <div class="overlay-card">
        <div class="label-eyebrow">En çok XP kazananlar</div>
        <h1 style="font-size:24px;">Liderlik Tablosu</h1>
        <div id="lb-modal-content" style="margin:16px 0; text-align:left; max-height:340px; overflow-y:auto;">
          <p style="text-align:center; color:var(--paper-dim); font-size:13px;">Yükleniyor…</p>
        </div>
        <button class="block" id="lb-close-btn">Kapat</button>
      </div>
    `;
    document.body.appendChild(overlay);
    document.getElementById("lb-close-btn").onclick = () => overlay.remove();

    try {
      const res = await fetch("/api/leaderboard");
      const data = await res.json();
      const content = document.getElementById("lb-modal-content");
      if (!content) return;

      if (!data.enabled) {
        content.innerHTML = `<p style="text-align:center; color:var(--paper-dim); font-size:13px;">Liderlik tablosu bu sunucuda henüz yapılandırılmamış.</p>`;
        return;
      }
      if (data.leaderboard.length === 0) {
        content.innerHTML = `<p style="text-align:center; color:var(--paper-dim); font-size:13px;">Henüz kimse XP kazanmadı. Haritanın %50'sini ele geçiren ilk kişi sen ol!</p>`;
        return;
      }
      content.innerHTML = data.leaderboard.map((u, i) => `
        <div class="standing-row">
          <span style="width:20px; text-align:center; color:var(--brass); font-weight:700;">${i + 1}</span>
          ${u.avatar_url ? `<img src="${u.avatar_url}" style="width:20px;height:20px;border-radius:50%;">` : '<span class="dot" style="background:#555;"></span>'}
          <span class="name">${escapeHtml(u.display_name)}</span>
          <span class="count">${u.xp} XP</span>
        </div>
      `).join("");
    } catch (e) {
      const content = document.getElementById("lb-modal-content");
      if (content) content.innerHTML = `<p style="text-align:center; color:var(--blood-light); font-size:13px;">Liderlik tablosu yüklenemedi.</p>`;
    }
  }


  function showStartError(msg) {
    const el = document.getElementById("start-error");
    if (el) el.textContent = msg;
  }

  function resetStartButtons() {
    const playBtn = document.getElementById("play-btn");
    const createBtn = document.getElementById("create-room-btn");
    const joinBtn = document.getElementById("join-room-btn");
    if (playBtn) { playBtn.disabled = false; playBtn.textContent = "Oyna"; }
    if (createBtn) { createBtn.disabled = false; createBtn.textContent = "Oda kur"; }
    if (joinBtn) { joinBtn.disabled = false; joinBtn.textContent = "Katıl"; }
  }

  function getEnteredName() {
    return document.getElementById("player-name").value.trim();
  }

  function handlePlaySolo() {
    const name = getEnteredName();
    if (!name) return showStartError("Lütfen bir komutan adı gir.");
    const btn = document.getElementById("play-btn");
    btn.disabled = true; btn.textContent = "Bağlanılıyor…";
    session.playerName = name;
    sendJSON({ type: "createRoom", name, solo: true });
  }

  function handleCreateRoom() {
    const name = getEnteredName();
    if (!name) return showStartError("Lütfen bir komutan adı gir.");
    const btn = document.getElementById("create-room-btn");
    btn.disabled = true; btn.textContent = "Kuruluyor…";
    session.playerName = name;
    sendJSON({ type: "createRoom", name, solo: false });
  }

  function handleJoinRoom() {
    const name = getEnteredName();
    const code = document.getElementById("join-code").value.trim().toUpperCase();
    if (!name) return showStartError("Lütfen bir komutan adı gir.");
    if (!code || code.length < 4) return showStartError("Geçerli bir oda kodu gir.");
    const btn = document.getElementById("join-room-btn");
    btn.disabled = true; btn.textContent = "Katılınıyor…";
    session.playerName = name;
    sendJSON({ type: "joinRoom", code, name });
  }

  /* ============================================================
     EKRAN: LOBİ
     ============================================================ */

  function buildShareLink(code) {
    const url = new URL(window.location.href);
    url.search = "";
    url.searchParams.set("oda", code);
    return url.toString();
  }

  function renderLobby() {
    const room = session.lobbyRoom;
    if (!room) {
      root().innerHTML = `<div class="lobby-screen"><div class="label-eyebrow">Karargaha bağlanılıyor…</div></div>`;
      return;
    }
    const isHost = room.hostId === session.playerId;
    const shareLink = buildShareLink(room.code);

    const playerRows = room.players.map((p) => {
      const color = PLAYER_COLORS[p.colorIdx];
      const isMe = p.id === session.playerId;
      const hostBadge = p.id === room.hostId ? ' <span class="tag">(kurucu)</span>' : "";
      const discBadge = !p.connected ? ' <span class="tag">(koptu)</span>' : "";
      return `
        <div class="player-row">
          <span class="dot" style="background:${color.hex};"></span>
          <span class="name">${escapeHtml(p.name)}${isMe ? " (sen)" : ""}${hostBadge}${discBadge}</span>
        </div>
      `;
    }).join("");

    root().innerHTML = `
      <div class="lobby-screen fade-in">
        <div class="lobby-card">
          <div class="room-code-display">
            <div class="label-eyebrow">Oda kodu</div>
            <h1>${room.code}</h1>
          </div>
          <div class="panel" style="margin-bottom:14px;">
            <div class="label-eyebrow">Bu linki arkadaşlarına gönder</div>
            <div class="share-row">
              <input type="text" readonly value="${shareLink}" id="share-link-input">
              <button id="copy-link-btn">Kopyala</button>
            </div>
          </div>
          <div class="panel" style="margin-bottom:16px;">
            <div class="label-eyebrow" style="margin-bottom:10px;">Komutanlar (${room.players.length}/20) · boş slotlar botla dolar</div>
            ${playerRows}
          </div>
          ${
            isHost
              ? `<button class="primary block lg pulse-brass" id="start-game-btn">Kuşatmayı başlat</button>`
              : `<p class="label-eyebrow" style="text-align:center;">Kurucunun başlatması bekleniyor…</p>`
          }
          <div style="text-align:center; margin-top:14px;">
            <button class="ghost" id="leave-lobby-btn" style="font-size:11px;">Odadan çık</button>
          </div>
        </div>
      </div>
    `;

    document.getElementById("copy-link-btn").onclick = () => {
      const input = document.getElementById("share-link-input");
      input.select();
      navigator.clipboard?.writeText(shareLink).catch(() => {});
      const btn = document.getElementById("copy-link-btn");
      btn.textContent = "Kopyalandı";
      setTimeout(() => { btn.textContent = "Kopyala"; }, 1500);
    };

    if (isHost) {
      document.getElementById("start-game-btn").onclick = () => sendJSON({ type: "startGame" });
    }

    document.getElementById("leave-lobby-btn").onclick = () => {
      sendJSON({ type: "leaveRoom" });
      clearSession();
      session.roomCode = null; session.playerId = null; session.lobbyRoom = null;
      renderStart();
    };
  }

  /* ============================================================
     EKRAN: OYUN — kurulum
     ============================================================ */

  let feedItems = [];

  function pushFeed(msg) {
    feedItems.unshift({ msg, t: Date.now() });
    feedItems = feedItems.slice(0, 5);
    renderFeed();
  }

  function renderFeed() {
    const el = document.getElementById("feed-list");
    if (!el) return;
    const now = Date.now();
    feedItems = feedItems.filter((f) => now - f.t < 8000);
    el.innerHTML = feedItems.map((f) => `<div class="feed-item">${escapeHtml(f.msg)}</div>`).join("");
  }

  function startGameScreen(msg) {
    feedItems = [];
    root().innerHTML = `
      <div class="game-screen">
        <canvas id="game-canvas"></canvas>
        <div class="hud">
          <div class="hud-exit"><button id="exit-game-btn">Oyundan çık</button></div>
          <div class="hud-leaderboard panel">
            <div class="label-eyebrow">Skor tablosu</div>
            <div id="leaderboard-list"></div>
          </div>
          <div class="hud-stats panel">
            <div class="label-eyebrow">Bölgen</div>
            <div class="big-pct" id="my-pct">0%</div>
          </div>
          <div class="hud-zoom">
            <button id="zoom-in-btn">+</button>
            <button id="home-btn" title="Ülkeme dön">⌂</button>
            <button id="zoom-out-btn">−</button>
          </div>
          <div class="hud-toast-feed" id="feed-list"></div>
        </div>
      </div>
    `;

    const canvas = document.getElementById("game-canvas");
    const ctx = canvas.getContext("2d", { alpha: false });

    const offCanvas = document.createElement("canvas");
    offCanvas.width = msg.width;
    offCanvas.height = msg.height;
    const offCtx = offCanvas.getContext("2d", { alpha: false });
    const imageData = offCtx.createImageData(msg.width, msg.height);

    const slotToColorIdx = new Map();
    const slotToName = new Map();
    const slotToIsBot = new Map();
    msg.players.forEach((p) => {
      slotToColorIdx.set(p.slotId, p.colorIdx);
      slotToName.set(p.slotId, p.name);
      slotToIsBot.set(p.slotId, p.isBot);
    });

    gameState = {
      width: msg.width,
      height: msg.height,
      yourSlotId: msg.yourSlotId,
      spawnX: msg.spawnX,
      spawnY: msg.spawnY,
      landMask: null,
      owner: null,
      slotToColorIdx,
      slotToName,
      slotToIsBot,
      scores: new Map(),
      totalLandCells: msg.totalLandCells || 0,
      nameLabels: new Map(), // slotId -> {x,y} (ülke adı yazısının konumu)
      canvas, ctx, offCanvas, offCtx, imageData,
      view: { x: 0, y: 0, scale: 1, minScale: 1 },
      dirty: true,
      isTargeting: false,
      isPanning: false,
      panLast: null,
      lastTargetSendAt: 0,
      lastLeaderboardRenderAt: 0,
      pressedKeys: new Set(),
      eliminatedOverlayShown: false,
    };

    resizeCanvas();
    fitViewToCover(); // bu, sadece minScale'i (en fazla uzaklaştırma sınırı) hesaplamak için
    centerViewOnSpawn(); // ilk kamera kendi ülkenin üstünde, yakın bir zoom ile başlar
    attachGameInputHandlers();

    document.getElementById("exit-game-btn").onclick = () => {
      sendJSON({ type: "leaveRoom" });
      clearSession();
      gameState = null;
      session.roomCode = null; session.playerId = null;
      renderStart();
    };
    document.getElementById("zoom-in-btn").onclick = () => zoomBy(1.35, gameState.canvas.width/2, gameState.canvas.height/2);
    document.getElementById("zoom-out-btn").onclick = () => zoomBy(1/1.35, gameState.canvas.width/2, gameState.canvas.height/2);
    const homeBtn = document.getElementById("home-btn");
    if (homeBtn) homeBtn.onclick = () => centerViewOnSpawn();

    window.addEventListener("resize", onWindowResize);
  }

  function onWindowResize() {
    if (!gameState) return;
    resizeCanvas();
    clampView();
    gameState.dirty = true;
  }

  function resizeCanvas() {
    const canvas = gameState.canvas;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(window.innerWidth * dpr);
    canvas.height = Math.round(window.innerHeight * dpr);
    canvas.style.width = window.innerWidth + "px";
    canvas.style.height = window.innerHeight + "px";
  }

  const INITIAL_CELLS_ACROSS = 260; // ilk kamerada ekranın kısa kenarında görünecek hücre sayısı

  function centerViewOnSpawn() {
    const gs = gameState;
    if (gs.spawnX == null || gs.spawnY == null) return;
    const shortSide = Math.min(gs.canvas.width, gs.canvas.height);
    const scale = Math.max(gs.view.minScale, shortSide / INITIAL_CELLS_ACROSS);
    gs.view.scale = scale;
    const viewW = gs.canvas.width / scale, viewH = gs.canvas.height / scale;
    gs.view.x = gs.spawnX - viewW / 2;
    gs.view.y = gs.spawnY - viewH / 2;
    clampView();
    gs.dirty = true;
  }

  function fitViewToCover() {
    const { width, height, canvas } = gameState;
    const scale = Math.max(canvas.width / width, canvas.height / height);
    gameState.view.minScale = scale;
  }

  function clampView() {
    const { width, height, canvas, view } = gameState;
    const viewW = canvas.width / view.scale, viewH = canvas.height / view.scale;
    view.x = Math.max(0, Math.min(view.x, Math.max(0, width - viewW)));
    view.y = Math.max(0, Math.min(view.y, Math.max(0, height - viewH)));
  }

  /* ============================================================
     PİKSEL BOYAMA (offscreen bitmap güncelleme)
     ============================================================ */

  function computeBaseColor(idx) {
    const gs = gameState;
    if (gs.landMask[idx] === 0) return WATER_RGB;
    const owner = gs.owner[idx];
    if (owner === 0) return NEUTRAL_RGB;
    const colorIdx = gs.slotToColorIdx.get(owner);
    return PLAYER_COLORS[colorIdx] ? PLAYER_COLORS[colorIdx].rgb : NEUTRAL_RGB;
  }

  function paintCell(idx) {
    const gs = gameState;
    const { width, height } = gs;
    const x = idx % width, y = (idx / width) | 0;
    let [r, g, b] = computeBaseColor(idx);

    const myOwner = gs.owner[idx];
    const myLand = gs.landMask[idx];
    let isBorder = false;
    if (x > 0) { const n = idx - 1; if (gs.owner[n] !== myOwner || gs.landMask[n] !== myLand) isBorder = true; }
    if (!isBorder && x < width - 1) { const n = idx + 1; if (gs.owner[n] !== myOwner || gs.landMask[n] !== myLand) isBorder = true; }
    if (!isBorder && y > 0) { const n = idx - width; if (gs.owner[n] !== myOwner || gs.landMask[n] !== myLand) isBorder = true; }
    if (!isBorder && y < height - 1) { const n = idx + width; if (gs.owner[n] !== myOwner || gs.landMask[n] !== myLand) isBorder = true; }

    if (isBorder) { r = (r * 0.62) | 0; g = (g * 0.62) | 0; b = (b * 0.62) | 0; }

    const o = idx * 4;
    const data = gs.imageData.data;
    data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 255;
  }

  function applyFullState(decoded) {
    const gs = gameState;
    if (!gs) return;
    gs.landMask = decoded.landMask;
    gs.owner = decoded.owner;

    let totalLand = 0;
    for (let i = 0; i < gs.landMask.length; i++) if (gs.landMask[i] === 1) totalLand++;
    gs.totalLandCells = totalLand;

    for (let i = 0; i < gs.owner.length; i++) paintCell(i);
    gs.offCtx.putImageData(gs.imageData, 0, 0);
    gs.dirty = true;

    // İlk skor tablosunu sahiplik verisinden türet
    const counts = new Map();
    for (let i = 0; i < gs.owner.length; i++) {
      const o = gs.owner[i];
      if (o !== 0) counts.set(o, (counts.get(o) || 0) + 1);
    }
    gs.scores = counts;
    renderLeaderboard(true);
  }

  function applyTickDiff(decoded) {
    const gs = gameState;
    if (!gs || !gs.owner) return;

    const affected = new Set();
    for (const c of decoded.changes) {
      gs.owner[c.idx] = c.owner;
      affected.add(c.idx);
      const x = c.idx % gs.width, y = (c.idx / gs.width) | 0;
      if (x > 0) affected.add(c.idx - 1);
      if (x < gs.width - 1) affected.add(c.idx + 1);
      if (y > 0) affected.add(c.idx - gs.width);
      if (y < gs.height - 1) affected.add(c.idx + gs.width);
    }
    for (const idx of affected) paintCell(idx);

    if (decoded.changes.length > 0) {
      gs.offCtx.putImageData(gs.imageData, 0, 0);
      gs.dirty = true;
    }

    const counts = new Map();
    for (const s of decoded.scores) counts.set(s.slotId, s.count);
    gs.scores = counts;
    renderLeaderboard(false);

    // Kendi elenip elenmediğimizi kontrol et
    const myCount = gs.scores.get(gs.yourSlotId);
    if ((myCount === undefined || myCount === 0) && !gs.eliminatedOverlayShown && gs.scores.size > 0) {
      const stillTracked = decoded.scores.some((s) => s.slotId === gs.yourSlotId);
      if (stillTracked && myCount === 0) {
        gs.eliminatedOverlayShown = true;
        pushFeed("Elendin. Diğer komutanları izleyebilirsin.");
      }
    }
  }

  /* ============================================================
     RENDER DÖNGÜSÜ
     ============================================================ */

  function drawVisibleCanvas() {
    const gs = gameState;
    const { ctx, canvas, offCanvas, view, width, height } = gs;
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = "#070905";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const srcW = Math.min(width, canvas.width / view.scale);
    const srcH = Math.min(height, canvas.height / view.scale);
    ctx.drawImage(offCanvas, view.x, view.y, srcW, srcH, 0, 0, canvas.width, canvas.height);

    drawNameLabels();
  }

  function drawNameLabels() {
    const gs = gameState;
    if (!gs.nameLabels || gs.nameLabels.size === 0) return;
    const { ctx, canvas, view } = gs;

    // Çok uzaklaştırılmışken (her hücre <1.4px) etiketler okunamaz/üst üste biner — gizle.
    if (view.scale < 1.4) return;

    ctx.imageSmoothingEnabled = true;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    for (const [slotId, pos] of gs.nameLabels) {
      const sx = (pos.x - view.x) * view.scale;
      const sy = (pos.y - view.y) * view.scale;
      if (sx < -100 || sx > canvas.width + 100 || sy < -40 || sy > canvas.height + 40) continue; // ekran dışı

      const name = gs.slotToName.get(slotId) || "";
      const isMe = slotId === gs.yourSlotId;
      const fontSize = Math.max(11, Math.min(22, view.scale * 2.2));
      ctx.font = `${isMe ? "700" : "600"} ${fontSize}px Oswald, sans-serif`;

      ctx.lineWidth = Math.max(2, fontSize * 0.18);
      ctx.strokeStyle = "rgba(10,12,6,0.85)";
      ctx.strokeText(name.toUpperCase(), sx, sy);
      ctx.fillStyle = isMe ? "#e0bb3f" : "#e8e2cb";
      ctx.fillText(name.toUpperCase(), sx, sy);
    }
  }

  let lastFrameTime = performance.now();
  function globalRenderLoop(now) {
    const dt = Math.min(64, now - lastFrameTime);
    lastFrameTime = now;

    if (gameState) {
      handleKeyboardPan(dt);
      if (gameState.dirty) {
        drawVisibleCanvas();
        gameState.dirty = false;
      }
    }
    requestAnimationFrame(globalRenderLoop);
  }
  requestAnimationFrame(globalRenderLoop);

  /* ============================================================
     GÖRÜNÜM DÖNÜŞÜMLERİ (pan / zoom)
     ============================================================ */

  function screenToGrid(px, py) {
    const gs = gameState;
    return {
      x: gs.view.x + px / gs.view.scale,
      y: gs.view.y + py / gs.view.scale,
    };
  }

  function zoomBy(factor, anchorPx, anchorPy) {
    const gs = gameState;
    const before = screenToGrid(anchorPx, anchorPy);
    const maxScale = gs.view.minScale * 8;
    gs.view.scale = Math.max(gs.view.minScale, Math.min(maxScale, gs.view.scale * factor));
    const after = screenToGrid(anchorPx, anchorPy);
    gs.view.x += before.x - after.x;
    gs.view.y += before.y - after.y;
    clampView();
    gs.dirty = true;
  }

  function panByScreenDelta(dx, dy) {
    const gs = gameState;
    gs.view.x -= dx / gs.view.scale;
    gs.view.y -= dy / gs.view.scale;
    clampView();
    gs.dirty = true;
  }

  const PAN_KEYS = { w: 1, a: 1, s: 1, d: 1, arrowup: 1, arrowdown: 1, arrowleft: 1, arrowright: 1 };

  function handleKeyboardPan(dt) {
    const gs = gameState;
    if (!gs.pressedKeys || gs.pressedKeys.size === 0) return;
    const speed = 0.9 * dt; // grid birimi / ms ölçeğine göre ayarlı sabit
    let dx = 0, dy = 0;
    if (gs.pressedKeys.has("w") || gs.pressedKeys.has("arrowup")) dy -= speed;
    if (gs.pressedKeys.has("s") || gs.pressedKeys.has("arrowdown")) dy += speed;
    if (gs.pressedKeys.has("a") || gs.pressedKeys.has("arrowleft")) dx -= speed;
    if (gs.pressedKeys.has("d") || gs.pressedKeys.has("arrowright")) dx += speed;
    if (dx !== 0 || dy !== 0) {
      gs.view.x += dx; gs.view.y += dy;
      clampView();
      gs.dirty = true;
    }
  }

  /* ============================================================
     GİRİŞ (mouse / touch / wheel / klavye)
     ============================================================ */

  function sendTargetThrottled(gridX, gridY) {
    const gs = gameState;
    const now = performance.now();
    if (now - gs.lastTargetSendAt < 90) return;
    gs.lastTargetSendAt = now;
    sendJSON({ type: "setTarget", x: gridX, y: gridY });
  }

  function attachGameInputHandlers() {
    const canvas = gameState.canvas;
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());

    canvas.addEventListener("pointerdown", (e) => {
      const rect = canvas.getBoundingClientRect();
      const px = (e.clientX - rect.left) * (canvas.width / rect.width);
      const py = (e.clientY - rect.top) * (canvas.height / rect.height);

      if (e.button === 0) {
        gameState.isTargeting = true;
        const g = screenToGrid(px, py);
        sendTargetThrottled(g.x, g.y);
      } else {
        gameState.isPanning = true;
        gameState.panLast = { x: e.clientX, y: e.clientY };
      }
    });

    window.addEventListener("pointermove", (e) => {
      if (!gameState) return;
      const canvas = gameState.canvas;
      const rect = canvas.getBoundingClientRect();

      if (gameState.isTargeting) {
        const px = (e.clientX - rect.left) * (canvas.width / rect.width);
        const py = (e.clientY - rect.top) * (canvas.height / rect.height);
        const g = screenToGrid(px, py);
        sendTargetThrottled(g.x, g.y);
      } else if (gameState.isPanning && gameState.panLast) {
        const dx = e.clientX - gameState.panLast.x;
        const dy = e.clientY - gameState.panLast.y;
        const dpr = canvas.width / rect.width;
        panByScreenDelta(dx * dpr, dy * dpr);
        gameState.panLast = { x: e.clientX, y: e.clientY };
      }
    });

    window.addEventListener("pointerup", () => {
      if (!gameState) return;
      if (gameState.isTargeting) sendJSON({ type: "clearTarget" });
      gameState.isTargeting = false;
      gameState.isPanning = false;
      gameState.panLast = null;
    });

    canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const px = (e.clientX - rect.left) * (canvas.width / rect.width);
      const py = (e.clientY - rect.top) * (canvas.height / rect.height);
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoomBy(factor, px, py);
    }, { passive: false });

    // Dokunmatik (tek dokunuş = hedefi yönlendir)
    canvas.addEventListener("touchstart", (e) => {
      e.preventDefault();
      const t = e.touches[0];
      const rect = canvas.getBoundingClientRect();
      const px = (t.clientX - rect.left) * (canvas.width / rect.width);
      const py = (t.clientY - rect.top) * (canvas.height / rect.height);
      gameState.isTargeting = true;
      const g = screenToGrid(px, py);
      sendTargetThrottled(g.x, g.y);
    }, { passive: false });

    canvas.addEventListener("touchmove", (e) => {
      e.preventDefault();
      if (!gameState.isTargeting) return;
      const t = e.touches[0];
      const rect = canvas.getBoundingClientRect();
      const px = (t.clientX - rect.left) * (canvas.width / rect.width);
      const py = (t.clientY - rect.top) * (canvas.height / rect.height);
      const g = screenToGrid(px, py);
      sendTargetThrottled(g.x, g.y);
    }, { passive: false });

    canvas.addEventListener("touchend", () => {
      if (gameState.isTargeting) sendJSON({ type: "clearTarget" });
      gameState.isTargeting = false;
    });
    canvas.addEventListener("touchcancel", () => {
      if (gameState.isTargeting) sendJSON({ type: "clearTarget" });
      gameState.isTargeting = false;
    });

    window.addEventListener("keydown", (e) => {
      if (!gameState) return;
      const k = e.key.toLowerCase();
      if (PAN_KEYS[k]) gameState.pressedKeys.add(k);
    });
    window.addEventListener("keyup", (e) => {
      if (!gameState) return;
      const k = e.key.toLowerCase();
      gameState.pressedKeys.delete(k);
    });
  }

  /* ============================================================
     LİDER TABLOSU / İSTATİSTİK HUD
     ============================================================ */

  function renderLeaderboard(force) {
    const gs = gameState;
    if (!gs) return;
    const now = performance.now();
    if (!force && now - gs.lastLeaderboardRenderAt < 280) return;
    gs.lastLeaderboardRenderAt = now;

    const entries = [...gs.scores.entries()]
      .filter(([slotId, count]) => count > 0)
      .map(([slotId, count]) => ({
        slotId, count,
        name: gs.slotToName.get(slotId) || "?",
        colorIdx: gs.slotToColorIdx.get(slotId) || 0,
      }))
      .sort((a, b) => b.count - a.count);

    const top = entries.slice(0, 10);
    const myEntry = entries.find((e) => e.slotId === gs.yourSlotId);
    const myRank = entries.findIndex((e) => e.slotId === gs.yourSlotId) + 1;

    const listEl = document.getElementById("leaderboard-list");
    if (listEl) {
      listEl.innerHTML = top.map((e) => {
        const pct = gs.totalLandCells ? ((100 * e.count) / gs.totalLandCells).toFixed(1) : "0.0";
        const isMe = e.slotId === gs.yourSlotId;
        return `
          <div class="lb-row ${isMe ? "me" : ""}">
            <span class="dot" style="background:${PLAYER_COLORS[e.colorIdx].hex};"></span>
            <span class="name">${escapeHtml(e.name)}</span>
            <span class="pct">${pct}%</span>
          </div>
        `;
      }).join("") + (myEntry && myRank > 10 ? `
        <div class="lb-row me" style="border-top:1px solid var(--border-faint); margin-top:4px; padding-top:6px;">
          <span class="dot" style="background:${PLAYER_COLORS[myEntry.colorIdx].hex};"></span>
          <span class="name">#${myRank} ${escapeHtml(myEntry.name)}</span>
          <span class="pct">${gs.totalLandCells ? ((100*myEntry.count)/gs.totalLandCells).toFixed(1) : "0.0"}%</span>
        </div>
      ` : "");
    }

    const pctEl = document.getElementById("my-pct");
    if (pctEl) {
      const myCount = gs.scores.get(gs.yourSlotId) || 0;
      const pct = gs.totalLandCells ? (100 * myCount) / gs.totalLandCells : 0;
      pctEl.textContent = pct.toFixed(1) + "%";
    }

    renderFeed();
  }

  /* ============================================================
     OYUN SONU
     ============================================================ */

  function showGameOver(msg) {
    const gs = gameState;
    const amWinner = gs && msg.winnerName && gs.slotToName.get(gs.yourSlotId) === msg.winnerName;

    const rows = msg.standings.slice(0, 12).map((s) => {
      const color = PLAYER_COLORS[s.colorIdx];
      const pct = gs && gs.totalLandCells ? ((100 * s.count) / gs.totalLandCells).toFixed(1) : "0.0";
      return `
        <div class="standing-row">
          <span class="dot" style="background:${color.hex};"></span>
          <span class="name">${escapeHtml(s.name)}${s.isBot ? " 🤖" : ""}</span>
          <span class="count">${pct}%</span>
        </div>
      `;
    }).join("");

    const hud = document.querySelector(".hud");
    if (!hud) return;
    const overlay = document.createElement("div");
    overlay.className = "overlay fade-in";
    overlay.innerHTML = `
      <div class="overlay-card">
        <div class="label-eyebrow">Kuşatma sona erdi</div>
        <h1>${msg.winnerName ? escapeHtml(msg.winnerName) + " kazandı" : "Oyun bitti"}</h1>
        <p style="color:var(--paper-dim); font-size:13px; margin-bottom:18px;">
          ${amWinner ? "Tebrikler, haritayı sen ele geçirdin." : "Harita tek bir sancak altında birleşti."}
        </p>
        <div style="text-align:left; margin-bottom:16px; max-height:300px; overflow-y:auto;">${rows}</div>
        <button class="primary block lg" id="play-again-btn">Yeni oyun</button>
      </div>
    `;
    document.body.appendChild(overlay);

    document.getElementById("play-again-btn").onclick = () => {
      overlay.remove();
      clearSession();
      gameState = null;
      session.roomCode = null; session.playerId = null;
      renderStart();
    };
  }

  /* ============================================================
     BAŞLANGIÇ
     ============================================================ */

  connectWS(() => {
    const saved = loadSavedSession();
    if (saved && saved.roomCode && saved.playerId) {
      session.playerName = saved.playerName;
      sendJSON({ type: "rejoin", code: saved.roomCode, playerId: saved.playerId });
      // Sunucu yanıtı gelene kadar başlangıç ekranını göster; rejoin başarısız olursa zaten orada kalır.
      renderStart();
    } else {
      renderStart();
    }
  });

})();
