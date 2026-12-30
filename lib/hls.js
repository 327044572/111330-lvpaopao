'use strict';

/**
 * m3u8（HLS）下载与合并。
 *
 * 短剧在微信里大多走 HLS：一个 m3u8 索引 + 一堆 .ts 或 .m4s 分片。
 * 这里自己做四件事，不依赖 ffmpeg：
 *   1. 读主播放列表，挑带宽最高的一路；
 *   2. 按序取分片，AES-128 的直接就地解密；
 *   3. 有 EXT-X-MAP 的（fMP4）先把初始化段放最前面；
 *   4. 拼成一个文件：.ts 分片拼成 .ts，fMP4 分片拼成 .mp4。
 *
 * 分片按顺序下，不并发：数量不多，顺序拼装才不会错位。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const naming = require('./naming');

const MAX_REDIRECTS = 5;
const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024;

function requestStream(target, opts) {
  const o = opts || {};
  const headers = Object.assign({}, o.headers || {});
  if (!headers['User-Agent'] && !headers['user-agent']) headers['User-Agent'] = 'Mozilla/5.0';
  if (o.range) headers.Range = o.range;

  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(target);
    } catch (e) {
      reject(new Error('地址无效'));
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      reject(new Error(`仅支持 http/https 协议（收到 ${url.protocol}）`));
      return;
    }
    const mod = url.protocol === 'http:' ? http : https;
    const req = mod.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: Number(url.port) || (url.protocol === 'http:' ? 80 : 443),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers,
      servername: url.protocol === 'https:' ? url.hostname : undefined,
      rejectUnauthorized: false
    }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location && (o.redirects || 0) < MAX_REDIRECTS) {
        res.resume();
        let nextUrl;
        try {
          nextUrl = new URL(res.headers.location, url);
        } catch (e) {
          reject(new Error('跳转地址无效'));
          return;
        }
        if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
          reject(new Error(`跳转仅支持 http/https 协议（收到 ${nextUrl.protocol}）`));
          return;
        }
        resolve(requestStream(nextUrl.href, Object.assign({}, o, { redirects: (o.redirects || 0) + 1 })));
        return;
      }
      if (status >= 400) {
        res.resume();
        const err = new Error(`服务器返回 ${status}`);
        err.status = status;
        reject(err);
        return;
      }
      resolve({ stream: res, headers: res.headers, status, url: url.href });
    });
    req.setTimeout(Number(o.timeout) || 30000, () => {
      req.destroy(new Error('请求超时'));
    });
    req.on('error', reject);
    if (o.signal) {
      const onAbort = () => req.destroy(Object.assign(new Error('已取消'), { code: 'ABORTED' }));
      if (o.signal.aborted) onAbort();
      else o.signal.addEventListener('abort', onAbort, { once: true });
    }
    req.end();
  });
}

function readText(stream, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    stream.on('data', (buf) => {
      size += buf.length;
      if (size > (limit || MAX_PLAYLIST_BYTES)) {
        stream.destroy(new Error('播放列表过大'));
        return;
      }
      chunks.push(buf);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

function readBuffer(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (buf) => chunks.push(buf));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

async function getText(target, opts) {
  const res = await requestStream(target, opts);
  return readText(res.stream, MAX_PLAYLIST_BYTES);
}

/** 解析 HLS 的 KEY / MAP 这类属性列表：KEY=VALUE,KEY="VALUE" */
function parseAttributes(text) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(text))) {
    let value = m[2];
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    out[m[1]] = value;
  }
  return out;
}

/**
 * @param {string} text m3u8 内容
 * @param {string} baseUrl 用来拼相对地址
 */
function parsePlaylist(text, baseUrl) {
  const lines = String(text || '').split(/\r?\n/);
  const result = {
    master: false,
    variants: [],
    segments: [],
    map: null,
    targetDuration: 0,
    endList: false,
    version: 0
  };
  let pendingDuration = 0;
  let pendingRange = null; // {length, offset}
  let key = null;
  let map = null;
  let mediaSequence = 0;
  let seqIndex = 0;

  const abs = (value) => {
    if (!value) return '';
    try {
      return new URL(value, baseUrl).href;
    } catch (e) {
      return '';
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].trim();
    if (!raw) continue;

    if (raw.startsWith('#')) {
      if (raw.startsWith('#EXT-X-STREAM-INF')) {
        result.master = true;
        const attrs = parseAttributes(raw.slice(raw.indexOf(':') + 1));
        // 下一行非注释行是地址
        let j = i + 1;
        while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith('#'))) j += 1;
        const uri = abs((lines[j] || '').trim());
        if (uri) {
          result.variants.push({
            url: uri,
            bandwidth: Number(attrs.BANDWIDTH) || 0,
            resolution: attrs.RESOLUTION || '',
            codecs: attrs.CODECS || ''
          });
        }
        continue;
      }
      if (raw.startsWith('#EXT-X-MEDIA-SEQUENCE')) {
        mediaSequence = Number(raw.split(':')[1]) || 0;
        continue;
      }
      if (raw.startsWith('#EXTINF')) {
        pendingDuration = parseFloat(raw.split(':')[1]) || 0;
        continue;
      }
      if (raw.startsWith('#EXT-X-BYTERANGE')) {
        const m = raw.split(':')[1] || '';
        const [len, off] = m.split('@');
        pendingRange = { length: Number(len) || 0, offset: off === undefined || off === '' ? null : Number(off) };
        continue;
      }
      if (raw.startsWith('#EXT-X-KEY')) {
        const attrs = parseAttributes(raw.slice(raw.indexOf(':') + 1));
        if (!attrs.METHOD || attrs.METHOD.toUpperCase() === 'NONE') key = null;
        else {
          key = {
            method: String(attrs.METHOD).toUpperCase(),
            uri: abs(attrs.URI),
            iv: attrs.IV || '',
            keyFormat: attrs.KEYFORMAT || 'identity'
          };
        }
        continue;
      }
      if (raw.startsWith('#EXT-X-MAP')) {
        const attrs = parseAttributes(raw.slice(raw.indexOf(':') + 1));
        map = { url: abs(attrs.URI), byterange: attrs.BYTERANGE || '' };
        result.map = map;
        continue;
      }
      if (raw.startsWith('#EXT-X-TARGETDURATION')) {
        result.targetDuration = Number(raw.split(':')[1]) || 0;
        continue;
      }
      if (raw.startsWith('#EXT-X-VERSION')) {
        result.version = Number(raw.split(':')[1]) || 0;
        continue;
      }
      if (raw === '#EXT-X-ENDLIST') {
        result.endList = true;
        continue;
      }
      continue;
    }

    // 普通地址行
    if (result.master) continue;
    const uri = abs(raw);
    if (!uri) continue;
    const sequence = mediaSequence + seqIndex;
    seqIndex += 1;
    let range = null;
    if (pendingRange && pendingRange.length > 0) {
      const offset = pendingRange.offset === null ? 0 : pendingRange.offset;
      range = { start: offset, end: offset + pendingRange.length - 1 };
    }
    result.segments.push({
      url: uri,
      duration: pendingDuration,
      sequence,
      key: key && key.method === 'AES-128' ? key : null,
      range
    });
    pendingDuration = 0;
    pendingRange = null;
  }
  return result;
}

function pickVariant(variants) {
  const list = (variants || []).filter((v) => v && v.url);
  if (!list.length) return null;
  return list.slice().sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0];
}

/**
 * 把地址一路解析到「带分片」的播放列表。主列表就挑一条最好的往下走。
 * @returns {Promise<{url, playlist}>}
 */
async function resolvePlaylist(target, opts) {
  const o = opts || {};
  let url = target;
  for (let depth = 0; depth < 3; depth += 1) {
    const text = await getText(url, o);
    const playlist = parsePlaylist(text, url);
    if (!playlist.master) {
      if (!playlist.segments.length) throw new Error('播放列表里没有分片');
      return { url, playlist };
    }
    const best = pickVariant(playlist.variants);
    if (!best) throw new Error('播放列表里没有可用清晰度');
    if (o.onNote) o.onNote(`选择清晰度 ${best.resolution || best.bandwidth + 'bps'}`);
    url = best.url;
  }
  throw new Error('播放列表嵌套层数过多');
}

function ivFor(segment) {
  if (segment.key && segment.key.iv) {
    const hex = String(segment.key.iv).replace(/^0x/i, '');
    if (/^[0-9a-f]{32}$/i.test(hex)) return Buffer.from(hex, 'hex');
  }
  const iv = Buffer.alloc(16);
  iv.writeUInt32BE(segment.sequence >>> 0, 12);
  return iv;
}

function decryptSegment(buf, keyBuf, iv) {
  const decipher = crypto.createDecipheriv('aes-128-cbc', keyBuf, iv);
  return Buffer.concat([decipher.update(buf), decipher.final()]);
}

const KEY_CACHE_LIMIT = 64;

function outputExtension(playlist) {
  const hasMap = !!playlist.map;
  const segs = playlist.segments;
  const tsLike = segs.some((s) => /\.ts(?:$|[?#])/i.test(s.url)) || !hasMap;
  if (hasMap && !tsLike) return '.mp4';
  return '.ts';
}

/**
 * 下载一条 HLS 流并合成为一个文件。
 * @param {object} opts
 *   url, headers, dir, filename, signal,
 *   onProgress({done,total,bytes,percent}),
 *   fetch (测试用，替换 requestStream)
 * @returns {Promise<{path, bytes, segments}>}
 */
async function downloadHls(opts) {
  const o = opts || {};
  const dir = o.dir || process.cwd();
  const headers = o.headers || {};
  const signal = o.signal;
  fs.mkdirSync(dir, { recursive: true });

  const throwIfAborted = () => {
    if (signal && signal.aborted) throw Object.assign(new Error('已取消'), { code: 'ABORTED' });
  };

  const resolved = await resolvePlaylist(o.url, { headers, signal, onNote: o.onNote });
  const playlist = resolved.playlist;
  const total = playlist.segments.length;
  const ext = outputExtension(playlist);
  let base = String(o.filename || 'video').replace(/\.(mp4|ts|m4s|m3u8)$/i, '');
  base = base.replace(/[\\/:*?"<>|\r\n\t]+/g, '_').trim() || 'video';
  // 同名文件已经在了就换个名字，不用后下的覆盖先下的
  const finalPath = naming.uniquePath(dir, `${base}${ext}`);
  const partPath = `${finalPath}.part`;

  const keyCache = new Map();
  async function loadKey(key) {
    if (keyCache.has(key.uri)) return keyCache.get(key.uri);
    if (key.keyFormat && key.keyFormat !== 'identity') throw new Error(`不支持的密钥格式 ${key.keyFormat}`);
    const res = await requestStream(key.uri, { headers, signal });
    const buf = await readBuffer(res.stream);
    if (buf.length !== 16) throw new Error('解密密钥长度不对');
    if (keyCache.size >= KEY_CACHE_LIMIT) keyCache.clear();
    keyCache.set(key.uri, buf);
    return buf;
  }

  fs.mkdirSync(path.dirname(partPath), { recursive: true });
  const out = fs.createWriteStream(partPath);
  const write = (buf) => new Promise((resolve, reject) => {
    out.write(buf, (err) => (err ? reject(err) : resolve()));
  });

  const written = { bytes: 0, segments: 0 };
  const report = (text) => {
    if (!o.onProgress) return;
    o.onProgress({
      done: written.segments,
      total,
      bytes: written.bytes,
      percent: total ? Math.round((written.segments / total) * 100) : 0,
      text: text || `已下载 ${written.segments}/${total} 段`
    });
  };

  try {
    report('读取播放列表…');
    // fMP4 的初始化段要放最前面，否则播放器不认识后面的分片
    if (playlist.map && playlist.map.url) {
      throwIfAborted();
      const res = await requestStream(playlist.map.url, {
        headers,
        signal,
        range: playlist.map.byterange ? byterangeHeader(playlist.map.byterange) : ''
      });
      const buf = await readBuffer(res.stream);
      await write(buf);
      written.bytes += buf.length;
    }

    for (const segment of playlist.segments) {
      throwIfAborted();
      const res = await requestStream(segment.url, {
        headers,
        signal,
        range: segment.range ? `bytes=${segment.range.start}-${segment.range.end}` : ''
      });
      let buf = await readBuffer(res.stream);
      if (segment.key) {
        throwIfAborted();
        const keyBuf = await loadKey(segment.key);
        buf = decryptSegment(buf, keyBuf, ivFor(segment));
      }
      await write(buf);
      written.bytes += buf.length;
      written.segments += 1;
      report();
    }

    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    throwIfAborted();
    fs.renameSync(partPath, finalPath);
    report(`已合成 ${total} 段`);
    return { path: finalPath, bytes: written.bytes, segments: total, extension: ext };
  } catch (err) {
    try { out.destroy(); } catch (e) { /* ignore */ }
    try { fs.unlinkSync(partPath); } catch (e) { /* ignore */ }
    throw err;
  }
}

function byterangeHeader(text) {
  // EXT-X-MAP:BYTERANGE="720@0"
  const m = String(text).match(/(\d+)(?:@(\d+))?/);
  if (!m) return '';
  const start = Number(m[2] || 0);
  const length = Number(m[1]);
  return `bytes=${start}-${start + length - 1}`;
}

module.exports = {
  parsePlaylist,
  parseAttributes,
  pickVariant,
  resolvePlaylist,
  downloadHls,
  outputExtension,
  requestStream
};
