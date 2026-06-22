// auth.js — Google OAuth2 girişi + imzalı (stateless) oturum çerezi.
//
// Harici bağımlılık yok (express-session/passport kullanılmıyor) — sadece Node'un
// yerleşik crypto modülüyle imzalanmış küçük bir çerez kullanılır. Çerez sadece
// kullanıcı id'sini taşır, oturum verisi sunucuda tutulmaz (stateless).
//
// GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET ortam değişkenleri tanımlı değilse
// Google girişi sessizce devre dışı kalır, oyunun geri kalanı normal çalışır.

const crypto = require('crypto');
const db = require('./db');

const SESSION_SECRET = process.env.SESSION_SECRET || 'kusatma-dev-secret-DEGISTIR';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || null;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || null;
const COOKIE_NAME = 'kusatma_uid';

function isGoogleLoginEnabled() {
  return !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET);
}

function getBaseUrl(req) {
  // Render/Proxy arkasında doğru protokolü görmek için x-forwarded-proto'ya bakılır.
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers.host}`;
}

function getRedirectUri(req) {
  return `${getBaseUrl(req)}/auth/google/callback`;
}

function signUserId(userId) {
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(String(userId)).digest('hex');
  return `${userId}.${sig}`;
}

function verifySignedValue(value) {
  if (!value || typeof value !== 'string') return null;
  const dot = value.lastIndexOf('.');
  if (dot === -1) return null;
  const userId = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(userId).digest('hex');
  try {
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  } catch (e) {
    return null;
  }
  return userId;
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  header.split(';').forEach((pair) => {
    const idx = pair.indexOf('=');
    if (idx === -1) return;
    const k = pair.slice(0, idx).trim();
    const v = pair.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  });
  return out;
}

/** HTTP isteğinden veya WS upgrade isteğinden oturumdaki kullanıcı id'sini okur (varsa). */
function getUserIdFromRequest(req) {
  const cookies = parseCookies(req.headers.cookie);
  const raw = cookies[COOKIE_NAME];
  const userId = verifySignedValue(raw);
  return userId ? parseInt(userId, 10) : null;
}

function buildSetCookieHeader(userId) {
  const value = signUserId(userId);
  const oneYear = 365 * 24 * 60 * 60;
  return `${COOKIE_NAME}=${encodeURIComponent(value)}; Max-Age=${oneYear}; Path=/; HttpOnly; SameSite=Lax`;
}

function buildClearCookieHeader() {
  return `${COOKIE_NAME}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`;
}

/* ============================================================
   EXPRESS ROUTE HANDLER'LARI
   ============================================================ */

function handleGoogleStart(req, res) {
  if (!isGoogleLoginEnabled()) {
    return res.status(503).send('Google girişi bu sunucuda yapılandırılmamış.');
  }
  const redirectUri = getRedirectUri(req);
  const state = crypto.randomBytes(16).toString('hex');

  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
  });

  res.setHeader('Set-Cookie', `kusatma_oauth_state=${state}; Max-Age=300; Path=/; HttpOnly; SameSite=Lax`);
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
}

async function handleGoogleCallback(req, res) {
  if (!isGoogleLoginEnabled()) {
    return res.status(503).send('Google girişi bu sunucuda yapılandırılmamış.');
  }
  try {
    const url = new URL(req.url, getBaseUrl(req));
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const cookies = parseCookies(req.headers.cookie);

    if (!code) return res.status(400).send('Google girişi başarısız: kod alınamadı.');
    if (!state || state !== cookies['kusatma_oauth_state']) {
      return res.status(400).send('Google girişi başarısız: oturum doğrulanamadı, lütfen tekrar deneyin.');
    }

    const redirectUri = getRedirectUri(req);
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }),
    });
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) {
      console.error('[auth] Token alınamadı:', tokenData);
      return res.status(400).send('Google girişi başarısız: token alınamadı.');
    }

    const profileRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const profile = await profileRes.json();
    if (!profile.sub) {
      return res.status(400).send('Google girişi başarısız: profil alınamadı.');
    }

    const user = await db.upsertUserFromGoogle({
      googleId: profile.sub,
      email: profile.email,
      name: profile.name || profile.email || 'Komutan',
      avatarUrl: profile.picture,
    });

    if (!user) {
      return res.status(503).send('Hesap kaydedilemedi: veritabanı şu an kullanılamıyor.');
    }

    res.setHeader('Set-Cookie', [
      buildSetCookieHeader(user.id),
      'kusatma_oauth_state=; Max-Age=0; Path=/',
    ]);
    res.redirect('/');
  } catch (err) {
    console.error('[auth] Google callback hatası:', err);
    res.status(500).send('Google girişi sırasında bir hata oluştu.');
  }
}

function handleLogout(req, res) {
  res.setHeader('Set-Cookie', buildClearCookieHeader());
  res.redirect('/');
}

async function handleMe(req, res) {
  const userId = getUserIdFromRequest(req);
  if (!userId) return res.json({ loggedIn: false, googleLoginEnabled: isGoogleLoginEnabled() });

  const user = await db.getUserById(userId);
  if (!user) return res.json({ loggedIn: false, googleLoginEnabled: isGoogleLoginEnabled() });

  res.json({
    loggedIn: true,
    googleLoginEnabled: isGoogleLoginEnabled(),
    id: user.id,
    name: user.display_name,
    avatarUrl: user.avatar_url,
    xp: user.xp,
  });
}

async function handleLeaderboard(req, res) {
  const lb = await db.getLeaderboard(20);
  res.json({ enabled: db.isReady(), leaderboard: lb });
}

module.exports = {
  isGoogleLoginEnabled,
  getUserIdFromRequest,
  handleGoogleStart,
  handleGoogleCallback,
  handleLogout,
  handleMe,
  handleLeaderboard,
};
