'use strict';

/**
 * 剧名 / 进度文案 / 集数文本解析与去噪（单一可信源）。
 *
 * 解决反馈 #300 / #302：
 * 绿泡泡短剧播放页与列表页上常出现「观看至5集 共47集」「观看至1集 共52集」
 * 「观看至8集 共101集」等进度文案，容易被 UIA 误读为剧名并写入 episode-memo。
 * 这里统一识别、拆出 ep / totalEps、剥离进度文案，并拦截纯噪声剧名。
 */

const PROGRESS_FRAG_RE = /(?:^|[\s·•|/-])(?:已|上次)?(?:观看|看到)(?:至|到)?\s*第?\s*(\d{1,4})\s*集(?:\s*[·•|/-]?\s*(?:共|全)\s*(\d{1,4})\s*集)?/g;
const TOTAL_ONLY_RE = /(?:^|[\s·•|/-])(?:共|全)\s*(\d{1,4})\s*集(?=$|[\s·•|/-])/g;
const TOTAL_SUFFIX_RE = /(?:^|[\s·•|/-])(\d{1,4})\s*集全(?=$|[\s·•|/-])/g;
const UPDATE_TO_RE = /(?:^|[\s·•|/-])更新至\s*第?\s*(\d{1,4})\s*集(?:\s*[·•|/-]?\s*(?:共|全)\s*(\d{1,4})\s*集)?/g;
const EP_SLASH_TOTAL_RE = /第\s*(\d{1,4})\s*集\s*[/／]\s*(\d{1,4})(?:\s*集)?/g;
const PURE_EP_RE = /^第\s*(\d{1,4})\s*集(?:\s*(?:[（(\[【]?(?:完|大结局|全剧终|终|免费|试看|全)[）)\]】]?|[/／]\s*\d+(?:\s*集)?))?$/;
const RANGE_RE = /^\d{1,4}\s*[-/／]\s*\d{1,4}$/;
const PURE_DIGITS_RE = /^\d+$/;
const UI_NOISE_RE = /^(?:热评|选集|目录|简介|继续观看|追剧|收藏|分享|点赞|评论|免费观看|立即观看|展开|收起|详情|推荐|剧场|缓存视频(?:\s*#\d+)?)$/;

function trimEdges(text) {
  return String(text || '')
    .replace(/^[\s·•|/\\\-—_（）()]+/, '')
    .replace(/[\s·•|/\\\-—_（）()]+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * 还原误落入文本的字面 \uXXXX 转义（例如旧版 PowerShell 单引号输出的 \u7b2c65\u96c6）。
 * @param {string} text
 * @returns {string}
 */
function decodeUnicodeEscapes(text) {
  const raw = String(text || '');
  if (!raw.includes('\\u')) return raw;
  return raw.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

/**
 * 解析字符串中的观看进度/总集数文案（如「观看至5集 共47集」）。
 * 绝不误伤「共度余生」「全能奶爸」「更新人生」等正常剧名。
 *
 * @param {string} text
 * @returns {{ matched: boolean, ep: number, totalEps: number, stripped: string }}
 */
function parseProgressText(text) {
  const raw = decodeUnicodeEscapes(text).trim();
  if (!raw) return { matched: false, ep: 0, totalEps: 0, stripped: '' };

  let matched = false;
  let ep = 0;
  let totalEps = 0;
  let work = raw;

  const stripWith = (re, onMatch) => {
    re.lastIndex = 0;
    work = work.replace(re, (...args) => {
      matched = true;
      onMatch(args);
      return ' ';
    });
  };

  stripWith(PROGRESS_FRAG_RE, (m) => {
    const e = Number(m[1]) || 0;
    const t = Number(m[2]) || 0;
    if (e > 0 && e <= 2000 && !ep) ep = e;
    if (t > 0 && t <= 2000 && t > totalEps) totalEps = t;
  });

  stripWith(EP_SLASH_TOTAL_RE, (m) => {
    const e = Number(m[1]) || 0;
    const t = Number(m[2]) || 0;
    if (e > 0 && e <= 2000 && !ep) ep = e;
    if (t > 0 && t <= 2000 && t > totalEps) totalEps = t;
  });

  stripWith(UPDATE_TO_RE, (m) => {
    const t = Number(m[2]) || Number(m[1]) || 0;
    if (t > 0 && t <= 2000 && t > totalEps) totalEps = t;
  });

  stripWith(TOTAL_ONLY_RE, (m) => {
    const t = Number(m[1]) || 0;
    if (t > 0 && t <= 2000 && t > totalEps) totalEps = t;
  });

  stripWith(TOTAL_SUFFIX_RE, (m) => {
    const t = Number(m[1]) || 0;
    if (t > 0 && t <= 2000 && t > totalEps) totalEps = t;
  });

  if (!matched) {
    return { matched: false, ep: 0, totalEps: 0, stripped: raw };
  }

  return {
    matched: true,
    ep,
    totalEps,
    stripped: trimEdges(work)
  };
}

/**
 * 判断一个字符串是否不能作为「剧名」（纯进度文案、纯数字、集号、UI 按钮词等）。
 * @param {string} text
 * @returns {boolean}
 */
function isNoiseDramaTitle(text) {
  const s = decodeUnicodeEscapes(text).trim();
  if (!s) return true;
  if (PURE_DIGITS_RE.test(s)) return true;
  if (RANGE_RE.test(s)) return true;
  if (PURE_EP_RE.test(s)) return true;
  if (UI_NOISE_RE.test(s)) return true;
  const prog = parseProgressText(s);
  if (prog.matched && !prog.stripped) return true;
  if (prog.stripped && (PURE_DIGITS_RE.test(prog.stripped) || RANGE_RE.test(prog.stripped) || UI_NOISE_RE.test(prog.stripped) || PURE_EP_RE.test(prog.stripped))) {
    return true;
  }
  return false;
}

/**
 * 清洗剧名：剥离附带的进度文案；若本身是纯噪声则返回空串。
 * @param {string} text
 * @returns {string}
 */
function cleanDramaTitle(text) {
  const prog = parseProgressText(text);
  const candidate = trimEdges(prog.stripped);
  if (!candidate || isNoiseDramaTitle(candidate)) return '';
  return candidate;
}

/**
 * 拆解类似「被赶出家门那天，我带着五个女儿发家了 第3集」或「观看至5集 共47集 第3集」的标签。
 * @param {string} label
 * @returns {{ drama: string, ep: number, episode: string, totalEps: number, hadProgress: boolean, isNoise: boolean }}
 */
function parseEpisodeLabel(label) {
  const raw = decodeUnicodeEscapes(label).trim();
  if (!raw) {
    return { drama: '', ep: 0, episode: '', totalEps: 0, hadProgress: false, isNoise: true };
  }

  // 先取末尾或独立的「第N集」，避免被「观看至5集」干扰
  let ep = 0;
  let head = raw;
  const trailingEp = /(?:^|\s)第\s*(\d{1,4})\s*集(?:\s*(?:[（(\[【]?(?:共\s*\d+\s*集|全\s*\d+\s*集|完|大结局|全剧终|终|免费|试看|全)[）)\]】]?|[/／]\s*\d+(?:\s*集)?))?\s*$/.exec(raw);
  if (trailingEp) {
    ep = Number(trailingEp[1]) || 0;
    head = raw.slice(0, trailingEp.index).trim();
  }

  const prog = parseProgressText(head);
  const drama = trimEdges(prog.stripped);
  const isNoise = !drama || isNoiseDramaTitle(drama);
  const totalEps = prog.totalEps || 0;
  const finalEp = ep || prog.ep || 0;
  return {
    drama: isNoise ? '' : drama,
    ep: finalEp,
    episode: finalEp ? `第${finalEp}集` : '',
    totalEps,
    hadProgress: prog.matched,
    isNoise
  };
}

module.exports = {
  decodeUnicodeEscapes,
  parseProgressText,
  isNoiseDramaTitle,
  cleanDramaTitle,
  parseEpisodeLabel
};
