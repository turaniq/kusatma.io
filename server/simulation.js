// simulation.js — Oyunun gerçek zamanlı büyüme/çatışma simülasyonu.
// Performans ilkesi: her tick'te SADECE sınır hücreleri işlenir, tüm harita taranmaz.

const NEIGHBOR_DIRS = [
  [1, 0], [-1, 0], [0, 1], [0, -1],
];

class GameSimulation {
  /**
   * @param {object} map - { width, height, landMask }
   * @param {number} maxPlayers
   */
  constructor(map) {
    this.width = map.width;
    this.height = map.height;
    this.landMask = map.landMask; // Uint8Array: 1 = kara, 0 = su
    const size = this.width * this.height;

    this.owner = new Uint8Array(size); // 0 = sahipsiz, 1..255 = oyuncu slotId
    this.territoryCount = new Map(); // slotId -> hücre sayısı
    this.borderSets = new Map(); // slotId -> Set<cellIndex> (sınır hücreleri)
    this.targets = new Map(); // slotId -> {x,y} | null (sadece fare/dokunuş basılıyken dolu)
    this.alive = new Map(); // slotId -> boolean
    this.centroidSum = new Map(); // slotId -> {sx, sy} (isim etiketi konumu için, O(1) güncellenir)

    this.changesThisTick = []; // [{idx, owner}] — bu tick'te değişen hücreler (broadcast için)

    // KASITLI OLARAK pasif/kendiliğinden büyüme YOK: fare basılı değilken (target=null)
    // bir oyuncunun toprağı bir milim bile büyümez. Tüm büyüme tıklama/basılı-tutma
    // sonucudur — "kendi kendine büyümesin" gereksinimi burada karşılanıyor.
    this.DIRECTED_RATE = 0.16; // hedef VARKEN (fare basılıyken), o yöne doğru büyüme olasılığı
    this.ENEMY_RATE_FACTOR = 0.55; // düşman hücresine saldırı çarpanı (yukarıdaki orana göre)
    this.INITIAL_BLOB_RADIUS = 4; // her oyuncu doğduğunda görünür küçük bir "ülke" ile başlar
  }

  idx(x, y) { return y * this.width + x; }
  inBounds(x, y) { return x >= 0 && x < this.width && y >= 0 && y < this.height; }
  isLand(x, y) { return this.landMask[this.idx(x, y)] === 1; }

  neighbors(cellIdx) {
    const x = cellIdx % this.width;
    const y = (cellIdx / this.width) | 0;
    const out = [];
    for (const [dx, dy] of NEIGHBOR_DIRS) {
      const nx = x + dx, ny = y + dy;
      if (this.inBounds(nx, ny) && this.landMask[this.idx(nx, ny)] === 1) {
        out.push(this.idx(nx, ny));
      }
    }
    return out;
  }

  /** Bir oyuncuyu belirtilen spawn hücresi etrafında küçük, görünür bir "ülke" ile başlatır. */
  spawnPlayer(slotId, spawnCellIdx) {
    const sx = spawnCellIdx % this.width;
    const sy = (spawnCellIdx / this.width) | 0;
    const r = this.INITIAL_BLOB_RADIUS;

    const claimed = [];
    let sumX = 0, sumY = 0;

    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (dx * dx + dy * dy > r * r) continue; // dairesel blob
        const x = sx + dx, y = sy + dy;
        if (!this.inBounds(x, y)) continue;
        const i = this.idx(x, y);
        if (this.landMask[i] !== 1) continue; // sadece kara hücreleri al
        if (this.owner[i] !== 0) continue; // başka oyuncunun blobuyla çakışmasın
        this.owner[i] = slotId;
        claimed.push(i);
        sumX += x; sumY += y;
      }
    }

    if (claimed.length === 0) {
      // Çok nadir durum (kıyıda/dar alanda spawn) — en azından tek hücre garanti et.
      this.owner[spawnCellIdx] = slotId;
      claimed.push(spawnCellIdx);
      sumX = sx; sumY = sy;
    }

    this.territoryCount.set(slotId, claimed.length);
    this.alive.set(slotId, true);
    this.targets.set(slotId, null);
    this.centroidSum.set(slotId, { sx: sumX, sy: sumY });

    // Sınır seti: blob içindeki, en az bir komşusu kendine ait olmayan hücreler.
    const borderSet = new Set();
    for (const i of claimed) {
      const neigh = this.neighbors(i);
      if (neigh.length === 0 || neigh.some((n) => this.owner[n] !== slotId)) borderSet.add(i);
    }
    this.borderSets.set(slotId, borderSet);
  }

  /** Fare/dokunuş basılıyken çağrılır: büyüme bu yöne doğru ilerler. */
  setTarget(slotId, x, y) {
    if (!this.alive.get(slotId)) return;
    this.targets.set(slotId, { x, y });
  }

  /** Fare/dokunuş bırakıldığında çağrılır: büyüme ANINDA durur. */
  clearTarget(slotId) {
    this.targets.set(slotId, null);
  }

  /** Bir oyuncunun isim etiketini koymak için ağırlık merkezi (centroid) konumu. */
  getCentroid(slotId) {
    const sum = this.centroidSum.get(slotId);
    const count = this.territoryCount.get(slotId);
    if (!sum || !count) return null;
    return { x: sum.sx / count, y: sum.sy / count };
  }

  /** Bir hücrenin halen "sınır" sayılıp sayılmayacağını kontrol eder ve setleri günceller. */
  _refreshBorderStatus(cellIdx) {
    const owner = this.owner[cellIdx];
    if (owner === 0) return; // sahipsiz hücreler sınır setlerinde tutulmaz
    const set = this.borderSets.get(owner);
    if (!set) return;
    let isBorder = false;
    for (const n of this.neighbors(cellIdx)) {
      if (this.owner[n] !== owner) { isBorder = true; break; }
    }
    if (isBorder) set.add(cellIdx);
    else set.delete(cellIdx);
  }

  /** Tek bir tick ilerletir. Döndürdüğü değer: { changes: [{idx, owner}], eliminated: [slotId] } */
  step(activeSlotIds) {
    this.changesThisTick = [];
    const captures = []; // {idx, newOwner, oldOwner}

    // Oyuncu sırasını her tick karıştır (sürekli aynı oyuncunun avantajlı olmaması için)
    const order = [...activeSlotIds];
    for (let i = order.length - 1; i > 0; i--) {
      const j = (Math.random() * (i + 1)) | 0;
      [order[i], order[j]] = [order[j], order[i]];
    }

    for (const slotId of order) {
      if (!this.alive.get(slotId)) continue;
      const target = this.targets.get(slotId);
      if (!target) continue; // fare/dokunuş basılı değil -> bu oyuncu için büyüme YOK

      const borderSet = this.borderSets.get(slotId);
      if (!borderSet || borderSet.size === 0) continue;
      const myCount = this.territoryCount.get(slotId) || 1;

      for (const cellIdx of borderSet) {
        const neigh = this.neighbors(cellIdx);
        // Kendi sahip olmadığı komşuları bul
        const candidates = neigh.filter((n) => this.owner[n] !== slotId);
        if (candidates.length === 0) continue; // artık sınır değil, sonraki refresh'te düzelir

        // KESİN olarak hedefe en yakın komşu seçilir (rastgelelik yok).
        // Bu sayede büyüme net şekilde tıklanan/basılı tutulan yöne doğru ilerler.
        let chosen = candidates[0], bestDist = Infinity;
        for (const c of candidates) {
          const nx = c % this.width, ny = (c / this.width) | 0;
          const d = (nx - target.x) ** 2 + (ny - target.y) ** 2;
          if (d < bestDist) { bestDist = d; chosen = c; }
        }

        const defenderOwner = this.owner[chosen];
        let successProb = this.DIRECTED_RATE;
        if (defenderOwner !== 0) {
          const enemyCount = this.territoryCount.get(defenderOwner) || 1;
          const ratio = Math.min(1, myCount / enemyCount);
          successProb = this.DIRECTED_RATE * this.ENEMY_RATE_FACTOR * (0.4 + 0.6 * ratio);
        }

        if (Math.random() < successProb) {
          captures.push({ idx: chosen, newOwner: slotId, oldOwner: defenderOwner });
        }
      }
    }

    if (captures.length === 0) return { changes: [], eliminated: [] };

    // Tüm ele geçirmeleri uygula (aynı hücre birden fazla kez hedeflenmiş olabilir — ilk geçerli olan kazanır)
    const claimedThisTick = new Set();
    const affectedCells = new Set();

    for (const cap of captures) {
      if (claimedThisTick.has(cap.idx)) continue;
      if (this.owner[cap.idx] === cap.newOwner) continue; // zaten o oyuncuya geçmiş
      claimedThisTick.add(cap.idx);

      const prevOwner = this.owner[cap.idx];
      this.owner[cap.idx] = cap.newOwner;
      const cx = cap.idx % this.width, cy = (cap.idx / this.width) | 0;

      if (prevOwner !== 0) {
        this.territoryCount.set(prevOwner, (this.territoryCount.get(prevOwner) || 1) - 1);
        const prevSet = this.borderSets.get(prevOwner);
        if (prevSet) prevSet.delete(cap.idx);
        const prevCentroid = this.centroidSum.get(prevOwner);
        if (prevCentroid) { prevCentroid.sx -= cx; prevCentroid.sy -= cy; }
      }
      this.territoryCount.set(cap.newOwner, (this.territoryCount.get(cap.newOwner) || 0) + 1);
      const newSet = this.borderSets.get(cap.newOwner);
      if (newSet) newSet.add(cap.idx);
      const newCentroid = this.centroidSum.get(cap.newOwner);
      if (newCentroid) { newCentroid.sx += cx; newCentroid.sy += cy; }
      else this.centroidSum.set(cap.newOwner, { sx: cx, sy: cy });

      this.changesThisTick.push({ idx: cap.idx, owner: cap.newOwner });

      affectedCells.add(cap.idx);
      for (const n of this.neighbors(cap.idx)) affectedCells.add(n);
    }

    // Etkilenen hücrelerin sınır durumunu yeniden değerlendir
    for (const cellIdx of affectedCells) {
      this._refreshBorderStatus(cellIdx);
    }

    // Eleme kontrolü
    const eliminated = [];
    for (const slotId of order) {
      if (this.alive.get(slotId) && (this.territoryCount.get(slotId) || 0) <= 0) {
        this.alive.set(slotId, false);
        this.borderSets.set(slotId, new Set());
        eliminated.push(slotId);
      }
    }

    return { changes: this.changesThisTick, eliminated };
  }

  getTerritoryCount(slotId) {
    return this.territoryCount.get(slotId) || 0;
  }

  getTotalLandCells() {
    let c = 0;
    for (let i = 0; i < this.landMask.length; i++) if (this.landMask[i] === 1) c++;
    return c;
  }
}

module.exports = { GameSimulation };
