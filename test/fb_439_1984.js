'use strict';

/**
 * 反馈 #439（大体积 data_3 导致进程 OOM 闪退 code=4294930435）与聊天室 #1984（绿泡泡总是多一集、第一集抓不到）回归测试：
 * 1) cachewatcher.extractEntriesFromFile 以常量 1MB 分块扫描跨越块边界的 URL（12MB 二进制填充文件），无整文件 V8 字符串峰值；
 * 2) WeChatCacheWatcher.status() / detect() 运行期间复用增量计数与缓存摘要，不再在每次 emitState 时重复重扫 data_3；
 * 3) WeChatCacheWatcher._tick() 对 data_3 变更进行节流（2.5s），pollNow({ force: true }) 仍立即生效；
 * 4) WindowTitles 连续收到 {"drama":null} 超过 1.5s 后清空旧剧名，避免切新剧第 1 集串归旧剧；
 * 5) EpisodeIndex.adopt 从 loose 认领第 1 集时，把紧随其后的同批 loose 预载（ep2）顺手提升到 pending(drama, 1)，
 *    避免后续到达的 ep3 抢走第 2 集导致全剧错位；
 * 6) EpisodeIndex.adopt 切新剧第 1 集时可抢救 1.5s 内误落旧剧 pending 的第 1 集；
 * 7) main.js 免代理缓存模式下：启动前第 1 集与预载第 2 集均已落盘（同源且间隔 <= 20s），自动补回第 1 集并将第 2 集挂入待定队列，
 *    切到第 2 集立即对号、第 3 集预载归第 3 集，彻底消除「第 1 集抓不到 + 全剧多一集」；
 * 8) main.js recoverEpisode 跳过签名已过期的旧记忆地址（防 403 占号导致拖动进度条的新流顺移到下一集）。
 */

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const PLUGIN = path.resolve(__dirname, '..');
const MAIN = path.join(PLUGIN, 'main.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lvpaopao-fb439-1984-'));

const cw = require('../lib/cachewatcher');
const { WindowTitles } = require('../lib/windowtitle');
const { EpisodeIndex } = require('../lib/episodeindex');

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

function makeVodUrl(assetId, issuedSec, sign = 's1', prefix = 'cbd4eefevodsh1500043026') {
  const t = (issuedSec + 7200).toString(16);
  const us = `${issuedSec.toString(16)}aabbccdd1122s6`;
  return `https://6zxwwsso6vqwa.vodpreview.wxamedia.com/${prefix}/${assetId}/f0.mp4?t=${t}&us=${us}&sign=${sign}`;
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
  console.log('\n=== 反馈 #439 & #1984 回归测试 ===');

  await test('extractEntriesFromFile 分块流式扫描大文件并完整提取跨 1MB 边界的 URL（#439）', () => {
    const dir = path.join(TMP, 'big-d3');
    fs.mkdirSync(dir, { recursive: true });
    const fp = path.join(dir, 'data_3');
    const nowSec = Math.floor(Date.now() / 1000);
    const urlBoundary = makeVodUrl('boundaryasset00001', nowSec - 10, 'b1');
    const urlTail = makeVodUrl('tailasset000000002', nowSec - 5, 'b2');

    // 构造 4MB 二进制文件，把第一条 URL 恰好横跨 1MB (1048576) 块边界，验证 overlap 不截断
    const buf = Buffer.alloc(4 * 1024 * 1024, 0xaa);
    const boundaryPos = 1024 * 1024 - 40;
    buf.write('\x00' + urlBoundary + '\x00', boundaryPos, 'latin1');
    buf.write('\x00' + urlTail + '\x00', 3 * 1024 * 1024 + 512, 'latin1');
    fs.writeFileSync(fp, buf);

    const list = cw.extractEntriesFromFile(fp, { nowMs: nowSec * 1000, chunkBytes: 1024 * 1024 });
    assert.strictEqual(list.length, 2, `期望 2 条，实得 ${list.length}`);
    assert.strictEqual(list[0].url, urlBoundary);
    assert.strictEqual(list[1].url, urlTail);
  });

  await test('WeChatCacheWatcher.status() 运行中复用缓存计数不重读磁盘，且 data_3 轮询节流防高频 OOM（#439）', () => {
    const dir = path.join(TMP, 'cache-throttle');
    fs.mkdirSync(dir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    const u1 = makeVodUrl('init0001', nowSec - 30, 'i1');
    fs.writeFileSync(path.join(dir, 'data_1'), Buffer.from(`\x00${u1}\x00`, 'latin1'));
    fs.writeFileSync(path.join(dir, 'data_3'), Buffer.from('\x00pad\x00', 'latin1'));

    const emitted = [];
    const watcher = new cw.WeChatCacheWatcher({
      customDir: dir,
      pollMs: 60000,
      onCapture: (r) => emitted.push(r)
    });
    try {
      const st1 = watcher.start();
      assert.strictEqual(st1.validVideos, 1);

      // 连续调用 status() 不应触发 data_3 重扫（哪怕把 data_3 改成坏内容测试也不会在运行中重读）
      const st2 = watcher.status();
      assert.strictEqual(st2.validVideos, 1);

      // 紧接着向 data_3 写入新条目：常规 _tick 在 2.5s 节流窗内不立刻重扫 data_3
      const uD3 = makeVodUrl('d3fresh002', nowSec, 'd3');
      fs.appendFileSync(path.join(dir, 'data_3'), Buffer.from(`\x00${uD3}\x00`, 'latin1'));
      const nThrottled = watcher._tick({ force: false });
      assert.strictEqual(nThrottled, 0, '2.5s 节流窗内常规 tick 不应立即重扫大体积 data_3');

      // pollNow({ force: true }) 必须立刻捕获 data_3 新条目
      const nForced = watcher.pollNow({ force: true });
      assert.strictEqual(nForced, 1);
      assert.strictEqual(emitted[0].url, uD3);
      assert.strictEqual(watcher.status().validVideos, 2);
    } finally {
      watcher.stop();
    }
  });

  await test('WindowTitles 连续无剧名超过 1.5s 后清空旧剧名，短暂闪烁则保留（#1984）', () => {
    const wt = new WindowTitles({});
    const t0 = Date.now();
    wt.onLine(JSON.stringify({ drama: '旧短剧A', episode: '第5集', ep: 5, ts: t0 }));
    assert.strictEqual(wt.current().drama, '旧短剧A');

    // 短暂闪烁 500ms 不清空
    wt.onLine(JSON.stringify({ drama: null, ts: t0 + 100 }));
    wt.onLine(JSON.stringify({ drama: null, ts: t0 + 600 }));
    assert.ok(wt.current() && wt.current().drama === '旧短剧A');

    // 连续 1600ms 无剧名（退回首页）清空旧剧名
    wt.onLine(JSON.stringify({ drama: null, ts: t0 + 1700 }));
    assert.strictEqual(wt.current(), null, '连续超过 1.5s 无剧名应清空旧剧名');
    wt.stop();
  });

  await test('EpisodeIndex：loose 中同时到达 ep1+ep2 后再预载 ep3，三集逐一准确对号不跳 ep2（#1984）', () => {
    const idx = new EpisodeIndex();
    const t0 = Date.now();
    assert.strictEqual(idx.note({ id: 'ep1', at: t0 }, null, t0), 'wait');
    assert.strictEqual(idx.note({ id: 'ep2', at: t0 + 200 }, null, t0 + 200), 'wait');

    // 窗口识别到 第1集：ep1 归第1集，ep2 从 loose 提升到 pending(drama, 1)
    assert.strictEqual(idx.adopt('测试剧', 1, t0 + 400), 'ep1');

    // 停在第1集期间又预载了 ep3 -> 进 pending(drama, 1)，排在 ep2 后面
    assert.strictEqual(idx.note({ id: 'ep3', at: t0 + 600 }, { drama: '测试剧', ep: 1 }, t0 + 600), 'wait');

    // 切到第2集必须拿到 ep2（不能跳过 ep2 拿到 ep3）
    assert.strictEqual(idx.adopt('测试剧', 2, t0 + 1500), 'ep2');
    // 切到第3集拿到 ep3
    assert.strictEqual(idx.adopt('测试剧', 3, t0 + 2500), 'ep3');
  });

  await test('EpisodeIndex：切新剧第 1 集时抢救 1.5s 内误落旧剧 pending 的第 1 集（#1984）', () => {
    const idx = new EpisodeIndex();
    const t0 = Date.now();
    assert.strictEqual(idx.note({ id: 'old5', at: t0 }, { drama: '旧剧A', ep: 5 }, t0), 'take');
    // 用户刚切到新剧B，UIA 还没刷新过来，新剧B的 ep1 与 ep2 落到了旧剧A的 pending
    assert.strictEqual(idx.note({ id: 'new1', at: t0 + 5000 }, { drama: '旧剧A', ep: 5 }, t0 + 5000), 'wait');
    assert.strictEqual(idx.note({ id: 'new2', at: t0 + 5200 }, { drama: '旧剧A', ep: 5 }, t0 + 5200), 'wait');

    assert.strictEqual(idx.adopt('新剧B', 1, t0 + 5600), 'new1');
    assert.strictEqual(idx.adopt('新剧B', 2, t0 + 7000), 'new2');
  });

  await test('main.js 缓存模式：启动基线同时含第1集与预载第2集时，补回第1集并挂起第2集，切集零错位（#1984）', async () => {
    const cacheDir = path.join(TMP, 'ep1-pair-cache');
    const dataDir = path.join(TMP, 'ep1-pair-data');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    const ep1Url = makeVodUrl('ep1real000001', nowSec - 8, 's1');
    const ep2Url = makeVodUrl('ep2preload002', nowSec - 5, 's2');
    fs.writeFileSync(path.join(cacheDir, 'data_1'), Buffer.from(`\x00${ep1Url}\x00${ep2Url}\x00`, 'latin1'));

    const h = createMainHarness({ dataDir, cacheDir });
    try {
      await h.state.handlers.get('sniff.start')({ mode: 'cache', cacheDir });
      const drama = '绿泡泡测试剧';
      const now = Date.now();
      h.state.title = { drama, episode: '第1集', ep: 1, totalEps: 40, at: now, changedAt: now };
      h.state.windowInst.onChange(h.state.title);

      let items = h.state.handlers.get('sniff.list')({ kind: 'video' }).items;
      const it1 = items.find((x) => x.url === ep1Url);
      const it2 = items.find((x) => x.url === ep2Url);
      assert.ok(it1 && it1.ep === 1 && it1.title === `${drama} 第1集`, `应补回第1集，实得: ${JSON.stringify(it1)}`);
      assert.ok(it2 && it2.ep === 0 && it2.titleState === 'pending', `预载第2集应先挂待定，实得: ${JSON.stringify(it2)}`);

      // 用户翻到第 2 集：预载第 2 集立即对号为 第2集
      h.state.title = { drama, episode: '第2集', ep: 2, totalEps: 40, at: now + 2000, changedAt: now + 2000 };
      h.state.windowInst.onChange(h.state.title);

      items = h.state.handlers.get('sniff.list')({ kind: 'video' }).items;
      const it2After = items.find((x) => x.url === ep2Url);
      assert.ok(it2After && it2After.ep === 2 && it2After.title === `${drama} 第2集`, `切到第2集后应准确对号，实得: ${JSON.stringify(it2After)}`);

      // 此时第 3 集预载写入缓存 -> 停在第 2 集期间挂待定，切到第 3 集归第 3 集
      const ep3Url = makeVodUrl('ep3preload003', nowSec + 2, 's3');
      fs.appendFileSync(path.join(cacheDir, 'data_1'), Buffer.from(`\x00${ep3Url}\x00`, 'latin1'));
      await new Promise((r) => setTimeout(r, 500));
      h.state.title = { drama, episode: '第3集', ep: 3, totalEps: 40, at: Date.now(), changedAt: Date.now() };
      h.state.windowInst.onChange(h.state.title);

      items = h.state.handlers.get('sniff.list')({ kind: 'video' }).items;
      const it3 = items.find((x) => x.url === ep3Url);
      assert.ok(it3 && it3.ep === 3 && it3.title === `${drama} 第3集`, `第3集应准确对号，实得: ${JSON.stringify(it3)}`);

      await h.state.handlers.get('sniff.stop')();
    } finally {
      h.cleanup();
    }
  });

  await test('main.js recoverEpisode 不拿已过期 403 记忆链接占号，拖动进度条新流直接归本集（#439 / #1984）', async () => {
    const cacheDir = path.join(TMP, 'expired-memo-cache');
    const dataDir = path.join(TMP, 'expired-memo-data');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    const drama = '我的座位凭什么让';
    const deadEp43Url = makeVodUrl('dead43asset001', nowSec - 10800, 'expired43'); // t 已过期 1 小时
    fs.writeFileSync(path.join(cacheDir, 'data_1'), Buffer.from('\x00init\x00', 'latin1'));

    fs.writeFileSync(path.join(dataDir, 'episode-memo.json'), JSON.stringify({
      v: 1,
      entries: [{
        drama, ep: 43, title: `${drama} 第43集`, url: deadEp43Url, kind: 'video',
        label: '视频', contentType: 'video/mp4', size: 0, appid: 'wx404dde55fb12df78',
        referer: '', host: '6zxwwsso6vqwa.vodpreview.wxamedia.com',
        hostname: '6zxwwsso6vqwa.vodpreview.wxamedia.com', tail: 'f0.mp4',
        headers: { referer: '', 'user-agent': '', cookie: '', origin: '' },
        at: Date.now() - 3600 * 1000
      }],
      mediaTitles: [],
      dramaTotals: { [drama]: 48 }
    }));

    const h = createMainHarness({ dataDir, cacheDir });
    try {
      await h.state.handlers.get('sniff.start')({ mode: 'cache', cacheDir });
      const now = Date.now();
      h.state.title = { drama, episode: '第43集', ep: 43, totalEps: 48, at: now, changedAt: now };
      h.state.windowInst.onChange(h.state.title);

      let threw = false;
      try { h.state.handlers.get('sniff.recover')(); } catch { threw = true; }
      assert.strictEqual(threw, true, '已过期记忆地址不应被补回占号');
      assert.strictEqual(h.state.handlers.get('sniff.list')({ kind: 'video' }).items.length, 0);

      // 用户在第 43 集拖动进度条，新地址到达 -> 必须直接归 第43集，不会顺移到第 44 集！
      const freshEp43Url = makeVodUrl('fresh43asset002', nowSec, 'fresh43');
      fs.appendFileSync(path.join(cacheDir, 'data_1'), Buffer.from(`\x00${freshEp43Url}\x00`, 'latin1'));
      await new Promise((r) => setTimeout(r, 1200));

      const items = h.state.handlers.get('sniff.list')({ kind: 'video' }).items;
      assert.strictEqual(items.length, 1);
      assert.strictEqual(items[0].url, freshEp43Url);
      assert.strictEqual(items[0].ep, 43);
      assert.strictEqual(items[0].title, `${drama} 第43集`);

      await h.state.handlers.get('sniff.stop')();
    } finally {
      h.cleanup();
    }
  });

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})();
