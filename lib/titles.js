'use strict';

/**
 * 从接口返回的 JSON 里把「播放地址 → 标题」对上。
 *
 * 短剧小程序的播放地址是接口下发的，同一个对象里通常带着剧名/集名，比如
 *   { "drama_name": "某某短剧", "title": "第1集", "play_url": "https://…/f0.mp4?…" }
 * 只读 JSON，不改请求、不改页面。
 */

const MEDIA_URL = /^https?:\/\/[^\s"'<>\\]+\.(mp4|m3u8)(\?[^\s"'<>\\]*)?$/i;
const { cleanDramaTitle } = require('./titleparse');

// 常见的标题字段，按优先级排：越靠前越像「名字」
const TITLE_KEYS = [
  'title', 'episode_title', 'episodeTitle', 'video_title', 'videoTitle',
  'episode_name', 'episodeName', 'name', 'video_name', 'videoName',
  'sub_title', 'subTitle', 'short_title', 'shortTitle'
];

// 剧名之类的外层字段，跟集名拼起来更好认
const ALBUM_KEYS = [
  'drama_name', 'dramaName', 'playlet_name', 'playletName', 'shortplay_name',
  'album_name', 'albumName', 'series_name', 'seriesName', 'cid_name'
];

const MAX_URL_LEN = 4000;

function stringOf(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || MEDIA_URL.test(text)) return '';
  return text.length > 80 ? '' : text;
}

function pick(obj, keys) {
  for (const key of keys) {
    const text = stringOf(obj[key]);
    if (text) return text;
  }
  return '';
}

/** 这个对象自己带的播放地址（优先 play_url，其次任意字段里的 mp4/m3u8 地址） */
function urlOf(obj) {
  for (const key of ['play_url', 'playUrl', 'url', 'video_url', 'videoUrl', 'src']) {
    const value = obj[key];
    if (typeof value === 'string' && value.length <= MAX_URL_LEN && MEDIA_URL.test(value.trim())) {
      return value.trim();
    }
  }
  for (const key of Object.keys(obj)) {
    const value = obj[key];
    if (typeof value === 'string' && value.length <= MAX_URL_LEN && MEDIA_URL.test(value.trim())) {
      return value.trim();
    }
  }
  return '';
}

// 有些接口只给集数不给集名，用数字也能拼出「第N集」
const EPISODE_KEYS = ['episode', 'episode_no', 'episodeNo', 'ep', 'ep_num', 'epNum', 'num', 'index', 'sort'];

function episodeOf(obj) {
  for (const key of EPISODE_KEYS) {
    const value = obj[key];
    let n = 0;
    if (typeof value === 'number') n = value;
    else if (typeof value === 'string' && /^\d{1,4}$/.test(value.trim())) n = Number(value.trim());
    if (n > 0 && n < 10000) return n;
  }
  return 0;
}

/**
 * 解析正文：正常 JSON，或 JSONP（callback({...})）。
 * @returns {any|null}
 */
function parseJson(text) {
  let raw = String(text || '').trim();
  if (!raw) return null;
  if (raw[0] !== '{' && raw[0] !== '[') {
    const m = /^[\w.$]+\s*\(([\s\S]*)\)\s*;?\s*$/.exec(raw);
    if (!m) return null;
    raw = m[1].trim();
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

/**
 * @param {string} text JSON 正文
 * @returns {Array<{url: string, title: string}>}
 */
function extractTitles(text) {
  const data = parseJson(text);
  if (!data) return [];

  const out = [];
  const seen = new Set();

  const visit = (node, depth, albumName) => {
    if (!node || typeof node !== 'object' || depth > 10) return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, depth + 1, albumName);
      return;
    }
    // 剧名一般挂在上一层（drama_name 在 data 上，集名在每一集里），往下传
    const rawAlbum = pick(node, ALBUM_KEYS);
    const album = (rawAlbum ? cleanDramaTitle(rawAlbum) : '') || albumName;
    const url = urlOf(node);
    if (url) {
      const title = pick(node, TITLE_KEYS);
      const ep = episodeOf(node);
      let name = title;
      if (album && title && !title.includes(album)) name = `${album} ${title}`;
      else if (!name) name = album;
      if (!title && ep) name = album ? `${album} 第${ep}集` : `第${ep}集`;
      if (name && !seen.has(url)) {
        seen.add(url);
        out.push({ url, title: name });
      }
    }
    for (const key of Object.keys(node)) visit(node[key], depth + 1, album);
  };

  visit(data, 0, '');
  return out;
}

/**
 * 调试用：把 JSON 里的字段名列出来，认不出标题时写进日志，方便后面对着改规则。
 * @param {string} text
 * @param {number} [limit]
 */
function topKeys(text, limit) {
  const max = Number(limit) || 24;
  const data = parseJson(text);
  if (!data) return '(不是 JSON)';
  const out = [];
  const visit = (node, depth, prefix) => {
    if (!node || typeof node !== 'object' || depth > 2 || out.length >= max) return;
    if (Array.isArray(node)) {
      // 数组：看一眼第一个元素就够了（不额外占一层深度，字段名才能带上 data.list. 前缀）
      visit(node[0], depth, prefix);
      return;
    }
    for (const key of Object.keys(node)) {
      if (out.length >= max) return;
      const path = prefix ? `${prefix}.${key}` : key;
      out.push(path);
      const value = node[key];
      if (value && typeof value === 'object') visit(value, depth + 1, path);
    }
  };
  visit(data, 0, '');
  return out.join(',') || '(空)';
}

module.exports = { extractTitles, parseJson, topKeys, MEDIA_URL, TITLE_KEYS, ALBUM_KEYS, EPISODE_KEYS };
