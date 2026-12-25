'use strict';

/**
 * 下载文件名。
 *
 * 这个小程序的接口走微信内部通道，抓不到剧名/集名；集号是照着微信窗口上的
 * 「第N集」对出来的（见 episodeindex.js）。标题能认出来（别的程序或以后接口能读到）时优先用标题。
 *
 * 嗅探到的视频如果一直没等到窗口真的切到它这一集（多半是预载的下一集），
 * 会带 titleState=pending/unknown：那种不猜集数，文件名叫「剧名 集号不明.mp4」。
 */

const fs = require('fs');
const path = require('path');
const media = require('./media');
const { parseEpisodeLabel, isNoiseDramaTitle, decodeUnicodeEscapes } = require('./titleparse');

function sanitize(name) {
  return String(name || '').replace(/[\\/:*?"<>|\r\n\t]+/g, '_');
}

/**
 * @param {object} item 抓到的记录（url/kind/title）
 * @param {number} index 从 1 开始的集数；0 表示只有一个、不编号
 * @param {string} prefix 剧名（选填）
 * @param {{ lockPrefix?: boolean }} [options]
 */
function fileName(item, index, prefix, options) {
  const lead = decodeUnicodeEscapes(String(prefix || '')).trim();
  const lockPrefix = !!((options && options.lockPrefix) || (item && item.prefixLocked));
  const title = decodeUnicodeEscapes(String((item && item.title) || '')).trim();
  const ext = media.extensionFor(title, item && item.kind);

  // 封面图：列表里按剧只留一条（见 media.coverKeyOf），存下来也叫「剧名 封面.jpg」，
  // 和「下载封面」按钮存的名字一致，不会留下一个 hash 文件名
  if (item && item.isCover && item.kind === 'image') {
    const rawDrama = decodeUnicodeEscapes(String(item.drama || '')).trim();
    const who = lead || (isNoiseDramaTitle(rawDrama) ? '' : rawDrama);
    return sanitize(who ? `${who} 封面${ext}` : `封面${ext}`);
  }

  // 没等到窗口的「第N集」：宁愿写「集号不明」，也不按顺序编一个可能错的集数。
  // index 只在同一批有多个不明条目时用作括号序号，避免重名，不是集数。
  if (!title && item && (item.titleState === 'unknown' || item.titleState === 'pending')) {
    const tag = index > 0 ? `集号不明(${index})` : '集号不明';
    return sanitize(lead ? `${lead} ${tag}${ext}` : `${tag}${ext}`);
  }

  if (title) {
    const parsed = parseEpisodeLabel(title);
    // 进度文案（「观看至5集 共47集 第3集」）绝不能当文件名里的剧名（#300/#302）；
    // 用户手动锁定了剧名（lockPrefix）时也优先使用用户填的剧名。
    if (parsed.hadProgress || parsed.isNoise || (lockPrefix && lead)) {
      if (parsed.ep > 0) {
        if (lead) return sanitize(`${lead} 第${parsed.ep}集${ext}`);
        if (parsed.drama) return sanitize(`${parsed.drama} 第${parsed.ep}集${ext}`);
        return sanitize(`第${parsed.ep}集${ext}`);
      }
      if (parsed.hadProgress && !parsed.drama) {
        if (index > 0) {
          const ep = `第${index}集${ext}`;
          return sanitize(lead ? `${lead} ${ep}` : ep);
        }
        if (lead) return sanitize(`${lead}${ext}`);
        return sanitize(media.guessName({ url: item && item.url, kind: item && item.kind }));
      }
      if (lead && parsed.isNoise) {
        const ep = index > 0 ? `第${index}集${ext}` : ext;
        return sanitize(index > 0 ? `${lead} ${ep}` : `${lead}${ext}`);
      }
    }
    const base = title.length > 60 ? title.slice(0, 60) : title;
    const named = base.toLowerCase().endsWith(ext) ? base : `${base}${ext}`;
    // 标题里已经带了「第N集」（窗口读到的就是「剧名 第3集」）就不再套集数前缀，
    // 免得出现「剧名 1. 剧名 第3集.mp4」这种重复
    if (/第\s*\d+\s*集/.test(named)) return sanitize(named);
    if (!lead) return sanitize(`${index > 0 ? `${index}. ` : ''}${named}`);
    if (named.startsWith(lead)) return sanitize(`${index > 0 ? `${index}. ` : ''}${named}`);
    return sanitize(`${lead} ${index > 0 ? `${index}. ` : ''}${named}`);
  }

  if (index > 0) {
    const ep = `第${index}集${ext}`;
    return sanitize(lead ? `${lead} ${ep}` : ep);
  }

  if (lead) return sanitize(`${lead}${ext}`);

  return sanitize(media.guessName({ url: item && item.url, kind: item && item.kind }));
}

/**
 * 目标文件已经存在时换一个不重名的名字（「xx (2).mp4」）。
 * 同一批里万一还是撞了名，也只用新名字，绝不拿后下的覆盖先下的。
 */
function uniquePath(dir, filename) {
  const base = String(filename || 'download');
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  let dest = path.join(dir, base);
  for (let n = 2; fs.existsSync(dest) && n < 1000; n += 1) {
    dest = path.join(dir, `${stem} (${n})${ext}`);
  }
  return dest;
}

module.exports = { fileName, sanitize, uniquePath };
