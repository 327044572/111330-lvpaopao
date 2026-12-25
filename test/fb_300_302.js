'use strict';

/**
 * 反馈 #300 & #302 回归测试：
 * 1) 进度文案「观看至5集 共47集」/「观看至1集 共52集」/「观看至8集 共101集」解析为 ep + totalEps，绝不当剧名；
 * 2) 用户手动填写剧名（prefixLocked）锁定优先级，不被自动识别、autopilot 或进度文案覆盖；
 * 3) EpisodeMemo 启动清洗历史被污染的「观看至X集 共Y集」条目，且拒绝写入新噪声；
 * 4) naming.fileName 剥离进度文案并尊重锁定剧名；
 * 5) cachewatcher 过滤 adx-game-material.dataeye.com 广告视频，且不为非短剧强挂默认 AppID；
 * 6) EpisodeIndex + main.js 跳集（ep3→ep39）、未定名条目重请求认领、ep1/ep39 归属、totalEps 刷新不打断 settleTimer。
 *
 * 运行：node plugins/com.111330.lvpaopao/test/fb_300_302.js
 */

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const PLUGIN = path.resolve(__dirname, '..');
const MAIN = path.join(PLUGIN, 'main.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lvpaopao-fb300-'));

const tp = require('../lib/titleparse');
const naming = require('../lib/naming');
const cw = require('../lib/cachewatcher');
const media = require('../lib/media');
const { WindowTitles } = require('../lib/windowtitle');
const { EpisodeIndex } = require('../lib/episodeindex');
const { EpisodeMemo } = require('../lib/episodememo');

let passed = 0;
let failed = 0;
function t(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('  ✓ ' + name);
  } catch (e) {
    failed += 1;
    console.log('  ✗ ' + name + ' — ' + ((e && e.stack) || e));
  }
}

// ---------------- 1. titleparse ----------------
console.log('\n[1] titleparse & WindowTitles (#300/#302)');

t('观看至5集 共47集 解析为 ep=5, totalEps=47, stripped=""', () => {
  const r = tp.parseProgressText('观看至5集 共47集');
  assert.strictEqual(r.matched, true);
  assert.strictEqual(r.ep, 5);
  assert.strictEqual(r.totalEps, 47);
  assert.strictEqual(r.stripped, '');
  assert.strictEqual(tp.isNoiseDramaTitle('观看至5集 共47集'), true);
  assert.strictEqual(tp.isNoiseDramaTitle('观看至1集 共52集'), true);
  assert.strictEqual(tp.isNoiseDramaTitle('观看至8集 共101集'), true);
  assert.strictEqual(tp.isNoiseDramaTitle('已观看至 12 集 / 共 80 集'), true);
  assert.strictEqual(tp.isNoiseDramaTitle('看到第3集 共52集'), true);
  assert.strictEqual(tp.isNoiseDramaTitle('继续观看'), true);
  assert.strictEqual(tp.isNoiseDramaTitle('共47集'), true);
  assert.strictEqual(tp.isNoiseDramaTitle('52集全'), true);
  assert.strictEqual(tp.isNoiseDramaTitle('31'), true);
  assert.strictEqual(tp.isNoiseDramaTitle('1-30'), true);
});

t('剧名后附带进度文案时保留剧名并拆出 ep/totalEps', () => {
  const r = tp.parseProgressText('被赶出家门那天，我带着五个女儿发家了 观看至5集 共47集');
  assert.strictEqual(r.matched, true);
  assert.strictEqual(r.ep, 5);
  assert.strictEqual(r.totalEps, 47);
  assert.strictEqual(r.stripped, '被赶出家门那天，我带着五个女儿发家了');
  assert.strictEqual(tp.cleanDramaTitle('被赶出家门那天，我带着五个女儿发家了 观看至5集 共47集'), '被赶出家门那天，我带着五个女儿发家了');
});

t('正常剧名含「共/全/更新」字样不被误伤', () => {
  for (const name of ['共度余生', '全能奶爸', '更新人生', '被赶出家门那天，我带着五个女儿发家了', '芒果干摊主会亿点点翻译']) {
    assert.strictEqual(tp.isNoiseDramaTitle(name), false, `${name} 不应判为噪声`);
    assert.strictEqual(tp.cleanDramaTitle(name), name);
  }
});

t('parseEpisodeLabel 剥离噪声剧名并保留集号', () => {
  const noisy = tp.parseEpisodeLabel('观看至5集 共47集 第3集');
  assert.strictEqual(noisy.isNoise, true);
  assert.strictEqual(noisy.hadProgress, true);
  assert.strictEqual(noisy.drama, '');
  assert.strictEqual(noisy.ep, 3);
  assert.strictEqual(noisy.totalEps, 47);

  const ok = tp.parseEpisodeLabel('芒果干摊主会亿点点翻译 第39集');
  assert.strictEqual(ok.isNoise, false);
  assert.strictEqual(ok.drama, '芒果干摊主会亿点点翻译');
  assert.strictEqual(ok.ep, 39);
});

t('WindowTitles 拦截「观看至5集 共47集」且不覆盖已有真实剧名', () => {
  const wt = new WindowTitles();
  const events = [];
  wt.onChange = (s) => events.push(s);
  const now = Date.now();
  wt.onLine(JSON.stringify({ drama: '观看至5集 共47集', episode: '第1集', ep: 1, totalEps: 47, ts: now }));
  assert.strictEqual(wt.current(), null, '初始纯进度文案绝不能进入状态');
  assert.strictEqual(events.length, 0);

  wt.onLine(JSON.stringify({ drama: '被赶出家门那天，我带着五个女儿发家了', episode: '第1集', ep: 1, totalEps: 101, ts: now + 10 }));
  assert.strictEqual(wt.current().drama, '被赶出家门那天，我带着五个女儿发家了');
  assert.strictEqual(wt.current().totalEps, 101);

  wt.onLine(JSON.stringify({ drama: '观看至5集 共47集', episode: '第2集', ep: 2, totalEps: 47, ts: now + 20 }));
  assert.strictEqual(wt.current().drama, '被赶出家门那天，我带着五个女儿发家了', '噪声不能覆盖真剧名');
  assert.strictEqual(wt.current().totalEps, 101, '不同剧噪声不能污染总集数');

  wt.onLine(JSON.stringify({ drama: '芒果干摊主会亿点点翻译 观看至8集 共52集', episode: '', ep: 0, totalEps: 0, ts: now + 30 }));
  assert.strictEqual(wt.current().drama, '芒果干摊主会亿点点翻译');
  assert.strictEqual(wt.current().ep, 8);
  assert.strictEqual(wt.current().totalEps, 52);
  wt.stop();
});

t('windowtitle.ps1 保持纯 ASCII 且通过 PowerShell 语法解析', () => {
  const ps1 = path.join(PLUGIN, 'lib', 'windowtitle.ps1');
  const buf = fs.readFileSync(ps1);
  for (let i = 0; i < buf.length; i += 1) {
    assert.ok(buf[i] < 128, `windowtitle.ps1 第 ${i} 字节非 ASCII: 0x${buf[i].toString(16)}`);
  }
  const text = buf.toString('ascii');
  assert.ok(text.includes('$noiseTitleRe'), '应包含 $noiseTitleRe');
  if (process.platform === 'win32') {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${ps1.replace(/'/g, "''")}', [ref]$null, [ref]$e); if ($e.Count -gt 0) { $e | ForEach-Object { $_.Message }; exit 1 } else { 'OK' }`
    ], { encoding: 'utf8' }).trim();
    assert.strictEqual(out, 'OK');
  }
});

// ---------------- 2. naming ----------------
console.log('\n[2] naming.js');

t('naming.fileName 剥离进度文案并尊重锁定剧名', () => {
  assert.strictEqual(
    naming.fileName({ kind: 'video', url: 'https://x/f0.mp4', title: '观看至5集 共47集 第3集' }, 3, '被赶出家门那天，我带着五个女儿发家了'),
    '被赶出家门那天，我带着五个女儿发家了 第3集.mp4'
  );
  assert.strictEqual(
    naming.fileName({ kind: 'video', url: 'https://x/f0.mp4', title: '观看至5集 共47集 第3集' }, 0, ''),
    '第3集.mp4'
  );
  assert.strictEqual(
    naming.fileName({ kind: 'video', url: 'https://x/f0.mp4', title: '旧识别名 第39集' }, 0, '芒果干摊主会亿点点翻译', { lockPrefix: true }),
    '芒果干摊主会亿点点翻译 第39集.mp4'
  );
  assert.strictEqual(
    naming.fileName({ kind: 'image', isCover: true, drama: '观看至8集 共101集', url: 'https://x/cover.jpg' }, 0, ''),
    '封面.jpg'
  );
});

// ---------------- 3. EpisodeMemo 清洗 ----------------
console.log('\n[3] EpisodeMemo poisoning defense');

t('EpisodeMemo 加载时清除历史被污染的「观看至5集 共47集」条目并拒绝写入新噪声', () => {
  const storePath = path.join(TMP, 'poisoned-memo.json');
  const now = Date.now();
  const badUrl = 'https://7bggfsa5xhj74.vodpreview.wxamedia.com/cbe/254eed45/f0.mp4?t=1&us=2&sign=s1';
  const goodUrl = 'https://7bggfsa5xhj74.vodpreview.wxamedia.com/cbe/goodep1/f0.mp4?t=1&us=2&sign=s2';
  fs.writeFileSync(storePath, JSON.stringify({
    v: 1,
    entries: [
      { drama: '观看至5集 共47集', ep: 1, title: '观看至5集 共47集 第1集', url: badUrl, kind: 'video', at: now },
      { drama: '芒果干摊主会亿点点翻译', ep: 1, title: '芒果干摊主会亿点点翻译 第1集', url: goodUrl, kind: 'video', at: now }
    ],
    mediaTitles: [
      [media.mediaKey(badUrl), { drama: '观看至5集 共47集', ep: 1, title: '观看至5集 共47集 第1集', at: now }],
      [media.mediaKey(goodUrl), { drama: '芒果干摊主会亿点点翻译', ep: 1, title: '芒果干摊主会亿点点翻译 第1集', at: now }]
    ],
    dramaTotals: { '观看至5集 共47集': 47, '芒果干摊主会亿点点翻译': 52 }
  }));

  const memo = new EpisodeMemo({ storePath });
  assert.strictEqual(memo.get('观看至5集 共47集', 1, now), null);
  assert.strictEqual(memo.findByMediaKey(media.mediaKey(badUrl), media.mediaKey, now), null);
  assert.strictEqual(memo.dramaTotal('观看至5集 共47集'), 0);
  assert.ok(memo.get('芒果干摊主会亿点点翻译', 1, now));
  assert.strictEqual(memo.dramaTotal('芒果干摊主会亿点点翻译'), 52);

  assert.strictEqual(memo.remember({ kind: 'video', url: badUrl, drama: '观看至8集 共101集', ep: 2, title: '观看至8集 共101集 第2集' }, now), null);
  assert.strictEqual(memo.rememberDramaTotal('观看至1集 共52集', 52), 0);
});

// ---------------- 4. cachewatcher 广告过滤 ----------------
console.log('\n[4] cachewatcher.js ad filtering (#302)');

t('过滤 adx-game-material.dataeye.com 广告视频且不为未知来源强挂绿泡泡 AppID', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const tFuture = (nowSec + 7200).toString(16);
  const usNow = nowSec.toString(16);
  const adUrl = 'https://adx-game-material.dataeye.com/760e103c5dc7de1b75a016d0c120fd3d.mp4?auth_key=1997840605-0-jcc_501155-abc';
  const ep1Url = `https://1500022343.vodpreview.wxamedia.com/cbb03e9dvodsh1500022343/14313a565001834831326231195/f0.mp4?t=${tFuture}&us=${usNow}aa&sign=s1`;
  const otherUrl = 'https://cdn.example.org/videos/clip.mp4';

  const buf = Buffer.from(`\x00${adUrl}\x00${ep1Url}\x00${otherUrl}\x00`, 'latin1');
  const entries = cw.extractEntriesFromBuffer(buf);
  assert.ok(!entries.some((e) => e.url.includes('dataeye.com')), '应过滤 DataEye 广告视频');
  const ep1 = entries.find((e) => e.url.includes('14313a565001834831326231195'));
  assert.ok(ep1 && ep1.appid === 'wx404dde55fb12df78');
  const ep1Rec = cw.toCaptureRecord(ep1);
  assert.ok(ep1Rec.headers.referer.includes('wx404dde55fb12df78'));

  const other = entries.find((e) => e.url.includes('cdn.example.org'));
  assert.ok(other && other.appid === '');
  const otherRec = cw.toCaptureRecord(other);
  assert.strictEqual(otherRec.headers.referer, '', '非短剧域名不应强挂默认短剧 Referer');
});

// ---------------- 5. EpisodeIndex 跳集 & 重请求认领 ----------------
console.log('\n[5] EpisodeIndex jump & reclaim (#300/#302)');

t('向前跳集（第3集→第39集）：旧预载不串号，跳集前刚到达的 ep39 准确归第39集', () => {
  const book = new EpisodeIndex();
  const d = '芒果干摊主会亿点点翻译';
  const t0 = 1000000;
  assert.strictEqual(book.note({ id: 'ep3', at: t0 }, { drama: d, ep: 3 }, t0), 'take');
  // 紧跟着 ep3 的 ep4 预载
  assert.strictEqual(book.note({ id: 'ep4', at: t0 + 200 }, { drama: d, ep: 3 }, t0 + 200), 'wait');
  // 5 秒后用户跳点第39集，ep39 请求比 UIA 标题早 300ms 到达
  assert.strictEqual(book.note({ id: 'ep39', at: t0 + 5000 }, { drama: d, ep: 3 }, t0 + 5000), 'wait');
  assert.strictEqual(book.note({ id: 'ep40', at: t0 + 5050 }, { drama: d, ep: 3 }, t0 + 5050), 'wait');
  assert.strictEqual(book.adopt(d, 39, t0 + 5300), 'ep39');
  assert.strictEqual(book.ownerOf(d, 39), 'ep39');
  assert.strictEqual(book.adopt(d, 40, t0 + 9000), 'ep40');
});

t('向前跳集时若新集走缓存无请求，旧集刚起播时的顺带预载不会被误认给第39集', () => {
  const book = new EpisodeIndex();
  const d = '芒果干摊主会亿点点翻译';
  const t0 = 2000000;
  assert.strictEqual(book.note({ id: 'ep3', at: t0 }, { drama: d, ep: 3 }, t0), 'take');
  // 紧接着 ep3 起播 200ms 的 ep4 预载
  assert.strictEqual(book.note({ id: 'ep4', at: t0 + 200 }, { drama: d, ep: 3 }, t0 + 200), 'wait');
  // 1 秒后直接跳到缓存的 ep39（无新请求）
  assert.strictEqual(book.adopt(d, 39, t0 + 1000), '');
});

t('未定名 pending 视频在无主第39集重请求时立即认领第39集', () => {
  const book = new EpisodeIndex();
  const d = '芒果干摊主会亿点点翻译';
  const t0 = 3000000;
  book.note({ id: 'ep1', at: t0 }, { drama: d, ep: 1 }, t0);
  // ep39 曾经作为 pending 挂在 ep1 下
  book.note({ id: 'ep39', at: t0 + 100 }, { drama: d, ep: 1 }, t0 + 100);
  const r = book.reconcileRehit({ id: 'ep39' }, { drama: d, ep: 39 }, t0 + 6000);
  assert.strictEqual(r.action, 'reclaimed');
  assert.strictEqual(r.toEp, 39);
  assert.strictEqual(book.ownerOf(d, 39), 'ep39');
});

t('跳集后未确认的误占集号在重请求时自动更正到第39集', () => {
  const book = new EpisodeIndex();
  const d = '芒果干摊主会亿点点翻译';
  const t0 = 4000000;
  assert.strictEqual(book.note({ id: 'ep39', at: t0 }, { drama: d, ep: 3 }, t0), 'take');
  const r = book.reconcileRehit({ id: 'ep39' }, { drama: d, ep: 39 }, t0 + 4000);
  assert.strictEqual(r.action, 'reassigned');
  assert.strictEqual(r.fromEp, 3);
  assert.strictEqual(r.toEp, 39);
  assert.strictEqual(book.ownerOf(d, 3), '');
  assert.strictEqual(book.ownerOf(d, 39), 'ep39');
});

// ---------------- 6. main.js 集成测试 ----------------
console.log('\n[6] main.js integration (#300/#302)');

// 预置被污染的 episode-memo.json，验证启动后不会污染新剧
const mainDataDir = path.join(TMP, 'main-data');
fs.mkdirSync(mainDataDir, { recursive: true });
const poisonedEp2Url = 'https://7bggfsa5xhj74.vodpreview.wxamedia.com/cbe9415fvodsh1500057211/254eed455001834827467743254/f0.mp4?t=6b2a4020&us=6b2a2400&sign=old';
fs.writeFileSync(path.join(mainDataDir, 'episode-memo.json'), JSON.stringify({
  v: 1,
  entries: [
    { drama: '观看至5集 共47集', ep: 1, title: '观看至5集 共47集 第1集', url: poisonedEp2Url, kind: 'video', at: Date.now() }
  ],
  mediaTitles: [
    [media.mediaKey(poisonedEp2Url), { drama: '观看至5集 共47集', ep: 1, title: '观看至5集 共47集 第1集', at: Date.now() }]
  ],
  dramaTotals: { '观看至5集 共47集': 47 }
}));

const state = {
  handlers: new Map(),
  events: [],
  settings: { captureImages: false, sniffPort: 8899, sniffLan: false, bindOnly: true },
  title: null,
  windowInst: null,
  onCapture: null
};

function fakeApp(options) {
  const app = {
    dataDir: mainDataDir,
    settings: {
      get: (key) => state.settings[key],
      set: (key, value) => { state.settings[key] = value; }
    },
    downloadDir: () => path.join(TMP, 'Downloads'),
    getPath: () => TMP,
    log: () => {},
    emit: (name, data) => state.events.push({ name, data }),
    handle: (name, fn) => state.handlers.set(name, fn),
    onDispose: () => {},
    applySettings: async (patch) => Object.assign(state.settings, patch || {}),
    jobs: { start: () => ({ id: 'job-stub' }) },
    openDir: () => {},
    openFile: () => {},
    reveal: () => {},
    pickDir: async () => ''
  };
  if (options && typeof options.setup === 'function') options.setup(app);
  return app;
}

const STUBS = {
  './kit/main/app': { createApp: fakeApp },
  './lib/cert': {
    CertAuthority: class {
      constructor() { this.ready = false; this.certPath = ''; this.fingerprint = ''; this.validTo = ''; this.ca = null; }
      load() {}
    }
  },
  './lib/sysproxy': {
    SystemProxy: class {
      constructor() { this.supported = false; }
      snapshot() { return Promise.resolve({ enabled: false, server: '' }); }
      enable() { return Promise.resolve(); }
      restore() { return Promise.resolve(); }
      installCert() { return Promise.resolve(); }
      certInstalled() { return Promise.resolve(false); }
      thumbprintOf() { return ''; }
      removeCert() { return Promise.resolve(); }
      openCertManager() { return Promise.resolve(); }
    }
  },
  './lib/windowtitle': {
    WindowTitles: class {
      constructor() { state.windowInst = this; this.onChange = null; }
      start() {}
      stop() {}
      current() { return state.title; }
      label() { return state.title ? `${state.title.drama} ${state.title.episode}` : ''; }
      status() { return {}; }
    }
  },
  './lib/proxy': {
    SniffProxy: class {
      constructor(options) { state.onCapture = (options || {}).onCapture; }
      start() { return Promise.resolve({ port: 8899 }); }
      stop() {}
    }
  }
};

const origLoad = Module._load;
Module._load = function patched(request, parent, isMain) {
  if (parent && parent.filename === MAIN && STUBS[request]) return STUBS[request];
  return origLoad.call(this, request, parent, isMain);
};

require(MAIN);

const APPID = 'wx404dde55fb12df78';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function setWin(drama, ep, totalEps = 0) {
  const now = Date.now();
  state.title = { drama, episode: `第${ep}集`, ep, totalEps, at: now, changedAt: now };
  if (state.windowInst && typeof state.windowInst.onChange === 'function') state.windowInst.onChange(state.title);
}
function feed(fileId, sign, status = 206) {
  state.onCapture({
    method: 'GET',
    url: `https://7bggfsa5xhj74.vodpreview.wxamedia.com/cbe9415fvodsh1500057211/${fileId}/f0.mp4?t=6b2a4020&us=6b2a2400&sign=${sign}`,
    status,
    contentType: 'video/mp4',
    contentLength: '4500000',
    headers: {
      referer: `https://servicewechat.com/${APPID}/130/page-frame.html`,
      'user-agent': 'WeChat/7.0'
    }
  });
}

(async () => {
  await state.handlers.get('sniff.start')({ port: 8899, mode: 'proxy' });

  const manualName = '被赶出家门那天，我带着五个女儿发家了';
  const rSet = await state.handlers.get('sniff.set')({ prefix: manualName });
  t('手动填写剧名会锁定 sniffPrefixLocked=true', () => {
    assert.strictEqual(rSet.prefix, manualName);
    assert.strictEqual(rSet.prefixLocked, true);
  });

  await state.handlers.get('sniff.set')({ prefix: '观看至5集 共47集', auto: true });
  const rAutoOther = await state.handlers.get('sniff.set')({ prefix: '别的自动剧名', auto: true });
  t('自动填剧名与进度文案绝不覆盖手动锁定剧名', () => {
    assert.strictEqual(rAutoOther.prefix, manualName);
    assert.strictEqual(rAutoOther.prefixLocked, true);
  });

  // 窗口先吐噪声，再切到第1集，随后吐出曾被污染 memo 的 254eed45... 文件
  setWin('观看至5集 共47集', 1, 47);
  setWin(manualName, 1, 0);
  feed('fb9d0e8b5001834827470979624', 's1');
  // totalEps 更新（0→101）不应打断 ep1 的 settleTimer！
  setWin(manualName, 1, 101);
  await sleep(750);

  // 切到第2集，再喂入此前在 episode-memo.json 里被毒害的 254eed45...
  setWin(manualName, 2, 101);
  feed('254eed455001834827467743254', 's2');

  // 模拟跳集：停在第2集超过1.5s后，ep39 预载先于窗口标题 200ms 到达
  await sleep(1600);
  feed('ep39_jump_real', 's39');
  await sleep(150);
  setWin(manualName, 39, 101);

  t('集成：毒化 memo 已清除、第1/2/39集全归锁定剧名且零错位', () => {
    const res = state.handlers.get('sniff.list')({ kind: 'video' });
    const byId = new Map();
    for (const it of res.items) {
      const m = /\/([^/]+)\/f0\.mp4/.exec(it.url);
      if (m) byId.set(m[1], it);
    }
    assert.strictEqual(byId.get('fb9d0e8b5001834827470979624').title, `${manualName} 第1集`);
    assert.strictEqual(byId.get('254eed455001834827467743254').title, `${manualName} 第2集`);
    assert.strictEqual(byId.get('ep39_jump_real').title, `${manualName} 第39集`);
    assert.ok(res.items.every((it) => !it.title.includes('观看至')), '列表中绝不能出现观看至');
    assert.ok(res.dramas.every((d) => !d.drama.includes('观看至')), '剧集汇总中绝不能出现观看至');
    assert.strictEqual(res.dramas.length, 1);
    assert.strictEqual(res.dramas[0].drama, manualName);
    assert.strictEqual(res.dramas[0].capturedCount, 3);
  });

  // autopilot 启动也不覆盖锁定剧名
  const apRes = await state.handlers.get('sniff.autopilot.start')({ autoDownload: true });
  await state.handlers.get('sniff.autopilot.stop')();
  t('autopilot 启动保留锁定剧名且不填入噪声', () => {
    assert.strictEqual(apRes.effectiveDrama, manualName);
    assert.strictEqual(state.settings.sniffPrefix, manualName);
    assert.strictEqual(state.settings.sniffPrefixLocked, true);
    assert.strictEqual(state.settings.autoDownloadQ, manualName);
  });

  // ui/app.js 静态防回退检查
  t('ui/app.js 具备 prefixLocked 与 isNoiseTitle 保护', () => {
    const uiSrc = fs.readFileSync(path.join(PLUGIN, 'ui', 'app.js'), 'utf8');
    assert.ok(uiSrc.includes('prefixLocked'));
    assert.ok(uiSrc.includes('isNoiseTitle'));
    assert.ok(uiSrc.includes('auto: true'));
  });

  await state.handlers.get('sniff.stop')();
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('  ✗ 测试异常 —', (e && e.stack) || e);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
