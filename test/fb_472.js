'use strict';

/**
 * 反馈 #472（视频放的第一集，但是一直抓取的是第二集的内容）回归测试：
 * 1) 同秒双视频（真实日志 t=6b36224a / us=6b36062a...）：
 *    - cachewatcher.extractEntriesFromBuffer / scanCacheDir 在同秒签发时按块发现顺序 _order 稳定正序排序，
 *      且同一片源在文件后方再次以同秒签名出现时保留最早发现顺序 _order，绝不把第 1 集挤到预载第 2 集后面；
 *    - recentBaselineVideos() 降序返回 [ep2, ep1] 后，main.js recoverFromBaseline 升序重排必须按 compareEntryAsc
 *      破平局，确保 ep1 归第 1 集、ep2 进预载待定队列，切到第 2 集准确对号第 2 集，绝不互换；
 *    - scanRecent 一键读取缓存同秒同样保持 ep1 在 ep2 前。
 * 2) 清空列表不自动死循环补回错绑记忆：
 *    - 停留在第 1 集点「清空列表」后，窗口轮询再次回报第 1 集时不得自动补回旧记忆并重复下载；
 *    - 手动点「补抓当前集」仍可按需取回记忆。
 * 3) EpisodeMemo 一致性与「重置集号记忆」(`sniff.memo.clear`)：
 *    - remember() 覆盖某集地址时自动清理旧片源的 mediaTitles 残留，防止两个不同片源同时宣称自己是第 1 集；
 *    - forget() 同步删除 mediaTitles；
 *    - sniff.memo.clear 彻底清除错绑剧集的 entries + mediaTitles 并清空列表，随后重新捕获第 1 集可准确归属。
 */

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const PLUGIN = path.resolve(__dirname, '..');
const MAIN = path.join(PLUGIN, 'main.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lvpaopao-fb472-'));

const cw = require('../lib/cachewatcher');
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

// 真实 #472 反馈日志里的同秒时间戳 t=6b36224a / us=6b36062a...
const FB472_EP1_URL = 'https://1500046447.vodpreview.wxamedia.com/cbd6a568vodsh1500046447/7a0a7ca35001834833446997400/f0.mp4?t=6b36224a&us=6b36062ac596880b66001f9as6&sign=07e31497f629c15c73ee06d939c7ff29';
const FB472_EP2_URL = 'https://1500046447.vodpreview.wxamedia.com/cbd6a568vodsh1500046447/823e59365001834833521163570/f0.mp4?t=6b36224a&us=6b36062a6bd9cd4324ec60ads6&sign=3a30c3a21ee16504488f29639fb143a3';
const FB472_NOW_MS = 0x6b36062a * 1000 + 5000; // 签发后 5 秒（未过期）

function makeLivePair(nowSec) {
  const tHex = (nowSec + 7200).toString(16);
  const usHex = nowSec.toString(16);
  return {
    ep1: `https://1500046447.vodpreview.wxamedia.com/cbd6a568vodsh1500046447/7a0a7ca35001834833446997400/f0.mp4?t=${tHex}&us=${usHex}c596880b66001f9as6&sign=07e31497f629c15c73ee06d939c7ff29`,
    ep2: `https://1500046447.vodpreview.wxamedia.com/cbd6a568vodsh1500046447/823e59365001834833521163570/f0.mp4?t=${tHex}&us=${usHex}6bd9cd4324ec60ads6&sign=3a30c3a21ee16504488f29639fb143a3`
  };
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
  console.log('\n=== 反馈 #472（同秒 t 破平局 + 清空死循环与重置集号记忆）回归测试 ===');

  await test('同秒 t=6b36224a 扫描排序：保留 ep1 最早发现顺序，不被后方重复分片记录挤到 ep2 后面', () => {
    // 模拟 ep1 先写入，ep2 同秒预载写入，随后 ep1 的第二个 Range 子块记录出现在文件更后面
    const raw = `\x00${FB472_EP1_URL}\x00${FB472_EP2_URL}\x00${FB472_EP1_URL}:abcd1234:1\x00`;
    const list = cw.extractEntriesFromBuffer(Buffer.from(raw, 'latin1'), { nowMs: FB472_NOW_MS });
    assert.strictEqual(list.length, 2);
    assert.strictEqual(list[0].url, FB472_EP1_URL, '同秒 tie 时最早出现的 ep1 必须排在第 1 位');
    assert.strictEqual(list[1].url, FB472_EP2_URL, '预载 ep2 必须排在第 2 位');
    assert.ok(list[0]._order < list[1]._order, 'ep1._order 应小于 ep2._order');

    // 验证 compareEntryDesc 与 compareEntryAsc 互逆：先降序再升序必须还原 [ep1, ep2]
    const desc = list.slice().sort(cw.compareEntryDesc);
    assert.strictEqual(desc[0].url, FB472_EP2_URL, '降序最新在前应为 [ep2, ep1]');
    assert.strictEqual(desc[1].url, FB472_EP1_URL);
    const ascAgain = desc.slice().sort(cw.compareEntryAsc);
    assert.strictEqual(ascAgain[0].url, FB472_EP1_URL, '从降序再升序必须还原 ep1 在前、ep2 在后，绝不互换');
    assert.strictEqual(ascAgain[1].url, FB472_EP2_URL);
  });

  await test('main.js 缓存基线同秒双视频：第 1 集准确归 ep1、预载 ep2 切第 2 集归第 2 集，绝不互换', async () => {
    const cacheDir = path.join(TMP, 'same-sec-cache');
    const dataDir = path.join(TMP, 'same-sec-data');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000) - 3;
    const { ep1, ep2 } = makeLivePair(nowSec);
    // ep1 在前、ep2 同秒在后，且 ep1 在更后面再次出现一个稀疏子块
    fs.writeFileSync(path.join(cacheDir, 'data_1'), Buffer.from(`\x00${ep1}\x00${ep2}\x00${ep1}:11223344:0\x00`, 'latin1'));

    const h = createMainHarness({ dataDir, cacheDir });
    try {
      await h.state.handlers.get('sniff.start')({ mode: 'cache', cacheDir });
      const drama = '一张辞退单，退掉三百个车位';
      const now = Date.now();
      h.state.title = { drama, episode: '第1集', ep: 1, totalEps: 155, at: now, changedAt: now };
      h.state.windowInst.onChange(h.state.title);

      let items = h.state.handlers.get('sniff.list')({ kind: 'video' }).items;
      const it1 = items.find((x) => x.url === ep1);
      const it2 = items.find((x) => x.url === ep2);
      assert.ok(it1 && it1.ep === 1 && it1.title === `${drama} 第1集`, `ep1 应准确绑定第1集，实得: ${JSON.stringify(it1)}`);
      assert.ok(it2 && it2.ep === 0 && it2.titleState === 'pending', `预载 ep2 应挂待定，实得: ${JSON.stringify(it2)}`);

      // 切到第 2 集 -> ep2 准确绑定第 2 集
      h.state.title = { drama, episode: '第2集', ep: 2, totalEps: 155, at: now + 1500, changedAt: now + 1500 };
      h.state.windowInst.onChange(h.state.title);
      items = h.state.handlers.get('sniff.list')({ kind: 'video' }).items;
      const it2After = items.find((x) => x.url === ep2);
      assert.ok(it2After && it2After.ep === 2 && it2After.title === `${drama} 第2集`, `切第2集后 ep2 应绑定第2集，实得: ${JSON.stringify(it2After)}`);

      await h.state.handlers.get('sniff.stop')();
    } finally {
      h.cleanup();
    }
  });

  await test('EpisodeMemo 覆盖与 forget 同步维护 mediaTitles，且 forgetDrama 彻底清除错绑剧记忆', () => {
    const storePath = path.join(TMP, 'memo-472.json');
    const memo = new EpisodeMemo({ storePath });
    const drama = '一张辞退单，退掉三百个车位';

    memo.remember({
      drama, ep: 1, title: `${drama} 第1集`, url: FB472_EP2_URL,
      mediaKey: 'mk_ep2', kind: 'video'
    });
    assert.strictEqual(memo.findByMediaKey('mk_ep2').ep, 1);

    // 覆盖第 1 集为正确片源 mk_ep1 后，旧片源 mk_ep2 不能继续声称自己是第 1 集
    memo.remember({
      drama, ep: 1, title: `${drama} 第1集`, url: FB472_EP1_URL,
      mediaKey: 'mk_ep1', kind: 'video'
    });
    assert.strictEqual(memo.findByMediaKey('mk_ep1').ep, 1);
    assert.strictEqual(memo.findByMediaKey('mk_ep2'), null, '被覆盖的旧片源 mediaTitles 必须同步清理');

    // forget 后 mediaTitles 也同步清除
    assert.strictEqual(memo.forget(drama, 1, FB472_EP1_URL), true);
    assert.strictEqual(memo.get(drama, 1), null);
    assert.strictEqual(memo.findByMediaKey('mk_ep1'), null, 'forget 后 mediaTitles 必须同步清理');

    // forgetDrama 只清目标剧，不影响其他剧
    memo.remember({ drama, ep: 1, title: `${drama} 第1集`, url: FB472_EP2_URL, mediaKey: 'mk_wrong1', kind: 'video' });
    memo.remember({ drama, ep: 2, title: `${drama} 第2集`, url: FB472_EP1_URL, mediaKey: 'mk_wrong2', kind: 'video' });
    memo.remember({ drama: '另一部剧', ep: 1, title: '另一部剧 第1集', url: 'https://cdn.x/other/f0.mp4', mediaKey: 'mk_other', kind: 'video' });
    const removed = memo.forgetDrama(drama);
    assert.strictEqual(removed.entriesRemoved, 2);
    assert.strictEqual(removed.titlesRemoved, 2);
    assert.strictEqual(memo.get(drama, 1), null);
    assert.strictEqual(memo.findByMediaKey('mk_wrong1'), null);
    assert.ok(memo.get('另一部剧', 1), '其他剧的记忆应保留');
  });

  await test('main.js 清空列表不自动死循环补回错绑记忆，且 sniff.memo.clear 可彻底解除错绑并重新抓准', async () => {
    const cacheDir = path.join(TMP, 'clear-loop-cache');
    const dataDir = path.join(TMP, 'clear-loop-data');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000) - 5;
    const { ep1, ep2 } = makeLivePair(nowSec);
    const drama = '一张辞退单，退掉三百个车位';

    fs.writeFileSync(path.join(cacheDir, 'data_1'), Buffer.from(`\x00${ep1}\x00${ep2}\x00`, 'latin1'));
    // 模拟历史被错绑的 episode-memo.json：第1集被错记成了 ep2，第2集被错记成了 ep1
    const mkEp1 = 'https://1500046447.vodpreview.wxamedia.com/cbd6a568vodsh1500046447/7a0a7ca35001834833446997400/f0.mp4';
    const mkEp2 = 'https://1500046447.vodpreview.wxamedia.com/cbd6a568vodsh1500046447/823e59365001834833521163570/f0.mp4';
    fs.writeFileSync(path.join(dataDir, 'episode-memo.json'), JSON.stringify({
      v: 1,
      entries: [
        { drama, ep: 1, title: `${drama} 第1集`, url: ep2, mediaKey: mkEp2, kind: 'video', label: '视频', contentType: 'video/mp4', size: 0, appid: 'wx404dde55fb12df78', referer: '', host: '1500046447.vodpreview.wxamedia.com', hostname: '1500046447.vodpreview.wxamedia.com', tail: 'f0.mp4', headers: { referer: '', 'user-agent': '', cookie: '', origin: '' }, at: Date.now() },
        { drama, ep: 2, title: `${drama} 第2集`, url: ep1, mediaKey: mkEp1, kind: 'video', label: '视频', contentType: 'video/mp4', size: 0, appid: 'wx404dde55fb12df78', referer: '', host: '1500046447.vodpreview.wxamedia.com', hostname: '1500046447.vodpreview.wxamedia.com', tail: 'f0.mp4', headers: { referer: '', 'user-agent': '', cookie: '', origin: '' }, at: Date.now() }
      ],
      mediaTitles: [
        [mkEp2, { drama, ep: 1, title: `${drama} 第1集`, at: Date.now() }],
        [mkEp1, { drama, ep: 2, title: `${drama} 第2集`, at: Date.now() }]
      ],
      dramaTotals: { [drama]: 155 }
    }));

    const h = createMainHarness({ dataDir, cacheDir });
    try {
      await h.state.handlers.get('sniff.start')({ mode: 'cache', cacheDir });
      const now = Date.now();
      h.state.title = { drama, episode: '第1集', ep: 1, totalEps: 155, at: now, changedAt: now };
      h.state.windowInst.onChange(h.state.title);

      // 点「清空列表」后窗口仍停在第 1 集，再次回报第 1 集时不得自动把错绑的 ep2 弹回列表
      h.state.handlers.get('sniff.clear')();
      h.state.windowInst.onChange({ drama, episode: '第1集', ep: 1, totalEps: 155, at: now + 500, changedAt: now });
      assert.strictEqual(h.state.handlers.get('sniff.list')({ kind: 'video' }).items.length, 0, '清空列表后停留在同一集不得立刻自动补回旧记忆');

      // 用户点「重置集号记忆」清除该剧错绑记忆
      const cleared = h.state.handlers.get('sniff.memo.clear')({ drama });
      assert.strictEqual(cleared.scope, 'drama');
      assert.strictEqual(cleared.entriesRemoved, 2);
      assert.strictEqual(cleared.titlesRemoved, 2);

      // 重新拖动进度条触发第 1 集的新签名请求 -> 立即绑定正确的 ep1（绝不再被旧 mediaTitles 还原为第 2 集）
      const freshEp1 = `https://1500046447.vodpreview.wxamedia.com/cbd6a568vodsh1500046447/7a0a7ca35001834833446997400/f0.mp4?t=${(nowSec + 7220).toString(16)}&us=${(nowSec + 20).toString(16)}c596880b66001f9as6&sign=fresh_ep1_sign`;
      fs.appendFileSync(path.join(cacheDir, 'data_1'), Buffer.from(`\x00${freshEp1}\x00`, 'latin1'));
      await new Promise((r) => setTimeout(r, 1200));

      const items = h.state.handlers.get('sniff.list')({ kind: 'video' }).items;
      assert.strictEqual(items.length, 1);
      assert.strictEqual(items[0].url, freshEp1);
      assert.strictEqual(items[0].ep, 1);
      assert.strictEqual(items[0].title, `${drama} 第1集`);

      await h.state.handlers.get('sniff.stop')();
    } finally {
      h.cleanup();
    }
  });

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})();
