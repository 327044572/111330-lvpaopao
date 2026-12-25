'use strict';

/**
 * 预载错位与自愈集成测试（反馈 #147 / #243）。
 *
 * 把 kit、证书、系统代理、窗口读标题、代理对象换成桩，直接跑真实的 main.js：
 * 1) 场景 A：开嗅探时微信已停在第1集（未发请求），点第2集时 ep2 + ep3 先于窗口标题 200ms 到达
 *    → ep2 准确归第2集，ep3 准确归第3集，不会把 ep2 叫成第1集；
 * 2) 场景 B：第1集走缓存没发请求、ep2 预载等完确认期后暂占第1集，随后切到第2集，
 *    ep3 预载抢跑 10ms 先到、ep2 重请求随后到达
 *    → ep2 更正为第2集，ep3 退回待定并在切到第3集时归第3集，彻底打破全剧错一位。
 *
 * 运行：node test/preload_shift.js（不碰系统代理与证书）
 */

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const PLUGIN = path.resolve(__dirname, '..');
const MAIN = path.join(PLUGIN, 'main.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lvpaopao-shift-'));

const state = {
  handlers: new Map(),
  events: [],
  settings: { captureImages: false, sniffPort: 8899, sniffLan: false, bindOnly: true },
  title: null,
  windowInst: null,
  onCapture: null
};

let passed = 0;
let failed = 0;
function t(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('  ✓ ' + name);
  } catch (e) {
    failed += 1;
    console.log('  ✗ ' + name + ' — ' + (e && e.message));
  }
}

function fakeApp(options) {
  const app = {
    dataDir: TMP,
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

function setWindow(drama, ep) {
  const now = Date.now();
  state.title = { drama, episode: `第${ep}集`, ep, at: now, changedAt: now };
  if (state.windowInst && typeof state.windowInst.onChange === 'function') {
    state.windowInst.onChange(state.title);
  }
}

function feedVideo(fileId, sign, status) {
  state.onCapture({
    method: 'GET',
    url: `https://1500046530.vodpreview.wxamedia.com/cbd/${fileId}/f0.mp4?t=1&us=2&sign=${sign || 's1'}`,
    status: status || 206,
    contentType: 'video/mp4',
    contentLength: '5000000',
    headers: {
      referer: `https://servicewechat.com/${APPID}/120/page-frame.html`,
      'user-agent': 'WeChat/7.0'
    }
  });
}

function itemsByFile() {
  const list = state.handlers.get('sniff.list')({ kind: 'video' }).items;
  const map = new Map();
  for (const it of list) {
    const m = /\/cbd\/([^/]+)\//.exec(it.url);
    if (m) map.set(m[1], it);
  }
  return map;
}

(async () => {
  await state.handlers.get('sniff.start')({ port: 8899, mode: 'proxy' });

  console.log('\n预载防错位集成测试（#147 / #243）');

  // 场景 A：开嗅探时已经停在第1集（未发请求），点第2集时请求早于标题 200ms 到达
  setWindow('胖丑媳妇好旺家', 1);
  feedVideo('ep2_real', 'a1', 206);
  feedVideo('ep3_real', 'a2', 206);
  await sleep(150);
  setWindow('胖丑媳妇好旺家', 2);
  await sleep(50);
  setWindow('胖丑媳妇好旺家', 3);

  t('场景 A：初始停在第1集直接切第2集，ep2 归第2集、ep3 归第3集，不错位', () => {
    const byFile = itemsByFile();
    assert.strictEqual(byFile.get('ep2_real').title, '胖丑媳妇好旺家 第2集');
    assert.strictEqual(byFile.get('ep3_real').title, '胖丑媳妇好旺家 第3集');
  });

  // 场景 B：清列表后停在已缓存的第1集很久，ep2 预载落成第1集；切第2集后 ep3 抢跑、ep2 重请求自愈
  await state.handlers.get('sniff.clear')();
  setWindow('胖丑媳妇好旺家', 1);
  feedVideo('ep2_cached_shift', 'b1', 206);
  await sleep(750); // 等过 650ms 确认期，模拟在缓存第1集上停留了很久

  t('场景 B-1：确认期后 ep2 暂占第1集', () => {
    const byFile = itemsByFile();
    assert.strictEqual(byFile.get('ep2_cached_shift').title, '胖丑媳妇好旺家 第1集');
  });

  // 切到第2集：ep3 预载抢先 10ms 到达，ep2 随后 304 重请求
  setWindow('胖丑媳妇好旺家', 2);
  feedVideo('ep3_racer', 'b2', 206);
  await sleep(10);
  feedVideo('ep2_cached_shift', 'b3', 304);

  t('场景 B-2：切到第2集重请求时，ep2 自动更正为第2集、抢跑的 ep3 退回待定', () => {
    const byFile = itemsByFile();
    assert.strictEqual(byFile.get('ep2_cached_shift').title, '胖丑媳妇好旺家 第2集');
    assert.strictEqual(byFile.get('ep2_cached_shift').ep, 2);
    assert.strictEqual(byFile.get('ep3_racer').title, '');
    assert.strictEqual(byFile.get('ep3_racer').titleState, 'pending');
  });

  setWindow('胖丑媳妇好旺家', 3);
  t('场景 B-3：继续切第3集，退回待定的 ep3 准确归第3集', () => {
    const byFile = itemsByFile();
    assert.strictEqual(byFile.get('ep3_racer').title, '胖丑媳妇好旺家 第3集');
    assert.strictEqual(byFile.get('ep3_racer').ep, 3);
  });

  await state.handlers.get('sniff.stop')();
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.log('  ✗ 测试异常 — ' + ((e && e.stack) || e));
  process.exit(1);
});
