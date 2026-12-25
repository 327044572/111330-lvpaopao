/**
 * 微信（绿泡泡）本地聊天文件扫描与导出。
 *
 * 只读用户自己的微信数据目录，不联网、不登录、不解锁任何内容：
 *   - 微信 3.x：WeChat Files\<wxid>\FileStorage\{Image,Video,File,MsgAttach}\...
 *   - 微信 4.x：xwechat_files\<wxid>\msg\{attach,file,video}\...
 * 图片在本地是 .dat（单字节异或），能识别出来的顺手还原成 jpg/png/gif，
 * 认不出来的原样导出，不猜、不破坏原文件。
 */

'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.heic', '.dat']);
const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.avi', '.flv', '.wmv', '.ts', '.3gp']);
const AUDIO_EXT = new Set(['.silk', '.amr', '.mp3', '.m4a', '.wav', '.aac', '.ogg', '.opus']);
const JUNK_EXT = new Set(['.db', '.db-wal', '.db-shm', '.ini', '.log', '.tmp', '.part', '.crdownload', '.lnk', '.xml']);

const IGNORE_DIR = new Set([
  'cache', 'thumb', 'thumbs', 'thumbnail', 'temp', 'tmp', 'crash', 'log', 'logs',
  'backup', 'applet', 'emoji', 'customemotion', 'sns', 'favorites', 'favorite',
  'recycle', 'trash', 'node_modules', 'system', 'config', 'headimage', 'avatar'
]);

const MAX_DEPTH = 10;
const MAX_FILES = 60000;
const MAX_DAT_DECODE = 64 * 1024 * 1024;

const TYPE_LABEL = { image: '图片', video: '视频', audio: '语音', file: '文件', other: '其他' };

/** 微信图片 .dat 的明文头：先按头的几个字节猜出异或键 */
const DAT_SIGNATURES = [
  { bytes: [0xff, 0xd8, 0xff], ext: '.jpg' },
  { bytes: [0x89, 0x50, 0x4e, 0x47], ext: '.png' },
  { bytes: [0x47, 0x49, 0x46], ext: '.gif' },
  { bytes: [0x42, 0x4d], ext: '.bmp' },
  { bytes: [0x52, 0x49, 0x46, 0x46], ext: '.webp' }
];

function normalizeDir(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  const abs = path.resolve(raw);
  return abs;
}

/** 判断用户选的是不是一个像样的微信数据目录（只做提示，不强制） */
function detectLayout(dir) {
  const p = String(dir || '').toLowerCase();
  if (!p) return { kind: 'none', label: '', accounts: [] };
  const base = path.basename(p);
  if (base === 'xwechat_files' || p.includes(`${path.sep}xwechat_files`)) {
    return { kind: 'v4', label: '微信 4.x 数据目录', accounts: [] };
  }
  if (base === 'wechat files' || p.includes(`${path.sep}wechat files`)) {
    return { kind: 'v3', label: '微信 3.x 数据目录', accounts: [] };
  }
  return { kind: 'unknown', label: '未识别为微信目录', accounts: [] };
}

function isIgnoredDir(name) {
  return IGNORE_DIR.has(String(name).toLowerCase());
}

function extOf(name) {
  return path.extname(String(name)).toLowerCase();
}

function guessType(relPath, ext) {
  const segs = String(relPath).toLowerCase().split(/[\\/]+/);
  if (segs.some((s) => s === 'img' || s === 'image' || s === 'image2')) return 'image';
  if (segs.some((s) => s === 'vid' || s === 'video')) return 'video';
  if (segs.some((s) => s === 'audio' || s === 'voice')) return 'audio';
  if (segs.some((s) => s === 'file' || s === 'files')) return 'file';
  if (IMAGE_EXT.has(ext)) return 'image';
  if (VIDEO_EXT.has(ext)) return 'video';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (!JUNK_EXT.has(ext)) return 'file';
  return 'other';
}

/** attach/<md5>/... 里的 <md5> 就是会话标识（微信没有在文件名里留下聊天名） */
function chatKeyOf(relPath) {
  const segs = String(relPath).split(/[\\/]+/);
  for (let i = 0; i < segs.length - 1; i += 1) {
    const s = segs[i].toLowerCase();
    if (s === 'attach' || s === 'msgattach') return segs[i + 1] || '';
  }
  return '';
}

/** 从 2024-05 这样的目录名取月份；取不到返回空串 */
function monthOf(relPath) {
  const segs = String(relPath).split(/[\\/]+/);
  for (const s of segs) {
    const m = /^(\d{4})-(\d{2})$/.exec(s);
    if (m) return `${m[1]}-${m[2]}`;
  }
  return '';
}

function safeName(name) {
  const raw = String(name || 'file').trim() || 'file';
  const cleaned = raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120);
  return cleaned || 'file';
}

/** 目录里已存在同名文件时，加 (1)(2)… 后缀 */
function uniquePath(dir, name) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let candidate = path.join(dir, name);
  let n = 0;
  while (fs.existsSync(candidate)) {
    n += 1;
    candidate = path.join(dir, `${base} (${n})${ext}`);
    if (n > 9999) break;
  }
  return candidate;
}

/**
 * 识别并还原微信 3.x 的 .dat 图片（整文件单字节异或）。
 * 返回 { buffer, ext } 或 null（认不出来就原样导出）。
 */
function decodeDat(buffer) {
  if (!buffer || buffer.length < 8) return null;
  for (const sig of DAT_SIGNATURES) {
    const key = buffer[0] ^ sig.bytes[0];
    let ok = true;
    for (let i = 1; i < sig.bytes.length; i += 1) {
      if ((buffer[i] ^ key) !== sig.bytes[i]) { ok = false; break; }
    }
    if (!ok) continue;
    const out = Buffer.allocUnsafe(buffer.length);
    for (let i = 0; i < buffer.length; i += 1) out[i] = buffer[i] ^ key;
    return { buffer: out, ext: sig.ext };
  }
  return null;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function yieldToLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * 递归扫描。不跟随符号链接，深度和文件数都有上限，避免选错盘符时卡死。
 * onProgress({ dirs, files }) 用来给界面报进度。
 */
async function scanDir(options) {
  const o = options || {};
  const root = normalizeDir(o.root);
  if (!root) throw new Error('请先选择微信数据目录');
  let stat;
  try {
    stat = await fsp.stat(root);
  } catch (e) {
    throw new Error(`目录打不开：${root}`);
  }
  if (!stat.isDirectory()) throw new Error('选的不是文件夹');

  const maxFiles = Math.max(1, Number(o.maxFiles) || MAX_FILES);
  const signal = o.signal;
  const items = [];
  const stack = [{ dir: root, depth: 0 }];
  let dirs = 0;
  let truncated = false;
  let lastReport = 0;

  while (stack.length) {
    if (signal && signal.aborted) {
      const err = new Error('已取消');
      err.code = 'ABORTED';
      throw err;
    }
    const { dir, depth } = stack.pop();
    dirs += 1;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (e) {
      continue; // 没权限的目录直接跳过，不影响整体
    }
    for (const ent of entries) {
      if (signal && signal.aborted) break;
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (depth < MAX_DEPTH && !isIgnoredDir(ent.name)) stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!ent.isFile()) continue;

      const ext = extOf(ent.name);
      const rel = path.relative(root, full);
      const type = guessType(rel, ext);
      if (type === 'other' || JUNK_EXT.has(ext)) continue;

      let st;
      try {
        st = await fsp.stat(full);
      } catch (e) {
        continue;
      }
      if (!st.size) continue;

      items.push({
        id: full,
        path: full,
        rel,
        name: ent.name,
        ext,
        type,
        size: st.size,
        mtime: st.mtimeMs,
        month: monthOf(rel),
        chat: chatKeyOf(rel)
      });
      if (items.length >= maxFiles) { truncated = true; break; }
    }
    if (truncated) break;

    const now = Date.now();
    if (now - lastReport > 250) {
      lastReport = now;
      if (typeof o.onProgress === 'function') o.onProgress({ dirs, files: items.length, current: dir });
      await yieldToLoop();
    }
  }

  if (typeof o.onProgress === 'function') o.onProgress({ dirs, files: items.length, current: '' });
  items.sort((a, b) => b.mtime - a.mtime);
  return { root, items, truncated, dirs };
}

/** 把扫描结果按类型 / 关键词 / 月份过滤，并分页 */
function filterItems(items, query) {
  const q = query || {};
  const type = String(q.type || 'all');
  const keyword = String(q.q || '').trim().toLowerCase();
  const month = String(q.month || '');
  const out = [];
  for (const it of items) {
    if (type !== 'all' && it.type !== type) continue;
    if (month && it.month !== month) continue;
    if (keyword) {
      const hay = `${it.name} ${it.rel} ${it.chat}`.toLowerCase();
      if (!hay.includes(keyword)) continue;
    }
    out.push(it);
  }
  return out;
}

function summarize(items) {
  const byType = { image: 0, video: 0, audio: 0, file: 0, other: 0 };
  let bytes = 0;
  const months = new Set();
  for (const it of items) {
    byType[it.type] = (byType[it.type] || 0) + 1;
    bytes += it.size;
    if (it.month) months.add(it.month);
  }
  return { total: items.length, bytes, byType, months: Array.from(months).sort().reverse() };
}

async function copyWithHash(src, dest, signal) {
  const hash = crypto.createHash('sha256');
  const tmp = `${dest}.zcpart`;
  await new Promise((resolve, reject) => {
    const rs = fs.createReadStream(src);
    const ws = fs.createWriteStream(tmp);
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      rs.destroy();
      ws.destroy();
      if (err) {
        fs.promises.unlink(tmp).catch(() => {});
        reject(err);
      } else {
        resolve();
      }
    };
    rs.on('error', finish);
    ws.on('error', finish);
    rs.on('data', (chunk) => hash.update(chunk));
    if (signal) {
      signal.addEventListener('abort', () => finish(Object.assign(new Error('已取消'), { code: 'ABORTED' })), { once: true });
    }
    ws.on('finish', () => {
      if (signal && signal.aborted) return finish(Object.assign(new Error('已取消'), { code: 'ABORTED' }));
      finish(null);
    });
    rs.pipe(ws);
  });
  await fsp.rename(tmp, dest);
  return hash.digest('hex');
}

/**
 * 导出选中的条目。
 * keepFolder=true 时在目标目录下保留微信原来的相对路径（看得出月份和会话），否则全部平铺。
 * 同一次导出里内容完全相同的文件只留一份。
 */
async function exportItems(options) {
  const o = options || {};
  const destRoot = normalizeDir(o.destDir);
  if (!destRoot) throw new Error('请先选择导出目录');
  const list = Array.isArray(o.items) ? o.items.filter((it) => it && it.path) : [];
  if (!list.length) throw new Error('没有选中要导出的文件');
  await fsp.mkdir(destRoot, { recursive: true });

  const signal = o.signal;
  const seen = new Map();
  const files = [];
  let copied = 0;
  let skipped = 0;
  let bytes = 0;

  for (let i = 0; i < list.length; i += 1) {
    if (signal && signal.aborted) {
      const err = new Error('已取消');
      err.code = 'ABORTED';
      throw err;
    }
    const it = list[i];
    if (typeof o.onProgress === 'function') {
      o.onProgress({ done: i, total: list.length, copied, skipped, bytes, current: it.name });
    }

    let relDir = '';
    let name = safeName(it.name);
    if (o.keepFolder) relDir = path.dirname(it.rel || '');
    const outDir = relDir && relDir !== '.' ? path.join(destRoot, relDir.split(path.sep).map(safeName).join(path.sep)) : destRoot;

    try {
      await fsp.mkdir(outDir, { recursive: true });

      // .dat 图片：先尝试还原成真实图片格式
      if (it.type === 'image' && it.ext === '.dat' && it.size <= MAX_DAT_DECODE) {
        const buf = await fsp.readFile(it.path);
        const decoded = decodeDat(buf);
        if (decoded) {
          name = `${safeName(it.name.slice(0, it.name.length - it.ext.length))}${decoded.ext}`;
          const hash = sha256(decoded.buffer);
          if (seen.has(hash)) {
            skipped += 1;
            seen.set(hash, seen.get(hash) + 1);
            continue;
          }
          const dest = uniquePath(outDir, name);
          await fsp.writeFile(dest, decoded.buffer);
          seen.set(hash, 1);
          copied += 1;
          bytes += decoded.buffer.length;
          files.push({ src: it.path, dest, size: decoded.buffer.length, type: it.type, note: '已还原为图片' });
          continue;
        }
      }

      const hash = await copyWithHash(it.path, uniquePath(outDir, name), signal);
      if (seen.has(hash)) {
        skipped += 1;
        seen.set(hash, seen.get(hash) + 1);
        continue;
      }
      seen.set(hash, 1);
      copied += 1;
      bytes += it.size;
      files.push({ src: it.path, dest: path.join(outDir, name), size: it.size, type: it.type, note: '' });
    } catch (err) {
      if (err && err.code === 'ABORTED') throw err;
      skipped += 1;
    }
  }

  if (typeof o.onProgress === 'function') {
    o.onProgress({ done: list.length, total: list.length, copied, skipped, bytes, current: '' });
  }
  return { destDir: destRoot, copied, skipped, bytes, files };
}

module.exports = {
  TYPE_LABEL,
  IMAGE_EXT,
  VIDEO_EXT,
  AUDIO_EXT,
  normalizeDir,
  detectLayout,
  guessType,
  chatKeyOf,
  monthOf,
  safeName,
  uniquePath,
  decodeDat,
  scanDir,
  filterItems,
  summarize,
  exportItems
};
