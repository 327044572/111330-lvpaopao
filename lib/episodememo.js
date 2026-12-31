'use strict';

/**
 * 记住每一集的播放地址。
 *
 * 播放器会把看过的集缓存在本机：再播这一集（或停下来再继续）时，可能一条网络请求都不发，
 * 嗅探就什么都看不到（用户反馈：暂停后开嗅探、继续播放，一集都没抓到；划到某一集一直抓不到）。
 * 代理只能看见真正发出去的请求，所以这里把「认过号的那一集」的地址、请求头留一份，
 * 下次窗口切到这一集、却没有任何新请求时，直接把这一集补回列表。
 *
 * 只记视频/播放列表/音频，不记图片；签名有时效，太旧的地址下载可能失败，
 * 但用户在播放器里拖一下进度条，新地址会覆盖旧的。
 */

const fs = require('fs');
const path = require('path');
const { cleanDramaTitle, isNoiseDramaTitle, parseEpisodeLabel, decodeUnicodeEscapes } = require('./titleparse');

const MAX_ENTRIES = 600;
const TTL_MS = 12 * 60 * 60 * 1000;   // 半天以前的地址不再补回（多半早过期了）
const TITLE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 剧名/集号映射保留 30 天，重开读最近缓存也能还原剧名

function keyOf(drama, ep) {
  return `${String(drama || '').trim()}|${Number(ep) || 0}`;
}

class EpisodeMemo {
  constructor(options) {
    const o = options || {};
    this.ttlMs = Number(o.ttlMs) > 0 ? Number(o.ttlMs) : TTL_MS;
    this.titleTtlMs = Number(o.titleTtlMs) > 0 ? Number(o.titleTtlMs) : TITLE_TTL_MS;
    this.max = Number(o.max) > 0 ? Number(o.max) : MAX_ENTRIES;
    this.storePath = o.storePath ? String(o.storePath) : '';
    this.entries = new Map();      // 「剧名|集号」→ 快照，最近记的在最后
    this.mediaTitles = new Map();  // mediaKey → { drama, ep, title, totalEps, at }，用于跨重启还原历史缓存剧名
    this.dramaTotals = new Map();  // drama → totalEps
    this._saveTimer = null;
    if (this.storePath) this._loadFromDisk();
  }

  _loadFromDisk() {
    if (!this.storePath || !fs.existsSync(this.storePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
      const now = Date.now();
      let droppedNoise = false;
      if (raw && Array.isArray(raw.entries)) {
        for (const rec of raw.entries) {
          if (!rec || !rec.drama || !rec.ep || !rec.url) continue;
          const decodedDrama = decodeUnicodeEscapes(rec.drama);
          const decodedTitle = decodeUnicodeEscapes(rec.title || '');
          if (decodedDrama !== String(rec.drama) || decodedTitle !== String(rec.title || '')) droppedNoise = true;
          const drama = cleanDramaTitle(decodedDrama);
          if (!drama || isNoiseDramaTitle(drama)) { droppedNoise = true; continue; }
          if (now - (Number(rec.at) || 0) <= this.ttlMs) {
            const parsedTitle = decodedTitle ? parseEpisodeLabel(decodedTitle) : null;
            const title = (parsedTitle && parsedTitle.hadProgress)
              ? `${drama} ${parsedTitle.episode || `第${rec.ep}集`}`
              : decodedTitle;
            this.entries.set(keyOf(drama, rec.ep), Object.assign({}, rec, { drama, title }));
          }
        }
      }
      if (raw && Array.isArray(raw.mediaTitles)) {
        for (const [mk, info] of raw.mediaTitles) {
          if (!mk || !info || !info.title) continue;
          const decodedTitle = decodeUnicodeEscapes(info.title);
          const decodedDrama = decodeUnicodeEscapes(info.drama || '');
          if (decodedTitle !== String(info.title) || decodedDrama !== String(info.drama || '')) droppedNoise = true;
          const parsed = parseEpisodeLabel(decodedTitle);
          const drama = cleanDramaTitle(decodedDrama || parsed.drama);
          if (!drama || isNoiseDramaTitle(drama) || (parsed.isNoise && !decodedDrama)) {
            droppedNoise = true;
            continue;
          }
          if (now - (Number(info.at) || 0) <= this.titleTtlMs) {
            const ep = Number(info.ep) || parsed.ep || 0;
            const title = parsed.hadProgress
              ? `${drama}${ep ? ` 第${ep}集` : ''}`
              : decodedTitle;
            this.mediaTitles.set(String(mk), Object.assign({}, info, { drama, ep, title }));
          }
        }
      }
      if (raw && raw.dramaTotals && typeof raw.dramaTotals === 'object') {
        for (const [d, n] of Object.entries(raw.dramaTotals)) {
          const decodedKey = decodeUnicodeEscapes(d);
          if (decodedKey !== String(d)) droppedNoise = true;
          const clean = cleanDramaTitle(decodedKey);
          const v = Number(n) || 0;
          if (!clean || isNoiseDramaTitle(clean)) { droppedNoise = true; continue; }
          if (v > 0) this.dramaTotals.set(clean, Math.max(v, this.dramaTotals.get(clean) || 0));
        }
      }
      if (droppedNoise) this._saveSoon();
    } catch { /* 损坏的缓存文件忽略，不影响启动 */ }
  }

  _saveSoon() {
    if (!this.storePath || this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.flush();
    }, 800);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  flush() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (!this.storePath) return;
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      const payload = {
        v: 1,
        entries: Array.from(this.entries.values()),
        mediaTitles: Array.from(this.mediaTitles.entries()).slice(-this.max * 3),
        dramaTotals: Object.fromEntries(this.dramaTotals.entries())
      };
      const tmp = `${this.storePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload));
      fs.renameSync(tmp, this.storePath);
    } catch { /* ignore disk write failure */ }
  }

  rememberDramaTotal(drama, totalEps) {
    const d = cleanDramaTitle(drama);
    const n = Math.max(0, Number(totalEps) || 0);
    if (!d || isNoiseDramaTitle(d) || n <= 0) return 0;
    const prev = this.dramaTotals.get(d) || 0;
    if (n > prev) {
      this.dramaTotals.set(d, n);
      this._saveSoon();
      return n;
    }
    return prev;
  }

  dramaTotal(drama) {
    return this.dramaTotals.get(String(drama || '').trim()) || 0;
  }

  findByMediaKey(mediaKey, mediaKeyFn, now) {
    const mk = String(mediaKey || '').trim();
    if (!mk) return null;
    const at = Number(now) || Date.now();
    const hit = this.mediaTitles.get(mk);
    if (hit && (at - (Number(hit.at) || 0) <= this.titleTtlMs)) {
      const drama = cleanDramaTitle(hit.drama);
      if (drama && !isNoiseDramaTitle(drama)) {
        return Object.assign({}, hit, { drama });
      }
    }
    if (typeof mediaKeyFn === 'function') {
      for (const rec of this.entries.values()) {
        if (rec && rec.url && mediaKeyFn(rec.url) === mk) {
          const drama = cleanDramaTitle(rec.drama);
          if (drama && !isNoiseDramaTitle(drama)) {
            return { drama, ep: rec.ep, title: rec.title, at: rec.at };
          }
        }
      }
    }
    return null;
  }

  /**
   * 记下这一集的地址。
   * @param {object} item 已认出「剧名 第N集」的捕获记录
   * @returns {object|null} 存下来的快照
   */
  remember(item, now) {
    if (!item || !item.url) return null;
    const kind = String(item.kind || '');
    if (kind !== 'video' && kind !== 'hls' && kind !== 'audio') return null;
    const drama = cleanDramaTitle(item.drama);
    const ep = Number(item.ep) || 0;
    if (!drama || isNoiseDramaTitle(drama) || !ep) return null;
    const at = Number(now) || Date.now();
    const src = item.headers || {};
    const rawTitle = decodeUnicodeEscapes(item.title || '');
    const parsedTitle = rawTitle ? parseEpisodeLabel(rawTitle) : null;
    const title = (parsedTitle && parsedTitle.hadProgress)
      ? `${drama} 第${ep}集`
      : rawTitle;
    const snapshot = {
      drama,
      ep,
      title,
      url: String(item.url),
      mediaKey: String(item.mediaKey || ''),
      kind,
      label: String(item.label || ''),
      contentType: String(item.contentType || ''),
      size: Number(item.size) || 0,
      appid: String(item.appid || ''),
      referer: String(item.referer || ''),
      host: String(item.host || ''),
      hostname: String(item.hostname || ''),
      tail: String(item.tail || ''),
      headers: {
        referer: String(src.referer || ''),
        'user-agent': String(src['user-agent'] || ''),
        cookie: String(src.cookie || ''),
        origin: String(src.origin || '')
      },
      at
    };
    const key = keyOf(drama, ep);
    const prev = this.entries.get(key);
    // 重新记一遍时挪到队尾：Map 的遍历顺序就是「最近用过的在后面」
    this.entries.delete(key);
    this.entries.set(key, snapshot);
    if (item.mediaKey) {
      const nextMk = String(item.mediaKey);
      // 同一部剧同一集换了新片源时，顺手清掉旧片源指向该集的 mediaTitles 残留，防止两个不同片源同时宣称自己是第N集（#472）
      if (prev && prev.mediaKey && prev.mediaKey !== nextMk) {
        const prevTitle = this.mediaTitles.get(prev.mediaKey);
        if (prevTitle && cleanDramaTitle(prevTitle.drama) === drama && Number(prevTitle.ep) === ep) {
          this.mediaTitles.delete(prev.mediaKey);
        }
      }
      for (const [mk, info] of Array.from(this.mediaTitles.entries())) {
        if (mk !== nextMk && info && cleanDramaTitle(info.drama) === drama && Number(info.ep) === ep) {
          this.mediaTitles.delete(mk);
        }
      }
      this.mediaTitles.delete(nextMk);
      this.mediaTitles.set(nextMk, { drama, ep, title: snapshot.title, at });
    }
    this.prune(at);
    this._saveSoon();
    return snapshot;
  }

  /** 取某一集的快照；没有或太旧就返回 null（返回的是副本，改它不影响记下的） */
  get(drama, ep, now) {
    const key = keyOf(drama, ep);
    const found = this.entries.get(key);
    if (!found) return null;
    if (isNoiseDramaTitle(found.drama)) {
      this.entries.delete(key);
      return null;
    }
    const at = Number(now) || Date.now();
    if (at - found.at > this.ttlMs) {
      this.entries.delete(key);
      return null;
    }
    return Object.assign({}, found, { headers: Object.assign({}, found.headers) });
  }

  /** 如果这一集记下的恰好是指定地址（例如预载误认后被更正到下一集），清掉旧记录（含 mediaTitles 映射，#472） */
  forget(drama, ep, url, mediaKey) {
    const cleanDrama = cleanDramaTitle(drama);
    const n = Number(ep) || 0;
    const key = keyOf(cleanDrama || drama, n);
    const found = this.entries.get(key) || this.entries.get(keyOf(drama, n));
    if (!found) {
      if (!url && mediaKey && this.mediaTitles.delete(String(mediaKey))) {
        this._saveSoon();
        return true;
      }
      return false;
    }
    if (url && found.url !== String(url)) return false;
    this.entries.delete(key);
    this.entries.delete(keyOf(drama, n));
    const targetMk = String(mediaKey || found.mediaKey || '').trim();
    if (targetMk) {
      const hit = this.mediaTitles.get(targetMk);
      if (hit && (!n || Number(hit.ep) === n)) this.mediaTitles.delete(targetMk);
    }
    if (!url && cleanDrama && n) {
      for (const [mk, info] of Array.from(this.mediaTitles.entries())) {
        if (info && cleanDramaTitle(info.drama) === cleanDrama && Number(info.ep) === n) {
          this.mediaTitles.delete(mk);
        }
      }
    }
    this._saveSoon();
    return true;
  }

  /** 彻底忘掉某部剧的全部集号与地址记忆（entries + mediaTitles + dramaTotals），用于用户手动重置错绑记忆（#472） */
  forgetDrama(drama) {
    const target = cleanDramaTitle(drama);
    if (!target) return { entriesRemoved: 0, titlesRemoved: 0 };
    let entriesRemoved = 0;
    let titlesRemoved = 0;
    for (const [k, rec] of Array.from(this.entries.entries())) {
      if (rec && cleanDramaTitle(rec.drama) === target) {
        this.entries.delete(k);
        entriesRemoved += 1;
      }
    }
    for (const [mk, info] of Array.from(this.mediaTitles.entries())) {
      if (info && cleanDramaTitle(info.drama) === target) {
        this.mediaTitles.delete(mk);
        titlesRemoved += 1;
      }
    }
    this.dramaTotals.delete(target);
    if (entriesRemoved || titlesRemoved) this.flush();
    return { entriesRemoved, titlesRemoved };
  }

  /** 清空全部剧集记忆并立即落盘 */
  clearAll() {
    const entriesRemoved = this.entries.size;
    const titlesRemoved = this.mediaTitles.size;
    this.entries.clear();
    this.mediaTitles.clear();
    this.dramaTotals.clear();
    this.flush();
    return { entriesRemoved, titlesRemoved };
  }

  /** 太旧、太多的条目丢掉 */
  prune(now) {
    const at = Number(now) || Date.now();
    for (const [key, rec] of this.entries) {
      if (at - rec.at > this.ttlMs) this.entries.delete(key);
    }
    while (this.entries.size > this.max) {
      const first = this.entries.keys().next();
      if (first.done) break;
      this.entries.delete(first.value);
    }
  }

  size() {
    return this.entries.size;
  }
}

module.exports = { EpisodeMemo, keyOf, MAX_ENTRIES, TTL_MS };
