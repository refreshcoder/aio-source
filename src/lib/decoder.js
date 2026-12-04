import crypto from 'node:crypto';
import { parseLooseJson, stripBom } from './loose-json.js';

/**
 * Decode the encodings used by TVBox config sources:
 *  - plain JSON / JSONC
 *  - image (or text) prefix + `[A-Za-z0]{8}**` + base64 JSON
 *  - `2423` ($#) hex envelope with AES-CBC key/iv embedded
 *  - bare hex AES-ECB with an external key (`;pk;...` or source.configKey)
 *
 * The algorithms mirror TVBox's ApiConfig.FindResult() and AES.java.
 */
export function decodeConfigBuffer(buffer, text, configKey = '') {
  const decodedText = stripBom(text ?? buffer.toString('utf8')).trim();
  if (looksLikeJson(decodedText)) return decodedText;

  const image = decodeImageWrapped(buffer);
  if (image) return image;

  const cbc = decode2423(decodedText);
  if (cbc) return cbc;

  if (configKey) {
    const ecb = decodeAesEcb(decodedText, configKey);
    if (ecb) return ecb;
  }

  return decodedText;
}

export function decodeImageWrapped(buffer) {
  const latin = buffer.toString('latin1');
  const pattern = /[A-Za-z0]{8}\*\*/g;
  let match = null;
  let last = null;
  while ((match = pattern.exec(latin)) !== null) last = match;
  if (!last) return null;

  const encoded = latin.slice(last.index + last[0].length).replace(/\s+/g, '');
  if (!encoded) return null;
  try {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8').trim();
    return looksLikeJson(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

export function decode2423(value) {
  if (typeof value !== 'string' || !/^2423[0-9a-f]+$/i.test(value)) return null;
  let bytes;
  try {
    bytes = Buffer.from(value, 'hex');
  } catch {
    return null;
  }
  if (bytes.length < 32) return null;

  const latin = bytes.toString('latin1');
  if (!latin.startsWith('$#')) return null;
  const keyEnd = latin.indexOf('#$', 2);
  if (keyEnd < 3) return null;

  const key = latin.slice(2, keyEnd).padEnd(16, '0').slice(0, 16);
  const iv = latin.slice(-13).padEnd(16, '0').slice(0, 16);
  const cipher = bytes.subarray(keyEnd + 2, bytes.length - 13);
  if (cipher.length === 0 || cipher.length % 16 !== 0) return null;

  try {
    const decipher = crypto.createDecipheriv(
      'aes-128-cbc',
      Buffer.from(key, 'latin1'),
      Buffer.from(iv, 'latin1'),
    );
    const out = Buffer.concat([decipher.update(cipher), decipher.final()]).toString('utf8').trim();
    return looksLikeJson(out) ? out : null;
  } catch {
    return null;
  }
}

export function decodeAesEcb(value, configKey) {
  if (typeof value !== 'string' || !configKey) return null;
  if (!/^[0-9a-f]+$/i.test(value) || value.length % 32 !== 0) return null;
  const key = String(configKey).padEnd(16, '0').slice(0, 16);
  try {
    const decipher = crypto.createDecipheriv('aes-128-ecb', Buffer.from(key, 'latin1'), null);
    const out = Buffer.concat([decipher.update(Buffer.from(value, 'hex')), decipher.final()])
      .toString('utf8')
      .trim();
    return looksLikeJson(out) ? out : null;
  } catch {
    return null;
  }
}

export function extractConfigKey(url) {
  const match = /;pk;([^;]+)$/i.exec(String(url));
  return match ? decodeURIComponent(match[1]) : '';
}

export function stripConfigKey(url) {
  return String(url).replace(/;pk;[^;]+$/i, '');
}

function looksLikeJson(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  try {
    parseLooseJson(text);
    return true;
  } catch {
    return false;
  }
}
