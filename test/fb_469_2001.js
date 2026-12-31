'use strict';

/**
 * 反馈 #469（医术暖良缘画质与多码率变体优先升级）& 聊天室 #2001/#2002（上滑广告合规提示与窗口离剧计时修复）回归测试：
 * 1) media.vodAssetInfo 识别同一腾讯云点播 fileId 下的原画 f0.mp4 与转码 v.f*.mp4，不同集 fileId 绝不误合并；
 * 2) media.preferVodCandidate 优先未过期、更大体积、原画 f0，绝不把高画质降级回低画质；
 * 3) cachewatcher 同一 fileId 同时存在未过期 f0.mp4 与 v.f1713561.mp4 时自动优先保留 f0.mp4；
 * 4) main.js 同集在小程序内切换清晰度（v.f1713561.mp4 → f0.mp4 或更大码率）时原地升级条目、不重复建项、不进预载队列引发错位，且不降级；
 * 5) AutoPilot 修复窗口离开剧集时误用 _epSeenAt 导致首 tick 秒停的 Bug，并在遇到上滑广告/解锁弹窗时诚实说明不跳过广告、支持手动划过后继续。
 */

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const PLUGIN = path.resolve(__dirname, '..');
const MAIN = path.join(PLUGIN, 'main.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lvpaopao-fb469-2001-'));

const media = require('../lib/media');
const cw = require('../lib/cachewatcher');
const { AutoPilot } = require('../lib/autopilot');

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

function makeVodUrl(fileId, variant, issuedSec, sign = 's1') {
  const t = (issuedSec + 7200).toString(16);
  const us = `${issuedSec.toString(16)}1234567890abs6`;
  const folder = variant === 'f0' ? 'cbd467c4vodsh1500042195' : 'a2be556cvodtranssh1500042195';
  return `https://1500042195.vodpreview.wxamedia.com/${folder}/${fileId}/${variant}.mp4?t=${t}&us=${us}&sign=${sign}`;
}

function createMainHarness({ dataDir }) {
  const logs = [];
  const state = {
    handlers: new Map(),
    settings: { sniffMode: 'proxy', bindOnly: true, sniffPrefix: '', sniffPrefixLocked: false },
    title: null,
    windowInst: null,
    onCapture: null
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
  console.log('\n=== 反馈 #469 & 聊天室 #2001/#2002 回归测试 ===');

  await test('media.vodAssetInfo 正确识别同集多变体且不混淆不同集（#469）', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const ep19Trans = makeVodUrl('e0155ebb5001834834016656316', 'v.f1713561', nowSec);
    const ep19Orig = makeVodUrl('e0155ebb5001834834016656316', 'f0', nowSec);
    const ep20Trans = makeVodUrl('9e8073dc5001834834094206446', 'v.f1713561', nowSec);

    const a1 = media.vodAssetInfo(ep19Trans);
    const a2 = media.vodAssetInfo(ep19Orig);
    const a3 = media.vodAssetInfo(ep20Trans);

    assert.ok(a1 && !a1.isOriginal && a1.qualityLabel === '转码 v.f1713561');
    assert.ok(a2 && a2.isOriginal && a2.qualityLabel === '原画 f0');
    assert.strictEqual(a1.assetKey, a2.assetKey, '同集转码与原画应共享 assetKey');
    assert.notStrictEqual(a1.assetKey, a3.assetKey, '不同集 fileId 不同，绝不共享 assetKey');

    assert.strictEqual(media.preferVodCandidate({ isOriginal: true, size: 0 }, { isOriginal: false, size: 0 }), 'upgrade');
    assert.strictEqual(media.preferVodCandidate({ isOriginal: false, size: 0 }, { isOriginal: true, size: 0 }), 'keep');
    assert.strictEqual(media.preferVodCandidate({ isOriginal: false, variant: 'v.f1713562', size: 35000000 }, { isOriginal: false, variant: 'v.f1713561', size: 18000000 }), 'upgrade');
    assert.strictEqual(media.preferVodCandidate({ isOriginal: false, variant: 'v.f1713561', size: 18000000 }, { isOriginal: false, variant: 'v.f1713562', size: 35000000 }), 'keep');
    assert.strictEqual(media.preferVodCandidate({ isOriginal: false, variant: 'v.f1713562', size: 0 }, { isOriginal: false, variant: 'v.f1713561', size: 0 }), 'unknown');
    assert.strictEqual(media.preferVodCandidate({ isOriginal: false, expired: false }, { isOriginal: true, expired: true }), 'upgrade');
  });

  await test('cachewatcher 同一片源同时存在未过期原画 f0 与转码 v.f* 时优先保留 f0（#469）', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const transUrl = makeVodUrl('e0155ebb5001834834016656316', 'v.f1713561', nowSec - 10, 's1');
    const origUrl = makeVodUrl('e0155ebb5001834834016656316', 'f0', nowSec - 5, 's2');
    const otherEp = makeVodUrl('9e8073dc5001834834094206446', 'v.f1713561', nowSec - 2, 's3');

    const buf = Buffer.from(`\x00${transUrl}\x00${origUrl}\x00${otherEp}\x00`, 'latin1');
    const list = cw.extractEntriesFromBuffer(buf, { nowMs: nowSec * 1000 });
    assert.strictEqual(list.length, 2, `期望去重后剩 2 条，实得 ${list.length}`);
    assert.ok(list.some((x) => x.url === origUrl), '应保留原画 f0.mp4');
    assert.ok(!list.some((x) => x.url === transUrl), '应过滤同片源低码率转码流');
    assert.ok(list.some((x) => x.url === otherEp), '另一集转码流不受影响');

    // 若 f0 已过期、转码未过期，保留未过期的转码流
    const expiredOrig = makeVodUrl('e0155ebb5001834834016656316', 'f0', nowSec - 10800, 'expired');
    const validTrans = makeVodUrl('e0155ebb5001834834016656316', 'v.f1713561', nowSec - 5, 'fresh');
    const list2 = cw.extractEntriesFromBuffer(Buffer.from(`\x00${expiredOrig}\x00${validTrans}\x00`, 'latin1'), { nowMs: nowSec * 1000 });
    assert.ok(list2.some((x) => x.url === validTrans), 'f0 已过期时不应压掉未过期的转码流');
  });

  await test('main.js 同集切高画质原地升级不产生重复项、不引起后续集错位，且防低画质回退（#469）', async () => {
    const dataDir = path.join(TMP, 'main-469');
    fs.mkdirSync(dataDir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    const ep19Low = makeVodUrl('e0155ebb5001834834016656316', 'v.f1713561', nowSec, 'low19');
    const ep19Orig = makeVodUrl('e0155ebb5001834834016656316', 'f0', nowSec + 2, 'hd19');
    const ep20Low = makeVodUrl('9e8073dc5001834834094206446', 'v.f1713561', nowSec + 4, 'low20');

    const h = createMainHarness({ dataDir });
    try {
      await h.state.handlers.get('sniff.start')({ mode: 'proxy', port: 8899 });
      const now = Date.now();
      // 先模拟切过一次集，进入稳定状态
      h.state.title = { drama: '医术暖良缘', episode: '第18集', ep: 18, totalEps: 48, at: now - 3000, changedAt: now - 3000 };
      h.state.windowInst.onChange(h.state.title);
      h.state.title = { drama: '医术暖良缘', episode: '第19集', ep: 19, totalEps: 48, at: now, changedAt: now };
      h.state.windowInst.onChange(h.state.title);

      // 1) 第 19 集先收到转码流 18MB
      h.state.onCapture({
        method: 'GET',
        url: ep19Low,
        status: 206,
        contentType: 'video/mp4',
        contentLength: '18000000',
        headers: { referer: 'https://servicewechat.com/wx404dde55fb12df78/114/page-frame.html' }
      });
      let items = h.state.handlers.get('sniff.list')({ kind: 'video' }).items;
      assert.strictEqual(items.length, 1);
      assert.strictEqual(items[0].ep, 19);
      assert.strictEqual(items[0].url, ep19Low);
      assert.strictEqual(items[0].qualityTag, '转码 v.f1713561');

      // 2) 用户在播放器切换高清晰度：同一 fileId 到达原画 f0.mp4 (42MB)
      h.state.onCapture({
        method: 'GET',
        url: ep19Orig,
        status: 206,
        contentType: 'video/mp4',
        contentLength: '42000000',
        headers: { referer: 'https://servicewechat.com/wx404dde55fb12df78/114/page-frame.html' }
      });
      items = h.state.handlers.get('sniff.list')({ kind: 'video' }).items;
      assert.strictEqual(items.length, 1, '同集高画质应原地升级，绝不新增重复条目');
      assert.strictEqual(items[0].ep, 19);
      assert.strictEqual(items[0].url, ep19Orig);
      assert.strictEqual(items[0].size, 42000000);
      assert.strictEqual(items[0].qualityTag, '原画 f0');
      assert.ok(h.logs.some((l) => l.includes('[quality]') && l.includes('原画 f0')));

      // 3) 若低画质地址再次触发请求，绝不降级覆盖原画 f0
      h.state.onCapture({
        method: 'GET',
        url: ep19Low,
        status: 206,
        contentType: 'video/mp4',
        contentLength: '18000000',
        headers: { referer: 'https://servicewechat.com/wx404dde55fb12df78/114/page-frame.html' }
      });
      items = h.state.handlers.get('sniff.list')({ kind: 'video' }).items;
      assert.strictEqual(items.length, 1);
      assert.strictEqual(items[0].url, ep19Orig, '低画质重请求不得降级原画');

      // 4) 切到第 20 集，第 20 集流到达后准确归 第20集（未被第 19 集高画质抢占预载槽）
      h.state.title = { drama: '医术暖良缘', episode: '第20集', ep: 20, totalEps: 48, at: Date.now(), changedAt: Date.now() };
      h.state.windowInst.onChange(h.state.title);
      h.state.onCapture({
        method: 'GET',
        url: ep20Low,
        status: 206,
        contentType: 'video/mp4',
        contentLength: '21535991',
        headers: { referer: 'https://servicewechat.com/wx404dde55fb12df78/114/page-frame.html' }
      });
      items = h.state.handlers.get('sniff.list')({ kind: 'video' }).items;
      const it20 = items.find((x) => x.url === ep20Low);
      assert.ok(it20 && it20.ep === 20 && it20.title === '医术暖良缘 第20集', `第20集应准确对号，实得: ${JSON.stringify(it20)}`);

      await h.state.handlers.get('sniff.stop')();
    } finally {
      h.cleanup();
    }
  });

  await test('AutoPilot 窗口短暂切到广告页不秒停，超时与卡集均明确提示不跳过广告并指引续跑（#2001/#2002）', async () => {
    let win = { drama: '医术暖良缘', episode: '第19集', ep: 19, totalEps: 48, pid: 100 };
    const ap = new AutoPilot({
      getWindow: () => win,
      hasEpisode: () => true,
      sendNext: async () => ({ ok: true, background: true }),
      advanceWaitMs: 1000,
      windowMissingLimitMs: 1000
    });
    ap.start({ maxEpisodes: 100 });
    // 模拟这一集已经看了 25 秒（远大于 12 秒）
    ap._epSeenAt = Date.now() - 25000;
    // 突然弹出广告页导致暂时读不到剧名/集号：第一轮 tick 不得被旧 _epSeenAt 秒杀！
    win = null;
    await ap._tick();
    assert.strictEqual(ap.running, true, '刚离开剧集画面不应立刻被旧 _epSeenAt 秒停');
    assert.ok(ap.message.includes('不支持自动跳过广告'), `应给出不跳过广告提示，实得: ${ap.message}`);

    // 若用户很快划过广告回到第 20 集，托管应自动恢复继续
    win = { drama: '医术暖良缘', episode: '第20集', ep: 20, totalEps: 48, pid: 100 };
    await ap._tick();
    assert.strictEqual(ap.running, true);
    assert.strictEqual(ap._windowMissingSince, 0);
    assert.strictEqual(ap.lastEp, 20);

    // 再次离开剧集画面且超过 windowMissingLimitMs → 停止并给出续跑指引
    win = null;
    await ap._tick();
    ap._windowMissingSince = Date.now() - 1500;
    await ap._tick();
    assert.strictEqual(ap.running, false);
    assert.ok(ap.message.includes('手动划过广告') && ap.message.includes('一键自动翻集'), ap.message);

    // 卡在同一集（如上滑广告/解锁弹窗挡住切集）尝试全部手势后停止并给出合规说明
    win = { drama: '医术暖良缘', episode: '第20集', ep: 20, totalEps: 48, pid: 100 };
    ap.start({ maxEpisodes: 100 });
    ap._waitAdvanceFrom = 20;
    ap._waitAdvanceSince = Date.now() - 2000;
    ap._stuckRetries = 2; // 下一次达到 pool.length (3)
    await ap._tick();
    assert.strictEqual(ap.running, false);
    assert.ok(ap.message.includes('不支持自动跳过广告') && ap.message.includes('手动划过'), ap.message);
  });

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})();
