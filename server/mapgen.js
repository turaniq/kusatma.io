// mapgen.js — Organik kıta şekli ve adil spawn noktaları üretir.
// Performans ilkesi: tek seferlik üretim (oyun başında), tick döngüsünde KULLANILMAZ.
// Çok büyük haritalarda da hızlı olması için (saf rastgele flood-fill yerine)
// çok-katmanlı value-noise + eşikleme kullanılır — bu yöntem O(genişlik×yükseklik)
// sabit bir maliyetle çalışır, harita ne kadar büyük olursa olsun ölçeklenebilir.

const WATER = 0;
const LAND = 1;

function createRng(seed) {
  // Basit, hızlı, deterministik PRNG (mulberry32)
  let s = seed >>> 0;
  return function () {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Basit 2D value-noise üretici: düşük çözünürlüklü bir rastgele ızgara üretir,
 * sonra bilinear interpolasyonla istenen herhangi bir (x,y) noktası için
 * yumuşak bir değer hesaplar. Çoklu "octave" (frekans katmanı) ile organik,
 * pürüzlü kıta sınırları elde edilir.
 */
function makeValueNoise2D(rng, gridSize) {
  const grid = new Float32Array((gridSize + 1) * (gridSize + 1));
  for (let i = 0; i < grid.length; i++) grid[i] = rng();

  return function sample(x, y) {
    // x,y: 0..gridSize aralığında ondalıklı koordinat
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const x1 = Math.min(x0 + 1, gridSize), y1 = Math.min(y0 + 1, gridSize);
    const fx = x - x0, fy = y - y0;

    const v00 = grid[y0 * (gridSize + 1) + x0];
    const v10 = grid[y0 * (gridSize + 1) + x1];
    const v01 = grid[y1 * (gridSize + 1) + x0];
    const v11 = grid[y1 * (gridSize + 1) + x1];

    // Smoothstep ile yumuşatılmış bilinear interpolasyon
    const sx = fx * fx * (3 - 2 * fx);
    const sy = fy * fy * (3 - 2 * fy);
    const a = v00 + (v10 - v00) * sx;
    const b = v01 + (v11 - v01) * sx;
    return a + (b - a) * sy;
  };
}

/**
 * Organik bir kıta haritası üretir. O(width*height) maliyetle çalışır,
 * harita boyutu ne olursa olsun öngörülebilir ve hızlıdır.
 * @returns {{ width, height, landMask: Uint8Array, spawnPoints: number[] }}
 */
function generateMap({ width, height, seed = Date.now(), targetLandRatio = 0.58, maxSpawns = 20 }) {
  const rng = createRng(seed);
  const size = width * height;
  const landMask = new Uint8Array(size);

  const idx = (x, y) => y * width + x;

  // 3 katmanlı (oktav) value-noise: kaba kıta şekli + orta detay + ince pürüz
  const noiseScales = [
    { gridSize: 6, weight: 0.55 },
    { gridSize: 14, weight: 0.30 },
    { gridSize: 34, weight: 0.15 },
  ];
  const noises = noiseScales.map((s) => ({ sample: makeValueNoise2D(rng, s.gridSize), ...s }));

  // Her piksel için birleşik noise değerini hesapla, aynı zamanda merkeze yakınlık
  // çarpanı ekleyerek kenarların suya dönüşme eğilimini artır (ada/kıta hissi).
  const values = new Float32Array(size);
  const cx = width / 2, cy = height / 2;
  const maxDist = Math.sqrt(cx * cx + cy * cy);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let v = 0;
      for (const n of noises) {
        const nx = (x / width) * n.gridSize;
        const ny = (y / height) * n.gridSize;
        v += n.sample(nx, ny) * n.weight;
      }
      // Kenara yakınlık cezası (merkeze göre normalize edilmiş uzaklık, 0..1)
      const dist = Math.sqrt((x - cx) ** 2 + (y - cy) ** 2) / maxDist;
      v -= Math.pow(dist, 1.6) * 0.42;
      values[y * width + x] = v;
    }
  }

  // Hedef kara oranına en yakın eşik değerini bul (sıralama yerine örnekleme ile hızlı yaklaşık tahmin)
  const sampleCount = Math.min(size, 60000);
  const sampleStep = Math.max(1, Math.floor(size / sampleCount));
  const samples = [];
  for (let i = 0; i < size; i += sampleStep) samples.push(values[i]);
  samples.sort((a, b) => a - b);
  const thresholdIdx = Math.floor(samples.length * (1 - targetLandRatio));
  const threshold = samples[Math.max(0, Math.min(samples.length - 1, thresholdIdx))];

  for (let i = 0; i < size; i++) {
    landMask[i] = values[i] >= threshold ? 1 : 0;
  }

  // Çok küçük yalıtılmış su ceplerini doldur (görsel temizlik) — tek geçiş, ucuz.
  const dirs8 = [[1,0],[-1,0],[0,1],[0,-1],[1,1],[-1,-1],[1,-1],[-1,1]];
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = idx(x, y);
      if (landMask[i] === 1) continue;
      let landNeighbors = 0;
      for (const [dx, dy] of dirs8) {
        if (landMask[idx(x + dx, y + dy)] === 1) landNeighbors++;
      }
      if (landNeighbors >= 6) landMask[i] = 1;
    }
  }

  // Spawn noktaları: kara üzerinde, birbirinden mümkün olduğunca uzak, greedy seçim.
  // Büyük haritalarda tüm kara hücrelerini taramak yerine rastgele örnekleme kullanılır.
  const maxCandidates = 8000;
  const candidates = [];
  if (size <= maxCandidates * 4) {
    for (let i = 0; i < size; i++) if (landMask[i] === 1) candidates.push(i);
  } else {
    let guard = 0;
    while (candidates.length < maxCandidates && guard < maxCandidates * 20) {
      guard++;
      const i = Math.floor(rng() * size);
      if (landMask[i] === 1) candidates.push(i);
    }
  }
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }

  const spawnPoints = [];
  const minDistSq = Math.pow(Math.min(width, height) * 0.1, 2);

  function distSq(a, b) {
    const ax = a % width, ay = Math.floor(a / width);
    const bx = b % width, by = Math.floor(b / width);
    return (ax - bx) ** 2 + (ay - by) ** 2;
  }

  let relaxedMinDistSq = minDistSq;
  let attempts = 0;
  while (spawnPoints.length < maxSpawns && attempts < candidates.length * 3) {
    attempts++;
    let placed = false;
    for (const c of candidates) {
      if (spawnPoints.includes(c)) continue;
      let ok = true;
      for (const sp of spawnPoints) {
        if (distSq(c, sp) < relaxedMinDistSq) { ok = false; break; }
      }
      if (ok) {
        spawnPoints.push(c);
        placed = true;
        break;
      }
    }
    if (!placed) relaxedMinDistSq *= 0.8;
  }

  return { width, height, landMask, spawnPoints };
}

module.exports = { generateMap, WATER, LAND };

