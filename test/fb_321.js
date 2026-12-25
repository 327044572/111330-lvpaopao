'use strict';

/**
 * 反馈 #321 回归测试（绿泡泡短剧第一集和最后一集抓取遗漏）：
 * 1) cachewatcher.recentBaselineVideos 保留启动基线里的未过期视频（不打破 start() 不主动吐基线契约）；
 * 2) windowtitle.ps1 纯 ASCII + PowerShell 语法通过，且 $epRe 兼容「第1集 免费」「第40集(完)」「第40集 大结局」「第40集/40」；
 * 3) titleparse.js 同步识别上述首尾集标签；
 * 4) autopilot 在第 1 集更早触发 tryRecover、在最后一集等待更久且未捕获时诚实提示；
 * 5) main.js 免代理缓存模式下启动前已在播第 1 集（仅 1 条近 60 秒未归属基线视频）时自动补回第 1 集。
 */

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const PLUGIN = path.resolve(__dirname, '..');
const MAIN = path.join(PLUGIN, 'main.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lvpaopao-fb321-'));

const cw = require('../lib/cachewatcher');
const tp = require('../lib/titleparse');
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
  console.log('\n=== 反馈 #321 回归测试 ===');

  await test('cachewatcher.recentBaselineVideos 返回启动基线内未过期视频且 start() 不主动 emit', () => {
    const dir = path.join(TMP, 'cw');
    fs.mkdirSync(dir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    const ep1Url = `https://1500022343.vodpreview.wxamedia.com/v1/ep1base/f0.mp4?t=${(nowSec + 7200).toString(16)}&us=${(nowSec - 10).toString(16)}aa&sign=s1`;
    const oldUrl = `https://1500022343.vodpreview.wxamedia.com/v1/epold/f0.mp4?t=${(nowSec + 7200).toString(16)}&us=${(nowSec - 900).toString(16)}aa&sign=s0`;
    fs.writeFileSync(path.join(dir, 'data_1'), Buffer.from(`\x00${oldUrl}\x00${ep1Url}\x00`, 'latin1'));

    const emitted = [];
    const watcher = new cw.WeChatCacheWatcher({ customDir: dir, onCapture: (r) => emitted.push(r) });
    try {
      watcher.start();
      assert.strictEqual(emitted.length, 0);
      const recent = watcher.recentBaselineVideos({ sinceMs: (nowSec - 60) * 1000 });
      assert.strictEqual(recent.length, 1);
      assert.strictEqual(recent[0].url, ep1Url);
    } finally {
      watcher.stop();
    }
  });

  await test('titleparse 与 windowtitle.ps1 兼容首集/尾集后缀且保持纯 ASCII', () => {
    assert.strictEqual(tp.isNoiseDramaTitle('第1集 免费'), true);
    assert.strictEqual(tp.isNoiseDramaTitle('第40集(完)'), true);
    assert.strictEqual(tp.isNoiseDramaTitle('第40集 大结局'), true);
    assert.strictEqual(tp.isNoiseDramaTitle('第40集/40'), true);
    const parsedEnd = tp.parseEpisodeLabel('医圣下山救佳人 第40集(完)');
    assert.strictEqual(parsedEnd.drama, '医圣下山救佳人');
    assert.strictEqual(parsedEnd.ep, 40);
    assert.strictEqual(parsedEnd.isNoise, false);

    const ps1 = path.join(PLUGIN, 'lib', 'windowtitle.ps1');
    const buf = fs.readFileSync(ps1);
    for (let i = 0; i < buf.length; i += 1) {
      assert.ok(buf[i] < 128, `非 ASCII 字节 at ${i}`);
    }
    if (process.platform === 'win32') {
      const src = buf.toString('ascii');
      const m = src.match(/\$epRe\s*=\s*'([^']+)'/);
      assert.ok(m, '未找到 $epRe');
      const script = [
        `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${ps1.replace(/'/g, "''")}', [ref]$null, [ref]$e); if ($e.Count -gt 0) { exit 2 }`,
        `$re = '${m[1]}'`,
        `$ok = ('第1集' -match $re) -and ('第1集 免费' -match $re) -and ('第40集(完)' -match $re) -and ('第40集 大结局' -match $re) -and ('第40集/40' -match $re)`,
        `$bad = ('观看至5集 共40集' -match $re) -or ('共40集' -match $re)`,
        `if ($ok -and -not $bad) { 'OK' } else { "FAIL ok=$ok bad=$bad" }`
      ].join('; ');
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).trim();
      assert.strictEqual(out, 'OK');
    }
  });

  await test('AutoPilot 对第 1 集提前补抓，且尾集未捕获时等待更久并诚实提示', async () => {
    let recoverCalls = 0;
    let ep = 1;
    let captured = false;
    const ap = new AutoPilot({
      getWindow: () => ({ drama: '医圣下山救佳人', episode: `第${ep}集`, ep, totalEps: 40, pid: 100 }),
      hasEpisode: () => captured,
      tryRecover: () => { recoverCalls += 1; },
      sendNext: async () => ({ ok: true })
    });
    ap.start({ maxEpisodes: 100 });
    ap._epSeenAt = Date.now() - 800;
    await ap._tick();
    assert.strictEqual(recoverCalls, 1, '第 1 集停留 800ms 应触发 tryRecover');

    ep = 40;
    ap.lastEp = 40;
    ap._epSeenAt = Date.now() - 6000;
    await ap._tick();
    assert.strictEqual(ap.running, true, '尾集未捕获在 6 秒时不应提前结束');

    ap._epSeenAt = Date.now() - 10500;
    await ap._tick();
    assert.strictEqual(ap.running, false);
    assert.ok(ap.message.includes('尚未捕获'), ap.message);
  });

  await test('main.js 缓存模式下自动从启动基线补回单条近 60 秒的第 1 集', async () => {
    const cacheDir = path.join(TMP, 'cache-main');
    const dataDir = path.join(TMP, 'data-main');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    const ep1Url = `https://1500022343.vodpreview.wxamedia.com/v1/yisheng_ep1/f0.mp4?t=${(nowSec + 7200).toString(16)}&us=${(nowSec - 5).toString(16)}aa&sign=base1`;
    fs.writeFileSync(path.join(cacheDir, 'data_1'), Buffer.from(`\x00${ep1Url}\x00`, 'latin1'));

    const state = { handlers: new Map(), settings: { sniffMode: 'cache', cacheDir, bindOnly: true }, title: null, windowInst: null };
    const STUBS = {
      './kit/main/app': {
        createApp: (options) => {
          const app = {
            dataDir,
            settings: { get: (k) => state.settings[k], set: (k, v) => { state.settings[k] = v; } },
            downloadDir: () => path.join(TMP, 'dl'),
            getPath: () => TMP,
            log: () => {},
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
    try {
      require(MAIN);
      await state.handlers.get('sniff.start')({ mode: 'cache', cacheDir });
      const now = Date.now();
      state.title = { drama: '医圣下山救佳人', episode: '第1集', ep: 1, totalEps: 40, at: now, changedAt: now };
      state.windowInst.onChange(state.title);
      const list = state.handlers.get('sniff.list')({ kind: 'video' });
      assert.strictEqual(list.items.length, 1);
      assert.strictEqual(list.items[0].title, '医圣下山救佳人 第1集');
      assert.strictEqual(list.items[0].ep, 1);
      await state.handlers.get('sniff.stop')();
    } finally {
      Module._load = origLoad;
      delete require.cache[MAIN];
    }
  });

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})();
