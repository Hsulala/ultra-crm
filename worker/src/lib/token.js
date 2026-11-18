// 短效簽章代碼：會員卡 QR、InBody 檔案下載連結都用這個。
// 格式：<資料>.<到期秒數>.<簽章>；簽章 = HMAC-SHA256(用途|資料|到期)，取前 16 位元組。
// 用途（kind）不同，同一份資料簽出來的代碼也不能互用。資料裡不能有「.」。
import { nowMs } from './time.js';

const enc = new TextEncoder();
const keys = new Map();
const hmacKey = (secret) => {
  if (!keys.has(secret)) keys.set(secret, crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']));
  return keys.get(secret);
};
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function sig(secret, kind, data, exp) {
  const full = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(`${kind}|${data}|${exp}`));
  return b64url(new Uint8Array(full).slice(0, 16));
}

export async function signToken(secret, kind, data, ttlSeconds) {
  const exp = Math.floor(nowMs() / 1000) + ttlSeconds;
  return `${data}.${exp}.${await sig(secret, kind, String(data), exp)}`;
}

/** 驗證通過回傳資料字串；格式不對、簽章不對、過期都回 null */
export async function verifyToken(secret, kind, token) {
  if (typeof token !== 'string') return null;
  const parts = token.trim().split('.');
  if (parts.length !== 3) return null;
  const [data, expText, given] = parts;
  const exp = Number(expText);
  if (!data || !Number.isInteger(exp) || exp < Math.floor(nowMs() / 1000)) return null;
  const want = await sig(secret, kind, data, exp);
  if (want.length !== given.length) return null;
  let diff = 0;
  for (let i = 0; i < want.length; i += 1) diff |= want.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0 ? data : null;
}
