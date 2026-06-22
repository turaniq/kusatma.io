// db.js — Kalıcı hesap/XP/liderlik tablosu katmanı (PostgreSQL — Neon ücretsiz planı önerilir).
//
// DATABASE_URL ortam değişkeni ayarlanmadıysa bu modül "devre dışı" modda çalışır:
// oyun normal şekilde oynanır ama hesap/liderlik tablosu özellikleri sessizce pasif kalır.
// Bu sayede DB kurmadan da oyun bozulmadan çalışır.

const { Pool } = require('pg');

const DATABASE_URL = process.env.DATABASE_URL || null;
let pool = null;
let ready = false;

function isEnabled() {
  return !!DATABASE_URL;
}

async function init() {
  if (!DATABASE_URL) {
    console.log('[db] DATABASE_URL tanımlı değil — hesap/liderlik tablosu özellikleri devre dışı.');
    return false;
  }
  try {
    pool = new Pool({
      connectionString: DATABASE_URL,
      ssl: DATABASE_URL.includes('sslmode=require') || DATABASE_URL.includes('neon.tech')
        ? { rejectUnauthorized: false }
        : false,
      max: 5,
    });
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        google_id TEXT UNIQUE NOT NULL,
        email TEXT,
        display_name TEXT NOT NULL,
        avatar_url TEXT,
        xp INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
    ready = true;
    console.log('[db] Bağlantı kuruldu, tablo hazır.');
    return true;
  } catch (err) {
    console.error('[db] Bağlantı hatası, hesap özellikleri devre dışı kalacak:', err.message);
    pool = null;
    ready = false;
    return false;
  }
}

function isReady() {
  return ready && !!pool;
}

/** Google profiliyle kullanıcıyı bulur ya da oluşturur. */
async function upsertUserFromGoogle({ googleId, email, name, avatarUrl }) {
  if (!isReady()) return null;
  const res = await pool.query(
    `INSERT INTO users (google_id, email, display_name, avatar_url)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (google_id)
     DO UPDATE SET email = $2, display_name = $3, avatar_url = $4
     RETURNING id, google_id, email, display_name, avatar_url, xp;`,
    [googleId, email || null, name || 'Komutan', avatarUrl || null]
  );
  return res.rows[0];
}

async function getUserById(id) {
  if (!isReady()) return null;
  const res = await pool.query(
    `SELECT id, google_id, email, display_name, avatar_url, xp FROM users WHERE id = $1;`,
    [id]
  );
  return res.rows[0] || null;
}

/** Belirtilen kullanıcıya XP ekler (negatif olamaz). Hata olursa sessizce loglar, oyunu bozmaz. */
async function addXp(userId, amount) {
  if (!isReady() || !userId || amount <= 0) return;
  try {
    await pool.query(`UPDATE users SET xp = xp + $1 WHERE id = $2;`, [amount, userId]);
  } catch (err) {
    console.error('[db] XP eklenemedi:', err.message);
  }
}

/** En yüksek XP'ye sahip kullanıcılar (sadece gerçek hesaplar — misafirler hiç bu tabloya girmez). */
async function getLeaderboard(limit = 20) {
  if (!isReady()) return [];
  const res = await pool.query(
    `SELECT display_name, avatar_url, xp FROM users ORDER BY xp DESC, id ASC LIMIT $1;`,
    [limit]
  );
  return res.rows;
}

module.exports = { init, isEnabled, isReady, upsertUserFromGoogle, getUserById, addXp, getLeaderboard };
