'use strict';

/**
 * 反馈 #339 回归测试（绿泡泡下载器 v3.2.4 全部 72/72 下载失败 ENOENT + \u7b2cN\u96c6）：
 * 1) windowtitle.ps1 保持纯 ASCII、语法有效，且真实 PowerShell 产出 UTF-8「第65集」而非字面 \u7b2c65\u96c6；
 * 2) WindowTitles.onLine 与 titleparse.decodeUnicodeEscapes 还原字面 \uXXXX 转义；
 * 3) EpisodeMemo._loadFromDisk 自动修复旧版落盘被污染的 \u7b2c65\u96c6 记录；
 * 4) naming.sanitize 替换反斜杠 \，naming.fileName 不出现反斜杠且不重复拼接剧名；
 * 5) fetchfile.downloadFile 配合 naming.fileName 在不存在的深层目录中完整落盘；
 * 6) main.js 收到含 \u7b2c1\u96c6 的窗口事件时正确识别 ep=1 并写入 memo，sniff.recover 不再误报 NO_MEMO。
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const Module = require('module');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const PLUGIN = path.resolve(__dirname, '..');
const MAIN = path.join(PLUGIN, 'main.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lvpaopao-fb339-'));

const tp = require('../lib/titleparse');
const naming = require('../lib/naming');
const fetchFile = require('../lib/fetchfile');
const { WindowTitles } = require('../lib/windowtitle');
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

(async () => {
  console.log('\n=== 反馈 #339 回归测试 ===');

  await test('windowtitle.ps1 纯 ASCII 且 PowerShell 产出真实「第65集」', () => {
    const ps1 = path.join(PLUGIN, 'lib', 'windowtitle.ps1');
    const buf = fs.readFileSync(ps1);
    for (let i = 0; i < buf.length; i += 1) {
      assert.ok(buf[i] < 128, `非 ASCII 字节 at ${i}`);
    }
    const src = buf.toString('ascii');
    assert.ok(!src.includes("'\\u7b2c'"), '禁止使用单引号字面 \\u7b2c');
    assert.ok(!src.includes("'\\u96c6'"), '禁止使用单引号字面 \\u96c6');
    const match = src.match(/\$epLabel\s*=\s*(.+)/);
    assert.ok(match, '未找到 $epLabel 赋值');

    if (process.platform === 'win32') {
      const cmd = [
        `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`,
        `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${ps1.replace(/'/g, "''")}', [ref]$null, [ref]$e); if ($e.Count -gt 0) { exit 2 }`,
        `$num = 65; $bestPair = @{ episode = '' }; ${match[0]}`,
        `@{ episode = $epLabel } | ConvertTo-Json -Compress`
      ].join('; ');
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8' }).trim();
      const parsed = JSON.parse(out);
      assert.strictEqual(parsed.episode, '第65集', `实际输出: ${out}`);
    }
  });

  await test('titleparse 与 WindowTitles 还原字面 \\u7b2c65\\u96c6', () => {
    assert.strictEqual(tp.decodeUnicodeEscapes('我和老婆开重卡，货运两界 \\u7b2c65\\u96c6'), '我和老婆开重卡，货运两界 第65集');
    const parsed = tp.parseEpisodeLabel('我和老婆开重卡，货运两界 \\u7b2c65\\u96c6');
    assert.strictEqual(parsed.drama, '我和老婆开重卡，货运两界');
    assert.strictEqual(parsed.ep, 65);
    assert.strictEqual(parsed.episode, '第65集');

    const wt = new WindowTitles({});
    const now = Date.now();
    wt.onLine(JSON.stringify({ drama: '我和老婆开重卡，货运两界', episode: '\\u7b2c65\\u96c6', ep: 65, totalEps: 163, ts: now }));
    assert.strictEqual(wt.current().episode, '第65集');
    assert.strictEqual(wt.label(), '我和老婆开重卡，货运两界 第65集');
    wt.stop();
  });

  await test('naming.sanitize 替换反斜杠且 fileName 不重复拼接剧名', () => {
    assert.strictEqual(naming.sanitize('a\\b/c:d*e?f"g<h>i|j'), 'a_b_c_d_e_f_g_h_i_j');
    const escaped = { kind: 'video', url: 'https://cdn.x/f0.mp4', title: '我和老婆开重卡，货运两界 \\u7b2c65\\u96c6' };
    const got = naming.fileName(escaped, 1, '我和老婆开重卡，货运两界');
    assert.strictEqual(got, '我和老婆开重卡，货运两界 第65集.mp4');
    assert.ok(!got.includes('\\'));

    const noEpDup = naming.fileName({ kind: 'video', url: 'https://cdn.x/f0.mp4', title: '我和老婆开重卡，货运两界 番外' }, 0, '我和老婆开重卡，货运两界');
    assert.strictEqual(noEpDup, '我和老婆开重卡，货运两界 番外.mp4');
    const noEpIdx = naming.fileName({ kind: 'video', url: 'https://cdn.x/f0.mp4', title: '别的标题' }, 2, '我和老婆开重卡，货运两界');
    assert.strictEqual(noEpIdx, '我和老婆开重卡，货运两界 2. 别的标题.mp4');
  });

  await test('EpisodeMemo 启动时自动修复旧版 \\u7b2c65\\u96c6 记录', () => {
    const storePath = path.join(TMP, 'memo-339.json');
    const now = Date.now();
    const url = 'https://zbhbp2mc7afi2.vodpreview.wxamedia.com/v/ep65/f0.mp4?t=1&us=2&sign=s';
    fs.writeFileSync(storePath, JSON.stringify({
      v: 1,
      entries: [{ drama: '我和老婆开重卡，货运两界', ep: 65, title: '我和老婆开重卡，货运两界 \\u7b2c65\\u96c6', url, kind: 'video', at: now }],
      mediaTitles: [['mk65', { drama: '我和老婆开重卡，货运两界', ep: 65, title: '我和老婆开重卡，货运两界 \\u7b2c65\\u96c6', at: now }]],
      dramaTotals: { '我和老婆开重卡，货运两界': 163 }
    }));
    const memo = new EpisodeMemo({ storePath });
    assert.strictEqual(memo.get('我和老婆开重卡，货运两界', 65, now).title, '我和老婆开重卡，货运两界 第65集');
    assert.strictEqual(memo.findByMediaKey('mk65', null, now).title, '我和老婆开重卡，货运两界 第65集');
    memo.flush();
    const healed = fs.readFileSync(storePath, 'utf8');
    assert.ok(!healed.includes('\\\\u7b2c'), '落盘修复后不应再包含字面 \\u7b2c');
    assert.ok(healed.includes('第65集'));
  });

  await test('fetchfile.downloadFile 配合 naming.fileName 在新目录正常落盘', async () => {
    const payload = Buffer.alloc(4096, 9);
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(payload.length) });
      res.end(payload);
    });
    const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
    const nestedDir = path.join(TMP, 'dl-out', '绿泡泡下载器');
    try {
      const filename = naming.fileName(
        { kind: 'video', url: `http://127.0.0.1:${port}/f0.mp4`, title: '我和老婆开重卡，货运两界 \\u7b2c65\\u96c6' },
        1,
        '我和老婆开重卡，货运两界'
      );
      const out = await fetchFile.downloadFile({
        url: `http://127.0.0.1:${port}/f0.mp4`,
        dir: nestedDir,
        filename
      });
      assert.strictEqual(path.basename(out.path), '我和老婆开重卡，货运两界 第65集.mp4');
      assert.ok(fs.readFileSync(out.path).equals(payload));
    } finally {
      server.close();
    }
  });

  await test('main.js 收到 \\u7b2c1\\u96c6 窗口状态时正确定名、写入 memo 并可补抓', async () => {
    const dataDir = path.join(TMP, 'main-339');
    fs.mkdirSync(dataDir, { recursive: true });
    const state = { handlers: new Map(), settings: { sniffMode: 'proxy', bindOnly: true }, title: null, windowInst: null, onCapture: null };
    const STUBS = {
      './kit/main/app': {
        createApp: (options) => {
          const app = {
            dataDir,
            settings: { get: (k) => state.settings[k], set: (k, v) => { state.settings[k] = v; } },
            downloadDir: () => path.join(TMP, 'dl-main'),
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
      state.title = { drama: '我和老婆开重卡，货运两界', episode: '\\u7b2c1\\u96c6', ep: 1, totalEps: 163, at: now, changedAt: now };
      state.windowInst.onChange(state.title);
      state.onCapture({
        method: 'GET',
        url: 'https://zbhbp2mc7afi2.vodpreview.wxamedia.com/v/ep1/f0.mp4?t=6b2c9f7e&us=6b2c835e&sign=ok',
        status: 206,
        contentType: 'video/mp4',
        contentLength: '4000000',
        headers: { referer: 'https://servicewechat.com/wx404dde55fb12df78/114/page-frame.html' }
      });
      await new Promise((r) => setTimeout(r, 750));
      const list = state.handlers.get('sniff.list')({ kind: 'video' });
      assert.strictEqual(list.items.length, 1);
      assert.strictEqual(list.items[0].title, '我和老婆开重卡，货运两界 第1集');
      assert.strictEqual(list.items[0].ep, 1);

      state.handlers.get('sniff.clear')();
      const recovered = state.handlers.get('sniff.recover')();
      assert.strictEqual(recovered.reason, 'recovered');
      assert.strictEqual(recovered.label, '我和老婆开重卡，货运两界 第1集');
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
