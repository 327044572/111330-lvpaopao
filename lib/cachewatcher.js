'use strict';

/**
 * 微信 PC 端 Chromium 磁盘缓存（Blockfile Cache_Data）实时只读监听器。
 *
 * 原理（零代理、零根证书、零进程注入）：
 * - PC 微信 4.x（xwechat）的小程序播放器在播短剧时，会把请求的完整 CDN 视频地址
 *   （含 2 小时有效签名 t/us/sign）和封面地址（WxaDramaCoverImage）明文写入
 *   %APPDATA%\Tencent\xwechat\radium\web\profiles\webview_<hash>\Cache\Cache_Data\data_1。
 * - 该文件在微信运行期间完全不加排他锁（可随时只读），本模块通过低开销 mtime 轮询 + 增量解析
 *   在几百毫秒内捕获最新播放的视频直链与封面直链，并交给主进程现有的剧名/集号对号与自动下载管道。
 */

const fs = require('fs');
const path = require('path');
const media = require('./media');

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36 MicroMessenger/4.0.0';
const DEFAULT_REFERER = 'https://servicewechat.com/wx404dde55fb12df78/0/page-frame.html';

// 广告/无效素材过滤（不混入短剧列表，防止广告视频占满缓存导入配额或抢占集号，#302）
const AD_URL_RE = /(?:ads_svp_video|ad_video|doubleclick|googlesyndication|adx-game-material\.dataeye\.com|adx\.dataeye\.com)/i;

// 扫描的 Chromium Blockfile 索引文件与单文件体积上限（超过上限时告警跳过，不再静默丢弃）
const CACHE_FILES = ['data_1', 'data_2', 'data_3'];
const MAX_CACHE_FILE_BYTES = 64 * 1024 * 1024;
const SCAN_CHUNK_BYTES = 1024 * 1024; // 1MB 流式分块扫描，避免对 50MB+ data_3 整文件转 V8 字符串引发 OOM（#439）
const SCAN_OVERLAP_BYTES = 2048;      // 跨块重叠区（> URL 最大长度 1024），防 URL 被块边界截断
const D3_TICK_THROTTLE_MS = 2500;     // data_3 体积大，常规 350ms 轮询至少间隔 2.5s 扫一次（pollNow 仍立即扫）
const DETECT_CACHE_TTL_MS = 8000;
const MAX_SEEN_URLS = 20000;

// 从 Blockfile 索引缓冲提取完整 URL（排除空白、引号、控制字符；上限放宽到 1024 防长签名/隔离键截断）
const RAW_URL_RE = /https?:\/\/[^\x00-\x20"'<>\\`]{20,1024}/g;
const HTTP_MARKER_LOWER = Buffer.from('http', 'ascii');
const HTTP_MARKER_UPPER = Buffer.from('HTTP', 'ascii');

// Chromium Sparse Cache 子块键后缀，形如 :2fbfaedaf183c8:0
const SPARSE_SUFFIX_RE = /:[0-9a-f]{6,20}:\d+$/i;

/** 去掉 Chromium Sparse Cache 子块键尾巴，并清洗末尾粘连的不可打印/非法字符 */
function cleanCacheUrl(raw) {
  let u = String(raw || '').trim();
  if (!u) return '';
  u = u.replace(SPARSE_SUFFIX_RE, '');
  // 去掉末尾可能粘到的非法标点
  u = u.replace(/[),;\]}]+$/, '');
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

/**
 * 解析腾讯云点播/小程序短剧 CDN 链接中的签发时间与过期时间（毫秒）：
 * - `t=<8位十六进制秒>`：过期时间
 * - `us=<8位十六进制秒>...`：签发时间（通常比 t 早 7200 秒）
 */
function parseUrlTimestamps(url) {
  let issuedAtMs = 0;
  let expiresAtMs = 0;
  try {
    const u = new URL(url);
    const tHex = String(u.searchParams.get('t') || '').trim();
    if (/^[0-9a-f]{8}$/i.test(tHex)) {
      const sec = parseInt(tHex, 16);
      if (sec > 1577836800 && sec < 2524608000) expiresAtMs = sec * 1000;
    }
    const us = String(u.searchParams.get('us') || '').trim();
    if (/^[0-9a-f]{8}/i.test(us)) {
      const sec = parseInt(us.slice(0, 8), 16);
      if (sec > 1577836800 && sec < 2524608000) issuedAtMs = sec * 1000;
    }
    const disT = String(u.searchParams.get('dis_t') || '').trim();
    if (!expiresAtMs && /^\d{10}$/.test(disT)) {
      expiresAtMs = Number(disT) * 1000;
    }
    if (!issuedAtMs && expiresAtMs) {
      issuedAtMs = expiresAtMs - 2 * 3600 * 1000;
    }
  } catch { /* ignore */ }
  return { issuedAtMs, expiresAtMs };
}

/** 判断 URL 是否是短剧小程序相关媒体（视频/HLS/短剧封面） */
function classifyCacheUrl(url) {
  if (!url || AD_URL_RE.test(url)) return null;
  if (media.isCoverImage(url)) {
    return {
      kind: 'image',
      isCover: true,
      contentType: 'image/jpeg',
      appid: 'wx404dde55fb12df78'
    };
  }
  const hit = media.classify({ url, contentType: '', contentLength: 0 });
  if (!hit) return null;
  if (hit.kind === 'video' || hit.kind === 'hls') {
    const isWxaDrama = /vodpreview\.wxamedia\.com|wxamedia\.com|wxs\.qq\.com|myqcloud\.com|vod2\.myqcloud\.com/i.test(url);
    return {
      kind: hit.kind,
      isCover: false,
      contentType: hit.kind === 'hls' ? 'application/vnd.apple.mpegurl' : 'video/mp4',
      appid: isWxaDrama ? 'wx404dde55fb12df78' : ''
    };
  }
  return null;
}

function recordRawUrlMatch(byKey, rawMatch, orderIdx, nowMs) {
  const url = cleanCacheUrl(rawMatch);
  if (!url) return;
  const info = classifyCacheUrl(url);
  if (!info) return;
  const { issuedAtMs, expiresAtMs } = parseUrlTimestamps(url);
  const key = info.isCover ? `cover|${url.split('?')[0]}` : (media.mediaKey(url) || url);
  const prev = byKey.get(key);
  const expired = expiresAtMs > 0 ? expiresAtMs <= nowMs : false;
  const score = issuedAtMs || expiresAtMs || orderIdx;
  const prevScore = prev ? (prev.issuedAtMs || prev.expiresAtMs || prev._order) : -1;
  // 未过期条目优先于已过期条目（防止带旧时间戳的过期链压过无 t/us 参数的新鲜直链）
  const sameTs = !!(prev && prev.expired === expired && score === prevScore && (issuedAtMs > 0 || expiresAtMs > 0));
  const shouldReplace = !prev
    || (prev.expired && !expired)
    || (prev.expired === expired && score > prevScore);
  if (shouldReplace) {
    byKey.set(key, {
      url,
      mediaKey: key,
      kind: info.kind,
      isCover: info.isCover,
      contentType: info.contentType,
      appid: info.appid,
      issuedAtMs,
      expiresAtMs,
      expired,
      _order: orderIdx
    });
  } else if (sameTs && prev && prev.url !== url && url.length > prev.url.length) {
    // 同一秒重复出现的同一片源保留最早发现顺序 _order（防 ep1 二次分片写入把 _order 推到同秒预载的 ep2 后面，#472）
    prev.url = url;
  }
}

function compareEntryAsc(a, b) {
  const ta = (a && (a.issuedAtMs || a.expiresAtMs)) || 0;
  const tb = (b && (b.issuedAtMs || b.expiresAtMs)) || 0;
  if (ta !== tb) {
    const sa = ta || (a && a._order) || 0;
    const sb = tb || (b && b._order) || 0;
    if (sa !== sb) return sa - sb;
  }
  return ((a && a._order) || 0) - ((b && b._order) || 0);
}

function compareEntryDesc(a, b) {
  return compareEntryAsc(b, a);
}

function scanChunkString(chunkStr, byKey, state, nowMs) {
  RAW_URL_RE.lastIndex = 0;
  let m;
  while ((m = RAW_URL_RE.exec(chunkStr)) !== null) {
    state.order += 1;
    recordRawUrlMatch(byKey, m[0], state.order, nowMs);
  }
}

function bufferHasHttpMarker(buf, len) {
  const view = len < buf.length ? buf.subarray(0, len) : buf;
  return view.indexOf(HTTP_MARKER_LOWER) >= 0 || view.indexOf(HTTP_MARKER_UPPER) >= 0;
}

function sortAndDedupeVod(entries) {
  const hasOriginalAsset = new Set();
  for (const e of entries) {
    if (!e || e.isCover || e.expired) continue;
    const info = media.vodAssetInfo(e.url);
    if (info && info.isOriginal) hasOriginalAsset.add(info.assetKey);
  }
  const filtered = hasOriginalAsset.size
    ? entries.filter((e) => {
      if (!e || e.isCover) return true;
      const info = media.vodAssetInfo(e.url);
      if (info && !info.isOriginal && hasOriginalAsset.has(info.assetKey)) return false;
      return true;
    })
    : entries;
  return filtered.sort(compareEntryAsc);
}

/**
 * 从 Chromium Blockfile 索引文件 Buffer（如 data_1）提取所有去重后的短剧视频与封面条目。
 * 同一文件（mediaKey 相同）只保留最新签发/最新过期的一条；同一片源同时存在未过期原画 f0 与转码 v.f* 时优先原画。
 * 大于 1MB 时分块扫描并跳过不含 http 的二进制块，避免一次性分配超大 V8 字符串（#439）。
 */
function extractEntriesFromBuffer(buf, { nowMs = Date.now() } = {}) {
  if (!buf || !buf.length) return [];
  const byKey = new Map();
  const state = { order: 0 };

  if (Buffer.isBuffer(buf)) {
    const total = buf.length;
    if (total <= SCAN_CHUNK_BYTES) {
      if (bufferHasHttpMarker(buf, total)) {
        scanChunkString(buf.toString('latin1'), byKey, state, nowMs);
      }
    } else {
      let offset = 0;
      while (offset < total) {
        const end = Math.min(total, offset + SCAN_CHUNK_BYTES + SCAN_OVERLAP_BYTES);
        const slice = buf.subarray(offset, end);
        if (bufferHasHttpMarker(slice, slice.length)) {
          scanChunkString(slice.toString('latin1'), byKey, state, nowMs);
        }
        if (end >= total) break;
        offset += SCAN_CHUNK_BYTES;
      }
    }
  } else {
    scanChunkString(String(buf), byKey, state, nowMs);
  }

  return sortAndDedupeVod(Array.from(byKey.values()));
}

/**
 * 常量内存（~1MB）流式分块扫描单个 Chromium Cache 文件，防止 50MB+ data_3 引发 OOM（#439）。
 */
function extractEntriesFromFile(fp, { nowMs = Date.now(), chunkBytes = SCAN_CHUNK_BYTES, startOrder = 0 } = {}) {
  const byKey = new Map();
  const state = { order: Number(startOrder) || 0 };
  const step = Math.max(64 * 1024, Number(chunkBytes) || SCAN_CHUNK_BYTES);
  const overlap = SCAN_OVERLAP_BYTES;
  const buf = Buffer.allocUnsafe(step + overlap);
  let fd = -1;
  try {
    fd = fs.openSync(fp, 'r');
    let carry = 0;
    while (true) {
      const bytesRead = fs.readSync(fd, buf, carry, step, null);
      if (bytesRead <= 0) break;
      const validLen = carry + bytesRead;
      if (bufferHasHttpMarker(buf, validLen)) {
        scanChunkString(buf.toString('latin1', 0, validLen), byKey, state, nowMs);
      }
      if (bytesRead < step) break;
      carry = Math.min(overlap, validLen);
      buf.copy(buf, 0, validLen - carry, validLen);
    }
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
  return sortAndDedupeVod(Array.from(byKey.values()));
}

/** 扫描一个 Cache_Data 目录（读取 data_1 / data_2 / data_3 中存在的块索引） */
function scanCacheDir(cacheDir, { nowMs = Date.now(), files = CACHE_FILES, onSkip = null, startOrder = 0 } = {}) {
  const out = new Map();
  if (!cacheDir || !fs.existsSync(cacheDir)) return [];
  const targets = Array.isArray(files) && files.length ? files : CACHE_FILES;
  let orderCursor = Number(startOrder) || 0;
  for (const name of targets) {
    const fp = path.join(cacheDir, name);
    if (!fs.existsSync(fp)) continue;
    try {
      const st = fs.statSync(fp);
      if (st.size <= 0) continue;
      if (st.size > MAX_CACHE_FILE_BYTES) {
        if (typeof onSkip === 'function') onSkip(name, st.size, cacheDir);
        continue;
      }
      const list = extractEntriesFromFile(fp, { nowMs, startOrder: orderCursor });
      let maxOrder = orderCursor;
      for (const item of list) {
        if ((item._order || 0) > maxOrder) maxOrder = item._order;
        const prev = out.get(item.mediaKey);
        const itemScore = item.issuedAtMs || item.expiresAtMs || item._order || 0;
        const prevScore = prev ? (prev.issuedAtMs || prev.expiresAtMs || prev._order || 0) : -1;
        const shouldReplace = !prev
          || (prev.expired && !item.expired)
          || (prev.expired === item.expired && itemScore > prevScore);
        if (shouldReplace) {
          out.set(item.mediaKey, item);
        }
      }
      orderCursor = maxOrder + 1;
    } catch { /* ignore transient read error */ }
  }
  return sortAndDedupeVod(Array.from(out.values()));
}

/**
 * 自动探测本机所有微信（4.x xwechat / 3.x RadiumWMPF）小程序 Chromium Cache_Data 目录。
 * 优先返回 webview_<userhash>（微信小程序专用），按 data_1 最新修改时间排序。
 */
function detectCacheDirs({ appData = process.env.APPDATA || '', localAppData = process.env.LOCALAPPDATA || '', customDir = '' } = {}) {
  const candidates = [];
  const pushIfValid = (dir, kind, priority) => {
    if (!dir) return;
    const d1 = path.join(dir, 'data_1');
    if (!fs.existsSync(d1)) return;
    try {
      const st = fs.statSync(d1);
      candidates.push({
        dir,
        kind,
        priority,
        mtimeMs: st.mtimeMs,
        size: st.size
      });
    } catch { /* ignore */ }
  };

  if (customDir) {
    const norm = path.resolve(String(customDir).trim());
    pushIfValid(norm, 'custom', 0);
    pushIfValid(path.join(norm, 'Cache_Data'), 'custom', 0);
    pushIfValid(path.join(norm, 'Cache', 'Cache_Data'), 'custom', 0);
    if (candidates.length) {
      const seenCustom = new Set();
      return candidates.filter((c) => {
        const k = c.dir.toLowerCase();
        if (seenCustom.has(k)) return false;
        seenCustom.add(k);
        return true;
      });
    }
  }

  // 微信 4.x（xwechat radium）
  if (appData) {
    const profRoot = path.join(appData, 'Tencent', 'xwechat', 'radium', 'web', 'profiles');
    if (fs.existsSync(profRoot)) {
      try {
        for (const ent of fs.readdirSync(profRoot, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const low = ent.name.toLowerCase();
          const cd = path.join(profRoot, ent.name, 'Cache', 'Cache_Data');
          if (low.startsWith('webview_')) pushIfValid(cd, 'xwechat-webview', 1);
          else if (low.startsWith('multitab_')) pushIfValid(cd, 'xwechat-multitab', 3);
        }
      } catch { /* ignore */ }
    }

    // 微信 3.x（RadiumWMPF）
    const wmpfRoot = path.join(appData, 'Tencent', 'WeChat', 'XPlugin', 'Plugins', 'RadiumWMPF');
    if (fs.existsSync(wmpfRoot)) {
      try {
        for (const ver of fs.readdirSync(wmpfRoot, { withFileTypes: true })) {
          if (!ver.isDirectory()) continue;
          const cd = path.join(wmpfRoot, ver.name, 'extracted', 'runtime', 'Cache', 'Cache_Data');
          pushIfValid(cd, 'wechat3-wmpf', 2);
        }
      } catch { /* ignore */ }
    }
  }

  if (localAppData) {
    const alt = path.join(localAppData, 'Tencent', 'WeChat', 'Cache', 'Cache_Data');
    pushIfValid(alt, 'wechat-local', 4);
  }

  const seen = new Set();
  return candidates
    .sort((a, b) => (a.priority - b.priority) || (b.mtimeMs - a.mtimeMs))
    .filter((c) => {
      const k = c.dir.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

function formatClock(ms) {
  const d = new Date(Number(ms) || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function shortAssetTag(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    const seg = parts.length >= 2 ? parts[parts.length - 2] : (parts[0] || '');
    const clean = seg.replace(/[^a-zA-Z0-9]/g, '');
    return clean.slice(-6);
  } catch {
    return '';
  }
}

function toCaptureRecord(entry, opts = {}) {
  const historical = !!opts.historical;
  const cacheOrder = Number(opts.orderIndex) || 0;
  return {
    url: entry.url,
    method: 'GET',
    status: 200,
    contentType: entry.contentType || (entry.kind === 'hls' ? 'application/vnd.apple.mpegurl' : 'video/mp4'),
    contentLength: 0,
    headers: {
      referer: entry.appid ? DEFAULT_REFERER : '',
      'user-agent': DEFAULT_UA,
      origin: '',
      cookie: ''
    },
    fromCache: true,
    fromCacheScan: historical,
    cacheOrder,
    shortTag: shortAssetTag(entry.url),
    issuedAtMs: entry.issuedAtMs || 0,
    expiresAtMs: entry.expiresAtMs || 0
  };
}

class WeChatCacheWatcher {
  constructor(options = {}) {
    this.customDir = options.customDir || '';
    this.pollMs = Math.max(200, Number(options.pollMs) || 350);
    this.onCapture = typeof options.onCapture === 'function' ? options.onCapture : () => {};
    this.log = typeof options.log === 'function' ? options.log : () => {};

    this.running = false;
    this.activeDirs = [];
    this._timer = null;
    this._fileStats = new Map(); // dir -> { sig, perFile, lastScanAt }
    this._warnedOversize = new Set(); // dir|name warned once per session
    this._seenUrls = new Set();  // full URL strings already observed
    this._baselineEntries = [];  // non-cover videos observed on start() for optional recovery
    this._baselineCount = 0;
    this._emittedCount = 0;
    this._detectCache = null;    // { dir, sig, totalVideos, validVideos, at } 避免每次 emitState 重复整盘扫 data_3（#439）
    this._liveVideoKeys = new Set();
    this._liveValidKeys = new Set();
    this._lastD3ScanAt = 0;
    this._ticking = false;
  }

  _rememberSeenUrl(url) {
    if (!url) return;
    if (this._seenUrls.has(url)) return;
    this._seenUrls.add(url);
    if (this._seenUrls.size > MAX_SEEN_URLS) {
      let drop = 4000;
      for (const u of this._seenUrls) {
        this._seenUrls.delete(u);
        drop -= 1;
        if (drop <= 0) break;
      }
    }
  }

  _onSkipOversize(name, size, dir) {
    const key = `${dir}|${name}`;
    if (this._warnedOversize.has(key)) return;
    this._warnedOversize.add(key);
    this.log(`缓存文件过大已跳过 ${name}=${Math.round(size / 1024 / 1024)}MB（上限 ${Math.round(MAX_CACHE_FILE_BYTES / 1024 / 1024)}MB）`);
  }

  _cacheFileSummary(dir) {
    const parts = [];
    for (const name of CACHE_FILES) {
      try {
        const st = fs.statSync(path.join(dir, name));
        if (st.size > 0) parts.push(`${name}:${Math.round(st.size / 1024)}KB`);
      } catch { /* ignore */ }
    }
    return parts.join(',') || 'none';
  }

  detect({ fresh = false } = {}) {
    const dirs = detectCacheDirs({ customDir: this.customDir });
    const primary = dirs[0] || null;
    let validVideos = 0;
    let totalVideos = 0;
    if (primary) {
      const now = Date.now();
      const sig = this._fileSignatures(primary.dir).sig;
      const cacheHit = !fresh
        && this._detectCache
        && this._detectCache.dir === primary.dir
        && (this.running || (this._detectCache.sig === sig && (now - this._detectCache.at) < DETECT_CACHE_TTL_MS));
      if (cacheHit) {
        totalVideos = this.running ? Math.max(this._detectCache.totalVideos, this._liveVideoKeys.size) : this._detectCache.totalVideos;
        validVideos = this.running ? Math.max(this._detectCache.validVideos, this._liveValidKeys.size) : this._detectCache.validVideos;
      } else {
        const entries = scanCacheDir(primary.dir, { nowMs: now });
        for (const e of entries) {
          if (e.kind === 'video' || e.kind === 'hls') {
            totalVideos += 1;
            if (!e.expired) validVideos += 1;
          }
        }
        this._detectCache = { dir: primary.dir, sig, totalVideos, validVideos, at: now };
      }
    }
    return {
      found: dirs.length > 0,
      dirs: dirs.map((d) => ({ dir: d.dir, kind: d.kind, mtimeMs: d.mtimeMs, size: d.size })),
      activeDir: primary ? primary.dir : '',
      activeKind: primary ? primary.kind : '',
      totalVideos,
      validVideos
    };
  }

  /** 启动实时监听：默认以当前缓存为基线，只推送启动后新播放产生的视频与封面 */
  start({ customDir = '' } = {}) {
    if (customDir) this.customDir = customDir;
    const dirs = detectCacheDirs({ customDir: this.customDir });
    // 只监听 webview（或自定义目录），避免 multitab 普通网页刷屏；没有 webview 时回退全部探测目录
    const webviews = dirs.filter((d) => d.kind === 'custom' || d.kind === 'xwechat-webview' || d.kind === 'wechat3-wmpf');
    this.activeDirs = (webviews.length ? webviews : dirs).map((d) => d.dir);
    if (!this.activeDirs.length) {
      const err = new Error('未检测到微信小程序缓存目录（Cache_Data）。请先在电脑上打开一次微信和绿泡泡短剧，或在下方手动选择缓存目录。');
      err.code = 'NO_CACHE_DIR';
      throw err;
    }

    this._seenUrls.clear();
    this._baselineEntries = [];
    this._fileStats.clear();
    this._warnedOversize.clear();
    this._liveVideoKeys.clear();
    this._liveValidKeys.clear();
    this._emittedCount = 0;
    const now = Date.now();
    this._lastD3ScanAt = now;
    const baselineByKey = new Map();
    let baseOrderCursor = 0;
    for (const dir of this.activeDirs) {
      const entries = scanCacheDir(dir, {
        nowMs: now,
        files: CACHE_FILES,
        startOrder: baseOrderCursor,
        onSkip: (n, sz, d) => this._onSkipOversize(n, sz, d)
      });
      for (const e of entries) {
        if ((e._order || 0) >= baseOrderCursor) baseOrderCursor = e._order + 1;
        this._rememberSeenUrl(e.url);
        if (!e.isCover && (e.kind === 'video' || e.kind === 'hls')) {
          this._liveVideoKeys.add(e.mediaKey);
          if (!e.expired) {
            this._liveValidKeys.add(e.mediaKey);
            const prev = baselineByKey.get(e.mediaKey);
            if (!prev || (e.issuedAtMs || 0) > (prev.issuedAtMs || 0)) baselineByKey.set(e.mediaKey, e);
          }
        }
      }
      this._recordStat(dir, now);
    }
    this._baselineEntries = Array.from(baselineByKey.values())
      .sort(compareEntryDesc);
    this._baselineCount = this._seenUrls.size;
    const primarySig = this._fileSignatures(this.activeDirs[0]).sig;
    this._detectCache = {
      dir: this.activeDirs[0],
      sig: primarySig,
      totalVideos: this._liveVideoKeys.size,
      validVideos: this._liveValidKeys.size,
      at: now
    };
    this.running = true;
    this.log(`免代理缓存监听启动 目录=${this.activeDirs[0]} 基线=${this._baselineCount} 条 有效视频=${this._baselineEntries.length} 条 文件=${this._cacheFileSummary(this.activeDirs[0])}`);

    this._timer = setInterval(() => this._tick(), this.pollMs);
    return this.status();
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this.running = false;
    this.log(`免代理缓存监听停止 本次捕获=${this._emittedCount} 条`);
  }

  /** 返回启动基线里仍未过期、且签发时间不早于 sinceMs 的视频条目（新到旧，不改动 _seenUrls） */
  recentBaselineVideos({ sinceMs = 0, nowMs = Date.now() } = {}) {
    const minTs = Number(sinceMs) || 0;
    return this._baselineEntries
      .filter((e) => {
        if (!e || e.isCover || (e.kind !== 'video' && e.kind !== 'hls')) return false;
        if (e.expiresAtMs > 0 && e.expiresAtMs <= nowMs) return false;
        if (minTs > 0) {
          if (!e.issuedAtMs || e.issuedAtMs < minTs) return false;
        }
        return true;
      })
      .sort(compareEntryDesc);
  }

  /** 一键导入最近仍未过期的有效缓存视频与封面（哪怕在点开始之前刚播过） */
  scanRecent({ onlyValid = true, limit = 60 } = {}) {
    const dirs = this.activeDirs.length
      ? this.activeDirs
      : detectCacheDirs({ customDir: this.customDir })
        .filter((d) => d.kind === 'custom' || d.kind === 'xwechat-webview' || d.kind === 'wechat3-wmpf')
        .map((d) => d.dir);
    if (!dirs.length) {
      const err = new Error('未检测到微信小程序缓存目录，请先在微信里打开一次绿泡泡短剧');
      err.code = 'NO_CACHE_DIR';
      throw err;
    }
    const now = Date.now();
    const videos = [];
    const covers = [];
    let scanOrderCursor = 0;
    for (const dir of dirs) {
      const entries = scanCacheDir(dir, {
        nowMs: now,
        files: CACHE_FILES,
        startOrder: scanOrderCursor,
        onSkip: (n, sz, d) => this._onSkipOversize(n, sz, d)
      });
      for (const e of entries) {
        if ((e._order || 0) >= scanOrderCursor) scanOrderCursor = e._order + 1;
        if (e.isCover) {
          covers.push(e);
        } else {
          if (onlyValid && e.expired) continue;
          videos.push(e);
        }
      }
    }
    // 最新的 limit 条有效视频按播放/签发时间正序送入捕获列表（同秒按块发现顺序 _order 稳定排序，#472）
    const videoSlice = videos
      .sort(compareEntryAsc)
      .slice(-Math.max(1, limit));
    // 封面最多带最近 5 张即可，避免几百张封面刷爆导入计数
    const coverSlice = covers.slice(-5);

    let videoEmitted = 0;
    for (const e of videoSlice) {
      this._seenUrls.add(e.url);
      videoEmitted += 1;
      this.onCapture(toCaptureRecord(e, { historical: true, orderIndex: videoEmitted }));
      this._emittedCount += 1;
    }
    let coverEmitted = 0;
    for (const e of coverSlice) {
      this._seenUrls.add(e.url);
      this.onCapture(toCaptureRecord(e, { historical: true }));
      coverEmitted += 1;
    }
    this.log(`一键读取缓存：找到 ${videos.length} 条有效视频、${covers.length} 张封面，导入 ${videoEmitted} 条视频`);
    return { total: videos.length, imported: videoEmitted, covers: coverEmitted, dir: dirs[0] };
  }

  _fileSignatures(dir) {
    const perFile = {};
    const parts = [];
    for (const name of CACHE_FILES) {
      try {
        const st = fs.statSync(path.join(dir, name));
        if (st.size > 0 && st.size <= MAX_CACHE_FILE_BYTES) {
          const s = `${st.mtimeMs}:${st.size}`;
          perFile[name] = s;
          parts.push(`${name}:${s}`);
        }
      } catch { /* ignore */ }
    }
    return { sig: parts.join('|'), perFile };
  }

  _recordStat(dir, now) {
    const info = this._fileSignatures(dir);
    if (info.sig) this._fileStats.set(dir, { sig: info.sig, perFile: info.perFile, lastScanAt: now });
  }

  /** 立即强制扫一遍活跃缓存目录（包含 data_1 / data_2 / data_3），用于未捕获排查前消除 mtime 延迟 */
  pollNow({ force = true } = {}) {
    return this._tick({ force });
  }

  _tick({ force = false } = {}) {
    if (!this.running || this._ticking) return 0;
    this._ticking = true;
    let emitted = 0;
    try {
      const now = Date.now();
      for (const dir of this.activeDirs) {
        const info = this._fileSignatures(dir);
        if (!info.sig) continue;
        const prev = this._fileStats.get(dir);
        const d1Changed = !prev || info.perFile.data_1 !== prev.perFile.data_1;
        const d2Changed = !prev || info.perFile.data_2 !== prev.perFile.data_2;
        const d3Changed = !prev || info.perFile.data_3 !== prev.perFile.data_3;
        const scanD3 = force || (d3Changed && (now - this._lastD3ScanAt >= D3_TICK_THROTTLE_MS));
        const changed = d1Changed || d2Changed || scanD3;
        // Windows 对内存映射写入有时延迟更新 mtime，每 1.8 秒轻扫 data_1/data_2；data_3 节流或 force 时扫
        const heartbeat = !prev || (now - prev.lastScanAt >= 1800);
        if (!force && !changed && !heartbeat) continue;

        const files = [];
        if (force || heartbeat || d1Changed) files.push('data_1');
        if (force || heartbeat || d2Changed) files.push('data_2');
        if (scanD3) {
          files.push('data_3');
          this._lastD3ScanAt = now;
        }

        const nextPerFile = Object.assign({}, info.perFile);
        // 若本次 data_3 因节流未扫，保留旧的 data_3 签名以便节流期满后补扫
        if (!scanD3 && prev && prev.perFile && prev.perFile.data_3 !== undefined) {
          nextPerFile.data_3 = prev.perFile.data_3;
        }
        this._fileStats.set(dir, { sig: info.sig, perFile: nextPerFile, lastScanAt: now });
        const entries = scanCacheDir(dir, {
          nowMs: now,
          files,
          onSkip: (n, sz, d) => this._onSkipOversize(n, sz, d)
        });
        const fresh = [];
        for (const e of entries) {
          if (this._seenUrls.has(e.url)) continue;
          this._rememberSeenUrl(e.url);
          if (!e.isCover && (e.kind === 'video' || e.kind === 'hls')) {
            this._liveVideoKeys.add(e.mediaKey);
            if (!e.expired) this._liveValidKeys.add(e.mediaKey);
          }
          // 过滤明显已过期的旧残余条目（避免缓存回收重建导致旧链重现）
          if (e.expired && !e.isCover) continue;
          fresh.push(e);
        }
        for (const e of fresh) {
          this._emittedCount += 1;
          emitted += 1;
          this.onCapture(toCaptureRecord(e));
        }
      }
    } finally {
      this._ticking = false;
    }
    return emitted;
  }

  status() {
    const info = this.detect();
    return Object.assign(info, {
      running: this.running,
      baselineCount: this._baselineCount,
      emittedCount: this._emittedCount
    });
  }
}

module.exports = {
  CACHE_FILES,
  MAX_CACHE_FILE_BYTES,
  cleanCacheUrl,
  parseUrlTimestamps,
  classifyCacheUrl,
  compareEntryAsc,
  compareEntryDesc,
  extractEntriesFromBuffer,
  extractEntriesFromFile,
  scanCacheDir,
  detectCacheDirs,
  formatClock,
  shortAssetTag,
  toCaptureRecord,
  WeChatCacheWatcher
};
