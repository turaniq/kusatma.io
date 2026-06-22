// protocol.js — İkili mesaj formatları. JSON yerine binary kullanmamızın sebebi:
// her tick'te yüzlerce küçük değişiklik gönderiliyor; JSON'un metin overhead'i
// (anahtar isimleri, virgüller, parse maliyeti) bunun için gereksiz pahalı.

const MSG_FULL_STATE = 0x01;
const MSG_TICK_DIFF = 0x02;

/**
 * Oyun başlangıcında / yeniden bağlanmada gönderilen tam durum.
 * Format: [type(1)][width(2)][height(2)][landMaskLen(4)][landMask bytes][ownerLen(4)][owner bytes]
 */
function encodeFullState(width, height, landMask, owner) {
  const headerSize = 1 + 2 + 2 + 4 + 4;
  const buf = Buffer.alloc(headerSize + landMask.length + owner.length);
  let o = 0;
  buf.writeUInt8(MSG_FULL_STATE, o); o += 1;
  buf.writeUInt16LE(width, o); o += 2;
  buf.writeUInt16LE(height, o); o += 2;
  buf.writeUInt32LE(landMask.length, o); o += 4;
  Buffer.from(landMask.buffer, landMask.byteOffset, landMask.length).copy(buf, o); o += landMask.length;
  buf.writeUInt32LE(owner.length, o); o += 4;
  Buffer.from(owner.buffer, owner.byteOffset, owner.length).copy(buf, o); o += owner.length;
  return buf;
}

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

/**
 * Her tick'te gönderilen değişiklik listesi + skor tablosu.
 * Format: [type(1)][numChanges(2)][changes: (idx:4, owner:1) * n][numScores(1)][scores: (slot:1, count:4) * m]
 */
function encodeTickDiff(changes, scores) {
  const size = 1 + 2 + changes.length * 5 + 1 + scores.length * 5;
  const buf = Buffer.alloc(size);
  let o = 0;
  buf.writeUInt8(MSG_TICK_DIFF, o); o += 1;
  buf.writeUInt16LE(changes.length, o); o += 2;
  for (const c of changes) {
    buf.writeUInt32LE(c.idx, o); o += 4;
    buf.writeUInt8(c.owner, o); o += 1;
  }
  buf.writeUInt8(scores.length, o); o += 1;
  for (const s of scores) {
    buf.writeUInt8(s.slotId, o); o += 1;
    buf.writeUInt32LE(s.count, o); o += 4;
  }
  return buf;
}

function decodeTickDiff(buf) {
  const view = new DataView(buf instanceof ArrayBuffer ? buf : buf.buffer, buf.byteOffset || 0);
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

module.exports = {
  MSG_FULL_STATE,
  MSG_TICK_DIFF,
  encodeFullState,
  decodeFullState,
  encodeTickDiff,
  decodeTickDiff,
};
