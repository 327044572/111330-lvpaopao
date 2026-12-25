'use strict';

/**
 * 反馈 #356 回归测试（绿泡泡下载器 v3.2.6《那天，我换掉了我的新郎》第73集一直捕获不到）：
 * 1) cachewatcher 补扫 data_3、放宽 URL 提取上限到 1024 字符、超 64MB 文件告警不静默跳过；
 * 2) extractEntriesFromBuffer 与 scanCacheDir 去重时未过期条目优先于已过期条目（防止旧签名掩盖新直链）；
 * 3) WeChatCacheWatcher.start() 日志包含有效视频数与文件大小（不泄漏完整 URL/签名），且 pollNow({ force: true }) 消除 mtime 延迟并捕获 data_3 新条目；
 * 4) main.js 免代理缓存模式下回放第63-72集已捕获、第73集未发新请求场景：
 *    - 若基线里已有多个未归属视频（如第64/73集），绝不猜号误标，而是返回 baselineCandidates/baselineTags 并提示「读取最近缓存」；
 *    - 若第73集在 data_3 中刚落盘（即使 mtime 未变），recoverEpisode 通过 pollNow({ force: true }) 捕获并在 settle 后正确命名为 第73集；
 *    - 若第73集在 episode-memo 中有超过 3 分钟但仍在 2 小时有效期内的 mediaKey 映射且在基线中未过期，recoverFromBaseline 突破原 3 分钟限制精准补回；
 *    - 调用 sniff.cache.scan 可补导基线里未归属的第73集，且不重复复制已捕获的第63-72集。
 */

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const PLUGIN = path.resolve(__dirname, '..');
const MAIN = path.join(PLUGIN, 'main.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lvpaopao-fb356-'));

const cw = require('../lib/cachewatcher');
const media = require('../lib/media');
const { EpisodeMemo } = require('../lib/episodememo');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  ✓ ' + name);
  } catch (e) {
    failed += 1;
    console.log('  ✗ ' + name + ' — ' + ((e && e.stack) || e));
  }
}

function makeVodUrl(assetId, issuedSec, sign = 'sig0') {
  const t = (issuedSec + 7200).toString(16);
  const us = `${issuedSec.toString(16)}aabbccdd1122s6`;
  return `https://1500064443.vodpreview.wxamedia.com/a2e3ab4cvodtranssh1500064443/${assetId}/v.f1919418.mp4?t=${t}&us=${us}&sign=${sign}`;
}

function createMainHarness({ dataDir, cacheDir }) {
  const logs = [];
  const state = {
    handlers: new Map(),
    settings: { sniffMode: 'cache', cacheDir, bindOnly: true, sniffPrefix: '', sniffPrefixLocked: false },
    title: null,
    windowInst: null
  };
  const STUBS = {
    './kit/main/app': {
      createApp: (options) => {
        const app = {
          dataDir,
          settings: { get: (k) => state.settings[k], set: (k, v) => { state.settings[k] = v; } },
          downloadDir: () => path.join(dataDir, 'dl'),
          getPath: () => dataDir,
          log: (line) => logs.push(String(line || '')),
          emit: () => {},
          handle: (k, fn) => state.handlers.set(k, fn),
          onDispose: () => {},
          applySettings: async (p) => Object.assign(state.settings, p || {}),
          jobs: { start: () => ({ id: 'j1' }) },
          openDir: () => {}, openFile: () => {}, reveal: () => {}, pickDir: async () => ''
        };
        options.setup(app);
        return app;
      }
    },
    './lib/cert': { CertAuthority: class { constructor() { this.ready = false; this.certPath = ''; } load() {} } },
    './lib/sysproxy': { SystemProxy: class { constructor() { this.supported = false; } snapshot() { return Promise.resolve({ enabled: false, server: '' }); } } },
    './lib/windowtitle': {
      WindowTitles: class {
        constructor() { state.windowInst = this; this.onChange = null; }
        start() {} stop() {} current() { return state.title; } status() { return {}; }
      }
    }
  };
  const origLoad = Module._load;
  delete require.cache[MAIN];
  Module._load = function patched(req, parent, isMain) {
    if (parent && parent.filename === MAIN && STUBS[req]) return STUBS[req];
    return origLoad.call(this, req, parent, isMain);
  };
  require(MAIN);
  return {
    state,
    logs,
    cleanup() {
      Module._load = origLoad;
      delete require.cache[MAIN];
    }
  };
}

(async () => {
  console.log('\n=== 反馈 #356 回归测试 ===');

  await test('scanCacheDir 补扫 data_3、支持 >520 字符 URL、未过期条目优先于已过期条目', () => {
    const dir = path.join(TMP, 'cw-data3');
    fs.mkdirSync(dir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    const expiredUrl = makeVodUrl('ep73sameasset500183483272', nowSec - 10800, 'oldexp');
    // 无 t/us 参数的新直链（score=i 很小，但未过期，不能被带旧时间戳的 expiredUrl 压掉）
    const freshNoTsUrl = 'https://1500064443.vodpreview.wxamedia.com/a2e3ab4cvodtranssh1500064443/ep73sameasset500183483272/v.f1919418.mp4';
    const longPad = 'x'.repeat(540);
    const longUrl = `https://1500064443.vodpreview.wxamedia.com/a2e3ab4cvodtranssh1500064443/ep73longasset500183483272/v.f1919418.mp4?t=${(nowSec + 7200).toString(16)}&us=${nowSec.toString(16)}aa&sign=${longPad}`;
    assert.ok(longUrl.length > 520 && longUrl.length < 1024);

    fs.writeFileSync(path.join(dir, 'data_1'), Buffer.from(`\x00${expiredUrl}\x00`, 'latin1'));
    fs.writeFileSync(path.join(dir, 'data_3'), Buffer.from(`\x00${freshNoTsUrl}\x00${longUrl}\x00`, 'latin1'));

    const entries = cw.scanCacheDir(dir, { nowMs: nowSec * 1000 });
    const same = entries.find((e) => e.url.includes('ep73sameasset500183483272'));
    assert.ok(same, '应扫出 ep73sameasset500183483272');
    assert.strictEqual(same.expired, false, '未过期条目必须胜过已过期旧链');
    assert.strictEqual(same.url, freshNoTsUrl);

    const longHit = entries.find((e) => e.url.includes('ep73longasset500183483272'));
    assert.ok(longHit, '应完整提取超过 520 字符的长签名 URL');
    assert.strictEqual(longHit.url, longUrl);
  });

  await test('scanCacheDir 超上限文件触发 onSkip 回调而不静默丢弃', () => {
    const dir = path.join(TMP, 'cw-skip');
    fs.mkdirSync(dir, { recursive: true });
    const fp = path.join(dir, 'data_3');
    // 使用稀疏文件测试 >64MB 跳过告警（不占实际磁盘空间）
    const fd = fs.openSync(fp, 'w');
    fs.ftruncateSync(fd, cw.MAX_CACHE_FILE_BYTES + 4096);
    fs.closeSync(fd);

    const skipped = [];
    cw.scanCacheDir(dir, { onSkip: (name, size) => skipped.push({ name, size }) });
    assert.strictEqual(skipped.length, 1);
    assert.strictEqual(skipped[0].name, 'data_3');
    assert.ok(skipped[0].size > cw.MAX_CACHE_FILE_BYTES);
  });

  await test('WeChatCacheWatcher.start() 记录有效视频数与文件大小，且 pollNow({force:true}) 捕获 data_3 新条目', () => {
    const dir = path.join(TMP, 'cw-pollnow');
    fs.mkdirSync(dir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    const ep64Url = makeVodUrl('b2089c205001834832722094737', nowSec - 120, 'base64');
    const ep73BaseUrl = makeVodUrl('ep73base5001834832720000073', nowSec - 90, 'base73');
    fs.writeFileSync(path.join(dir, 'data_1'), Buffer.from(`\x00${ep64Url}\x00${ep73BaseUrl}\x00`, 'latin1'));
    fs.writeFileSync(path.join(dir, 'data_3'), Buffer.from('\x00init\x00', 'latin1'));

    const logs = [];
    const emitted = [];
    const watcher = new cw.WeChatCacheWatcher({
      customDir: dir,
      pollMs: 60000,
      onCapture: (r) => emitted.push(r),
      log: (t) => logs.push(t)
    });
    try {
      watcher.start();
      assert.strictEqual(emitted.length, 0);
      assert.ok(logs.some((l) => l.includes('有效视频=2 条') && l.includes('data_1:') && l.includes('data_3:')), logs.join(' | '));
      assert.ok(logs.every((l) => !l.includes('sign=')), '日志不得输出原始签名');

      const d3Path = path.join(dir, 'data_3');
      const oldStat = fs.statSync(d3Path);
      const ep73LiveUrl = makeVodUrl('ep73live5001834832720000073', nowSec, 'live73');
      fs.appendFileSync(d3Path, Buffer.from(`\x00${ep73LiveUrl}\x00`, 'latin1'));
      // 模拟 Windows mtime 延迟更新（改回旧时间戳）
      fs.utimesSync(d3Path, oldStat.atime, oldStat.mtime);

      const n = watcher.pollNow({ force: true });
      assert.strictEqual(n, 1);
      assert.strictEqual(emitted.length, 1);
      assert.strictEqual(emitted[0].url, ep73LiveUrl);
    } finally {
      watcher.stop();
    }
  });

  await test('main.js：第73集在基线且无 memo 时不猜号，提示读取最近缓存；读取最近缓存不重复复制已捕获集', async () => {
    const cacheDir = path.join(TMP, 'main-base-cache');
    const dataDir = path.join(TMP, 'main-base-data');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    const ep64Url = makeVodUrl('b2089c205001834832722094737', nowSec - 40, 'b64');
    const ep73Url = makeVodUrl('ep73base5001834832720000073', nowSec - 30, 'b73');
    fs.writeFileSync(path.join(cacheDir, 'data_1'), Buffer.from(`\x00${ep64Url}\x00${ep73Url}\x00`, 'latin1'));

    const h = createMainHarness({ dataDir, cacheDir });
    try {
      await h.state.handlers.get('sniff.start')({ mode: 'cache', cacheDir });
      const drama = '那天，我换掉了我的新郎';
      const ep72Url = makeVodUrl('0378f43c5001834832723268027', nowSec, 'live72');
      h.state.title = { drama, episode: '第72集', ep: 72, totalEps: 73, at: Date.now() - 200, changedAt: Date.now() - 200 };
      h.state.windowInst.onChange(h.state.title);
      fs.appendFileSync(path.join(cacheDir, 'data_1'), Buffer.from(`\x00${ep72Url}\x00`, 'latin1'));
      await new Promise((r) => setTimeout(r, 1200));

      // 切到第73集（无新网络请求，基线中有 2 条未归属有效视频）
      h.state.title = { drama, episode: '第73集', ep: 73, totalEps: 73, at: Date.now(), changedAt: Date.now() };
      h.state.windowInst.onChange(h.state.title);

      let errMsg = '';
      try {
        h.state.handlers.get('sniff.recover')();
      } catch (e) {
        errMsg = e.message;
      }
      assert.ok(errMsg.includes('读取最近缓存'), `应引导用户点读取最近缓存，实得：${errMsg}`);
      assert.ok(errMsg.includes('2 条未归属有效视频'), `应报告基线候选数，实得：${errMsg}`);

      // 未猜号误标第73集
      const beforeScan = h.state.handlers.get('sniff.list')({ kind: 'video' }).items;
      assert.ok(!beforeScan.some((x) => x.ep === 73), '多个未归属基线视频时绝不能猜号误标第73集');

      // 点击「读取最近缓存」：导入基线里的 ep64 + ep73，且不重复 ep72
      const scanRes = h.state.handlers.get('sniff.cache.scan')({ onlyValid: true });
      assert.strictEqual(scanRes.imported, 3);
      const afterScan = h.state.handlers.get('sniff.list')({ kind: 'video' }).items;
      assert.strictEqual(afterScan.length, 3, '应为 ep72 + 两条基线视频共 3 条，不得重复');
      assert.ok(afterScan.some((x) => x.url === ep73Url && x.titleState === 'cache'));
      assert.strictEqual(afterScan.filter((x) => x.url === ep72Url && x.ep === 72).length, 1);

      await h.state.handlers.get('sniff.stop')();
    } finally {
      h.cleanup();
    }
  });

  await test('main.js：超过 3 分钟但仍在有效期内的 memo mediaKey 基线直链可精准补回第73集', async () => {
    const cacheDir = path.join(TMP, 'main-memo-cache');
    const dataDir = path.join(TMP, 'main-memo-data');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    const drama = '那天，我换掉了我的新郎';
    const ep73OldIssued = nowSec - 600; // 10 分钟前（超过旧 3 分钟限制，但远未到 2 小时过期）
    const ep73Url = makeVodUrl('ep73memo5001834832720000073', ep73OldIssued, 'm73');
    fs.writeFileSync(path.join(cacheDir, 'data_1'), Buffer.from(`\x00${ep73Url}\x00`, 'latin1'));

    // 预置 mediaTitles（模拟重启后 entries 已过期或空，但 mediaTitles 仍记得该 mediaKey 属于第73集）
    const memoStore = path.join(dataDir, 'episode-memo.json');
    fs.writeFileSync(memoStore, JSON.stringify({
      v: 1,
      entries: [],
      mediaTitles: [[media.mediaKey(ep73Url), { drama, ep: 73, title: `${drama} 第73集`, at: Date.now() - 600000 }]],
      dramaTotals: { [drama]: 73 }
    }));

    const h = createMainHarness({ dataDir, cacheDir });
    try {
      await h.state.handlers.get('sniff.start')({ mode: 'cache', cacheDir });
      h.state.title = { drama, episode: '第73集', ep: 73, totalEps: 73, at: Date.now(), changedAt: Date.now() };
      h.state.windowInst.onChange(h.state.title);
      const res = h.state.handlers.get('sniff.recover')();
      assert.strictEqual(res.reason, 'recovered-baseline');
      assert.strictEqual(res.label, `${drama} 第73集`);
      const items = h.state.handlers.get('sniff.list')({ kind: 'video' }).items;
      assert.strictEqual(items.length, 1);
      assert.strictEqual(items[0].ep, 73);
      assert.strictEqual(items[0].url, ep73Url);
      await h.state.handlers.get('sniff.stop')();
    } finally {
      h.cleanup();
    }
  });

  await test('main.js：data_3 中新落盘的第73集在 recoverEpisode 时通过 pollNow 捕获并定名', async () => {
    const cacheDir = path.join(TMP, 'main-d3-cache');
    const dataDir = path.join(TMP, 'main-d3-data');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    fs.writeFileSync(path.join(cacheDir, 'data_1'), Buffer.from('\x00init\x00', 'latin1'));
    fs.writeFileSync(path.join(cacheDir, 'data_3'), Buffer.from('\x00init\x00', 'latin1'));

    const h = createMainHarness({ dataDir, cacheDir });
    try {
      await h.state.handlers.get('sniff.start')({ mode: 'cache', cacheDir });
      const drama = '那天，我换掉了我的新郎';
      const now = Date.now();
      h.state.title = { drama, episode: '第73集', ep: 73, totalEps: 73, at: now - 3000, changedAt: now - 3000 };
      h.state.windowInst.onChange(h.state.title);

      const d3Path = path.join(cacheDir, 'data_3');
      const oldStat = fs.statSync(d3Path);
      const ep73Url = makeVodUrl('ep73d3asset5001834832720073', nowSec, 'd373');
      fs.appendFileSync(d3Path, Buffer.from(`\x00${ep73Url}\x00`, 'latin1'));
      fs.utimesSync(d3Path, oldStat.atime, oldStat.mtime);

      const res = h.state.handlers.get('sniff.recover')();
      assert.ok(res.reason === 'settling' || res.reason === 'exists', `实得 reason=${res.reason}`);
      await new Promise((r) => setTimeout(r, 800));
      const items = h.state.handlers.get('sniff.list')({ kind: 'video' }).items;
      assert.strictEqual(items.length, 1);
      assert.strictEqual(items[0].ep, 73);
      assert.strictEqual(items[0].title, `${drama} 第73集`);
      await h.state.handlers.get('sniff.stop')();
    } finally {
      h.cleanup();
    }
  });

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})();
