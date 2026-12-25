'use strict';

/**
 * 反馈 #348 回归测试（绿泡泡下载器 v3.2.5 古巷遇流光未自动下载 + 自动翻集过早停止 + 缓存导入刷屏）：
 * 1) AutoPilot 在 await sendNext 返回后才开始计时 _waitAdvanceSince，避免 PowerShell 启动耗时吃掉等待窗口；
 * 2) AutoPilot 默认等待 4500ms 再重试/停止，慢切集（如 4.0s 后切到第 47 集）不会被误停；
 * 3) AutoPilot 在 sendNext 执行期间被停止时不会继续覆盖状态；
 * 4) main.js 开启自动翻集时若 autoDownloadQ 残留旧剧名，自动切到当前剧并成功触发自动下载；
 * 5) main.js 对历史缓存导入（fromCacheScan）不再狂刷 [net] 日志；
 * 6) ui/app.js 同步 st.autoDownloadQ 并在筛选隐藏全部缓存导入项时给出提示。
 */

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const PLUGIN = path.resolve(__dirname, '..');
const MAIN = path.join(PLUGIN, 'main.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lvpaopao-fb348-'));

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

(async () => {
  console.log('\n=== 反馈 #348 回归测试 ===');

  await test('AutoPilot 默认 advanceWaitMs 为 4500ms 且在 sendNext 返回后起算 _waitAdvanceSince', async () => {
    let ep = 46;
    const ap = new AutoPilot({
      getWindow: () => ({ drama: '古巷遇流光', episode: `第${ep}集`, ep, totalEps: 70, pid: 123 }),
      hasEpisode: () => true,
      sendNext: async () => {
        await new Promise((r) => setTimeout(r, 180));
        return { ok: true, background: true, target: 'child', rect: '414x780' };
      }
    });
    assert.strictEqual(ap.advanceWaitMs, 4500);
    ap.start({ maxEpisodes: 100 });
    ap._epSeenAt = Date.now() - 2000;
    const tBefore = Date.now();
    await ap._tick();
    const tAfter = Date.now();
    assert.ok(ap._waitAdvanceSince >= tBefore + 150, `应从 sendNext 完成时刻起算，实得偏移=${ap._waitAdvanceSince - tBefore}ms`);
    assert.ok(ap._waitAdvanceSince <= tAfter + 5);

    // 4.0 秒内（如实测 bg-down 后 4.07s 切到 47 集）不应提前重试/停止
    ap._waitAdvanceSince = Date.now() - 4000;
    await ap._tick();
    assert.strictEqual(ap._stuckRetries, 0);
    assert.strictEqual(ap.running, true);

    // 超过 4.5 秒仍未切集才重试下一手势，且重试同样从返回时刻起算
    ap._waitAdvanceSince = Date.now() - 4600;
    const tRetryBefore = Date.now();
    await ap._tick();
    assert.strictEqual(ap._stuckRetries, 1);
    assert.ok(ap._waitAdvanceSince >= tRetryBefore + 150);
    ap.stop();
  });

  await test('AutoPilot 在 sendNext 异步执行期间被停止时不会恢复或改写计时', async () => {
    let resolveSend = null;
    const ap = new AutoPilot({
      getWindow: () => ({ drama: '古巷遇流光', episode: '第46集', ep: 46, totalEps: 70, pid: 123 }),
      hasEpisode: () => true,
      sendNext: () => new Promise((r) => { resolveSend = r; })
    });
    ap.start({ maxEpisodes: 100 });
    ap._epSeenAt = Date.now() - 2000;
    const pending = ap._tick();
    await new Promise((r) => setTimeout(r, 20));
    ap.stop('手动停止');
    const stoppedMsg = ap.message;
    resolveSend({ ok: true });
    await pending;
    assert.strictEqual(ap.running, false);
    assert.strictEqual(ap.message, stoppedMsg);
  });

  await test('main.js 自动翻集替换残留旧剧名 autoDownloadQ、触发自动下载且过滤缓存导入 [net] 刷屏', async () => {
    const dataDir = path.join(TMP, 'main-348');
    fs.mkdirSync(dataDir, { recursive: true });
    const logs = [];
    const jobsStarted = [];
    const state = {
      handlers: new Map(),
      settings: {
        sniffMode: 'proxy',
        bindOnly: true,
        autoDownload: false,
        autoDownloadQ: '上一部旧剧',
        sniffPrefix: '',
        sniffPrefixLocked: false
      },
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
            downloadDir: () => path.join(TMP, 'dl-348'),
            getPath: () => TMP,
            log: (line) => logs.push(String(line || '')),
            emit: () => {},
            handle: (k, fn) => state.handlers.set(k, fn),
            onDispose: () => {},
            applySettings: async (p) => Object.assign(state.settings, p || {}),
            jobs: {
              start: (meta) => {
                jobsStarted.push(meta);
                return { id: `j-${jobsStarted.length}` };
              }
            },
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
    try {
      require(MAIN);
      await state.handlers.get('sniff.start')({ mode: 'proxy', port: 8899 });
      const now = Date.now();
      state.title = { drama: '古巷遇流光', episode: '第46集', ep: 46, totalEps: 70, at: now, changedAt: now };
      state.windowInst.onChange(state.title);

      // 历史缓存导入不应该刷 [net] 日志
      state.onCapture({
        method: 'GET',
        url: 'https://luurk42b244e2.vodpreview.wxamedia.com/a/oldcache/v.f2001141.mp4?t=6b2ce062&us=6b2cc442&sign=old',
        status: 200,
        contentType: 'video/mp4',
        contentLength: '1024',
        fromCache: true,
        fromCacheScan: true,
        headers: { referer: 'https://servicewechat.com/wx404dde55fb12df78/114/page-frame.html' }
      });
      assert.strictEqual(logs.filter((l) => l.includes('[net]') && l.includes('oldcache')).length, 0, 'fromCacheScan 不应刷 [net] 日志');

      // 实时捕获应记录 [net]
      state.onCapture({
        method: 'GET',
        url: 'https://luurk42b244e2.vodpreview.wxamedia.com/a/ep46live/v.f2001141.mp4?t=6b2ce062&us=6b2cc442&sign=live',
        status: 206,
        contentType: 'video/mp4',
        contentLength: '11543741',
        headers: { referer: 'https://servicewechat.com/wx404dde55fb12df78/114/page-frame.html' }
      });
      assert.strictEqual(logs.filter((l) => l.includes('[net]') && l.includes('ep46live')).length, 1, '实时请求应记录 [net]');

      // 启动自动翻集：应将残留的「上一部旧剧」更新为「古巷遇流光」并返回 autoDownloadQ
      const apRes = await state.handlers.get('sniff.autopilot.start')({ autoDownload: true });
      assert.strictEqual(apRes.autoDownloadQ, '古巷遇流光');
      assert.strictEqual(state.settings.autoDownloadQ, '古巷遇流光');
      assert.strictEqual(state.settings.autoDownload, true);
      assert.ok(logs.some((l) => l.includes('自动翻集已开启自动下载') && l.includes('古巷遇流光')));

      // 等待 settle (650ms) + autoDownload debounce (2000ms)
      await new Promise((r) => setTimeout(r, 3000));
      assert.ok(jobsStarted.length >= 1, `期望至少触发 1 次自动下载任务，实得 ${jobsStarted.length}`);
      assert.ok(logs.some((l) => l.includes('自动下载 1 个（剧名含「古巷遇流光」）')));

      await state.handlers.get('sniff.autopilot.stop')();
      await state.handlers.get('sniff.stop')();
    } finally {
      Module._load = origLoad;
      delete require.cache[MAIN];
    }
  });

  await test('ui/app.js 同步 autoDownloadQ 并提示筛选隐藏缓存导入结果', () => {
    const uiSrc = fs.readFileSync(path.join(PLUGIN, 'ui', 'app.js'), 'utf8');
    assert.ok(uiSrc.includes('st.autoDownloadQ'));
    assert.ok(uiSrc.includes('当前筛选/搜索框隐藏了全部条目'));
  });

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})();
