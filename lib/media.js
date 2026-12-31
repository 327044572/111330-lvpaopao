'use strict';

/**
 * 媒体识别规则：从一条代理请求里判断「这是不是要下载的东西」。
 *
 * 只看响应头 + 地址，不读正文。短剧小程序里一集通常是 mp4 或 m3u8（HLS），
 * 也可能带 m3u8 的变体播放列表（EXT-X-STREAM-INF）。封面图默认不抓，避免列表被图片刷满。
 */

const KIND = {
  video: '视频',
  audio: '音频',
  hls: 'HLS 播放列表',
  image: '图片',
  other: '文件'
};

const VIDEO_EXT = /\.(mp4|m4v|mov|flv|mkv|webm|avi|wmv|3gp)(?:$|[?#])/i;
const AUDIO_EXT = /\.(m4a|aac|mp3|ogg|opus|wav|flac)(?:$|[?#])/i;
const HLS_EXT = /\.(m3u8)(?:$|[?#])/i;
const TS_EXT = /\.(ts|m4s)(?:$|[?#])/i;
const IMAGE_EXT = /\.(jpe?g|png|gif|webp|heic|bmp)(?:$|[?#])/i;

const HLS_TYPE = /(application\/(vnd\.apple\.mpegurl|x-mpegurl|mpegurl)|audio\/mpegurl)/i;

function lower(value) {
  return String(value === undefined || value === null ? '' : value).toLowerCase();
}

// 短剧 CDN 的地址每次请求都会换一套时效签名（t/us/sign…），
// 去掉这些参数后才是「同一个文件」。只认常见的签名参数名，
// 带了别的参数（清晰度、分段号等）就保持原样，避免把不同内容并成一条。
const AUTH_QUERY = new Set([
  't', 'us', 'sign', 'signature', 'sig', 'token', 'access_token',
  'expire', 'expires', 'expired', 'hdnts', 'policy', 'auth_key',
  'authkey', 'timestamp', 'ts', 'nonce', 'st'
]);

/** 媒体文件的身份：同一份文件换了签名还是同一个 key；认不出来就退回完整地址 */
function mediaKey(url) {
  const raw = String(url || '');
  if (!raw) return '';
  let u;
  try {
    u = new URL(raw);
  } catch (e) {
    return raw.split('?')[0];
  }
  const params = Array.from(u.searchParams);
  if (!params.length) return `${u.host}${u.pathname}`;
  const allAuth = params.every(([key]) => AUTH_QUERY.has(String(key).toLowerCase()));
  return allAuth ? `${u.host}${u.pathname}` : raw;
}

const VOD_VARIANT_RE = /\/[^/]+\/([0-9a-zA-Z_-]{12,64})\/(f0|v\.f\d+)\.(mp4|m3u8)$/i;
const VOD_HOST_RE = /(?:vodpreview\.wxamedia\.com|wxamedia\.com|vod2?\.myqcloud\.com|myqcloud\.com)$/i;

/**
 * 识别腾讯云点播 / 微信小程序短剧同一片源的不同清晰度变体：
 *   原画：/.../<fileId>/f0.mp4
 *   转码：/.../<fileId>/v.f1713561.mp4
 * 同一集切换清晰度时会共享 <host>/<fileId>，但路径与文件名不同。
 */
function vodAssetInfo(url) {
  const raw = String(url || '');
  if (!raw) return null;
  let u;
  try {
    u = new URL(raw);
  } catch (e) {
    return null;
  }
  if (!VOD_HOST_RE.test(u.hostname)) return null;
  const m = u.pathname.match(VOD_VARIANT_RE);
  if (!m) return null;
  const fileId = m[1].toLowerCase();
  const variant = m[2].toLowerCase();
  const isOriginal = variant === 'f0';
  const tplMatch = variant.match(/^v\.f(\d+)$/);
  return {
    assetKey: `${u.host.toLowerCase()}/${fileId}`,
    fileId,
    variant,
    isOriginal,
    templateId: tplMatch ? Number(tplMatch[1]) : 0,
    ext: m[3].toLowerCase(),
    qualityLabel: isOriginal ? '原画 f0' : `转码 ${variant}`
  };
}

/**
 * 比较同一片源（assetKey 相同）的新旧清晰度变体：
 * - 'upgrade'：新变体更优（未过期优先、更大文件体积优先、原画 f0 优于转码 v.f*）
 * - 'keep'：现有变体更优或等价（绝不把高画质降级回低画质）
 * - 'unknown'：同为不同转码模板且缺文件大小，需要 HEAD 探测体积后再决定
 */
function preferVodCandidate(candidate, current) {
  if (!candidate) return 'keep';
  if (!current) return 'upgrade';
  const cExp = !!candidate.expired;
  const curExp = !!current.expired;
  if (curExp && !cExp) return 'upgrade';
  if (!curExp && cExp) return 'keep';

  const cSize = intOrZero(candidate.size);
  const curSize = intOrZero(current.size);
  if (cSize > 0 && curSize > 0) {
    if (cSize > curSize) return 'upgrade';
    if (cSize < curSize) return 'keep';
  }
  if (candidate.isOriginal && !current.isOriginal) return 'upgrade';
  if (!candidate.isOriginal && current.isOriginal) return 'keep';
  if (candidate.variant && current.variant && candidate.variant !== current.variant) return 'unknown';
  return 'keep';
}

function intOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * @param {object} r { url, contentType, contentLength }
 * @returns {{kind: string, label: string}|null} 不关心的请求返回 null
 */
function classify(r) {
  const url = String((r && r.url) || '');
  const type = lower(r && r.contentType).split(';')[0].trim();
  const size = intOrZero(r && r.contentLength);

  if (HLS_TYPE.test(type) || HLS_EXT.test(url)) {
    return { kind: 'hls', label: KIND.hls };
  }
  if (/^video\//.test(type) || VIDEO_EXT.test(url)) {
    return { kind: 'video', label: KIND.video };
  }
  if (/^audio\//.test(type) || AUDIO_EXT.test(url)) {
    return { kind: 'audio', label: KIND.audio };
  }
  // 分段文件只作为播放列表的附属，不单独进列表
  if (TS_EXT.test(url)) return null;
  if (/^image\//.test(type) || IMAGE_EXT.test(url)) {
    return { kind: 'image', label: KIND.image };
  }
  // CDN 有时候把 mp4 标成 application/octet-stream，地址里也没有扩展名：
  // 只认大于 1MB 的二进制响应，避免把接口 JSON、图片之类的混进来
  if ((type === 'application/octet-stream' || type === 'binary/octet-stream') && size >= 1024 * 1024) {
    return { kind: 'video', label: KIND.video };
  }
  return null;
}

/** 这个扩展名能不能直接交给下载中心（mp4 这类整文件） */
function isDirectMedia(kind) {
  return kind === 'video' || kind === 'audio';
}

/**
 * 是不是短剧的封面图。
 *
 * 绿泡泡短剧的封面走腾讯云存：
 *   https://wxaintpcos.wxqcloud.qq.com.cn/public/<appid>/WxaDramaCoverImage/<hash>.jpg
 * 列表里的图片默认不记（不然会被剧集缩略图刷满），但封面要单独记一份，
 * 用户才不用为了下封面去打开「也记图片」。
 */
const COVER_URL_RE = /\/wxa?drama-?cover-?image\//i;
const COVER_ANY_RE = /(drama-?cover|cover-?image|coverimg)/i;

function isCoverImage(url) {
  const raw = String(url || '');
  if (!raw) return false;
  if (!IMAGE_EXT.test(raw) && !/^image\//i.test(raw)) return false;
  let u;
  try {
    u = new URL(raw);
  } catch (e) {
    return COVER_URL_RE.test(raw) || COVER_ANY_RE.test(raw);
  }
  return COVER_URL_RE.test(`${u.host}${u.pathname}`) || COVER_ANY_RE.test(u.pathname);
}

/**
 * 封面图在列表里的合并键：按「剧」认，不按文件认。
 * 每集的播放页都会请求一张封面（地址里的 hash 各不相同），按文件认的话
 * 嗅探一集就多一条封面，列表很快被刷满；按剧认，一部剧只留最新那一条。
 */
function coverKeyOf(drama) {
  return `cover|${String(drama || '').trim()}`;
}

/**
 * 从地址里猜一个安全、可读的文件名。小程序里的地址经常没有扩展名，
 * 这时按类型补一个，再用时间戳避免重名。
 */
function guessName(r) {
  const url = String((r && r.url) || '');
  let pathname = '';
  try {
    pathname = new URL(url).pathname;
  } catch (e) {
    pathname = url.split('?')[0];
  }
  let base = pathname.split('/').filter(Boolean).pop() || '';
  try {
    base = decodeURIComponent(base);
  } catch (e) { /* 保持原样 */ }
  base = base.replace(/[\\/:*?"<>|\r\n\t]+/g, '_').replace(/\s+/g, ' ').trim();
  if (base.length > 80) {
    const dot = base.lastIndexOf('.');
    if (dot > 0) base = base.slice(0, 60) + base.slice(dot);
    else base = base.slice(0, 80);
  }
  const kind = (r && r.kind) || '';
  const ext = extensionFor(base, kind);
  if (!/\.[a-z0-9]{2,5}$/i.test(base)) {
    base = `${base || 'video'}`;
  }
  if (!base.toLowerCase().endsWith(ext)) base += ext;
  if (!/^\w/.test(base)) base = `media${base}`;
  return base;
}

function extensionFor(name, kind) {
  const m = String(name || '').match(/\.([a-z0-9]{2,5})$/i);
  if (m) return m[0].toLowerCase();
  if (kind === 'hls') return '.mp4';
  if (kind === 'audio') return '.m4a';
  if (kind === 'image') return '.jpg';
  return '.mp4';
}

/** 列表里显示的简短来源：域名 + 路径尾巴 */
function viewOf(url, contentType, contentLength) {
  let host = '';
  let hostname = '';
  let tail = '';
  try {
    const u = new URL(url);
    host = u.host;
    hostname = u.hostname;
    tail = u.pathname.split('/').filter(Boolean).slice(-2).join('/');
  } catch (e) {
    tail = String(url).slice(0, 60);
  }
  return {
    host,
    hostname,
    tail: tail.length > 70 ? `…${tail.slice(-70)}` : tail,
    size: intOrZero(contentLength)
  };
}

// ---------------- 小程序归属 ----------------

/**
 * 小程序发出去的请求，Referer 是它自己的页面框架：
 *   https://servicewechat.com/wx404dde55fb12df78/114/page-frame.html
 * 所以从 Referer 就能知道这条请求属于哪个小程序。
 */
const APPID_RE = /servicewechat\.com\/(wx[0-9a-f]{16})\//i;

function appidFromReferer(referer) {
  const m = String(referer || '').match(APPID_RE);
  return m ? m[1].toLowerCase() : '';
}

/** 已知的小程序，用来把 AppID 显示成名字、也用来认分享文字 */
const PRESETS = [
  {
    appid: 'wx404dde55fb12df78',
    name: '绿泡泡短剧',
    hosts: ['chong.qq.com', 'playlet.qq.com']
  }
];

function presetOf(appid) {
  const key = String(appid || '').toLowerCase();
  return PRESETS.find((p) => p.appid === key) || null;
}

function appNameOf(appid) {
  const p = presetOf(appid);
  return p ? p.name : '';
}

/**
 * 认三种输入：
 *   1. #小程序://绿泡泡短剧/74tyEoh5HQfz3ct   （微信里的分享文字，后面那段短链只有微信自己能解析）
 *   2. wx404dde55fb12df78                    （AppID）
 *   3. https://servicewechat.com/wx.../…      （小程序页面地址）
 * @returns {{appid: string, name: string, token: string, raw: string}|null}
 */
function parseBinding(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  const direct = raw.match(/^(wx[0-9a-f]{16})$/i);
  if (direct) {
    const appid = direct[1].toLowerCase();
    return { appid, name: appNameOf(appid), token: '', raw };
  }

  const fromReferer = raw.match(APPID_RE);
  if (fromReferer) {
    const appid = fromReferer[1].toLowerCase();
    return { appid, name: appNameOf(appid), token: '', raw };
  }

  // #小程序://名称/短链
  const share = raw.match(/#\s*小程序\s*:\/\/([^/\s]+)\/([A-Za-z0-9_-]+)?/);
  if (share) {
    const name = share[1].trim();
    const token = share[2] || '';
    const preset = PRESETS.find((p) => p.name === name)
      || PRESETS.find((p) => name.includes(p.name) || p.name.includes(name));
    return {
      appid: preset ? preset.appid : '',
      name: preset ? preset.name : name,
      token,
      raw
    };
  }

  return null;
}

module.exports = {
  KIND,
  classify,
  mediaKey,
  vodAssetInfo,
  preferVodCandidate,
  isDirectMedia,
  isCoverImage,
  coverKeyOf,
  guessName,
  extensionFor,
  viewOf,
  HLS_EXT,
  PRESETS,
  APPID_RE,
  appidFromReferer,
  presetOf,
  appNameOf,
  parseBinding
};
