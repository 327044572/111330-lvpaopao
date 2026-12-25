'use strict';

/**
 * 封面按「剧」合并的集成测试（反馈 #245）。
 *
 * 真机上细的那一步——浏览器/微信把请求交给代理——在这里换成桩：
 * 把 kit 运行时、证书、系统代理、窗口读标题、代理对象都换成桩，
 * 直接调用 main.js 里注册的「开始嗅探」，拿到真实的 pushCapture 回调，
 * 再按反馈日志里的样子喂一串封面请求，看列表里一部剧是不是只留一条封面。
 *
 * 运行：node test/cover_dedupe.js（不会碰系统代理，也不会装证书）
 */

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const PLUGIN = path.resolve(__dirname, '..');
const MAIN = path.join(PLUGIN, 'main.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lvpaopao-cover-'));

// ---------------- 桩之间的共享状态 ----------------

const state = {
  handlers: new Map(),          // main.js 注册的 app.handle
  events: [],                   // main.js 发出去的 app.emit
  settings: { captureImages: true, sniffPort: 8899, sniffLan: false },
  title: null,                  // 窗口上「读到的」剧名/集数
  onCapture: null               // 真实 pushCapture（由 stub proxy 接住）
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

// ---------------- 桩模块 ----------------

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
    jobs: { start: () => { throw new Error('这个测试不该开下载任务'); } },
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
      constructor() {
        this.ready = false;
        this.certPath = '';
        this.fingerprint = '';
        this.validTo = '';
        this.ca = null;
      }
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
      start() {}
      stop() {}
      current() { return state.title; }
      label() { return ''; }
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

const app = require(MAIN);

// ---------------- 喂请求 ----------------

const APPID = 'wx404dde55fb12df78';
const COVER_DIR = 'https://wxaintpcos.wxqcloud.qq.com.cn/public/wxed914341764e2785/WxaDramaCoverImage';

/** 按反馈日志里的一条请求喂进去：Referer 带小程序的 AppID，说明是绿泡泡发的 */
function feed(url, contentType) {
  assert.ok(state.onCapture, '开始嗅探后应该接住 pushCapture 回调');
  state.onCapture({
    method: 'GET',
    url,
    status: 200,
    contentType,
    contentLength: '12000',
    headers: {
      referer: `https://servicewechat.com/${APPID}/129/page-frame.html`,
      'user-agent': 'WeChat/7.0',
      cookie: 'x=1'
    }
  });
}

function list(payload) {
  return state.handlers.get('sniff.list')(payload || {}).items;
}

(async () => {
  await state.handlers.get('sniff.start')({ port: 8899, mode: 'proxy' });
  await state.handlers.get('sniff.set')({ captureImages: true });

  console.log('\n封面按剧合并（#245）');

  // 用户日志里同一部剧连播 8 集，出现了 8 张 hash 不同的封面
  const hashes = ['3a775e84', 'ba391e29', 'c42b8d75', '0769d572', 'ab4458ee', '1285c7ee'];
  state.title = { drama: '遇见你，恰逢其时', ep: 58, episode: '第58集' };
  for (const hash of hashes) feed(`${COVER_DIR}/${hash}.jpg`, 'image/jpeg');

  t('同一部剧每集一张封面，列表里只留一条', () => {
    const items = list({ kind: 'all' });
    assert.strictEqual(items.length, 1, `列表里应该只有 1 条，实际 ${items.length} 条`);
    assert.strictEqual(items[0].kind, 'image');
    assert.strictEqual(items[0].isCover, true);
    assert.strictEqual(items[0].drama, '遇见你，恰逢其时');
    // 留下的是最新那张
    assert.ok(items[0].url.includes(`${hashes[hashes.length - 1]}.jpg`), items[0].url);
    // 同一张封面不会因为「又抓到一次」多出来
    assert.strictEqual(items[0].hits, hashes.length);
  });

  t('当前剧封面照旧能下载，指向最新那张', () => {
    const info = state.handlers.get('sniff.cover')();
    assert.strictEqual(info.available, true);
    assert.strictEqual(info.drama, '遇见你，恰逢其时');
    assert.ok(info.url.includes(`${hashes[hashes.length - 1]}.jpg`), info.url);
  });

  // 换一部剧：另起一条，不会把上一部剧的封面覆盖掉
  state.title = { drama: '另一个剧名', ep: 1, episode: '第1集' };
  feed(`${COVER_DIR}/aaaa1111.jpg`, 'image/jpeg');
  feed(`${COVER_DIR}/bbbb2222.jpg`, 'image/jpeg');

  t('换一部剧就另算一条（按剧，不按集，也不串到别的剧）', () => {
    const covers = list({ kind: 'image' }).filter((it) => it.isCover);
    assert.strictEqual(covers.length, 2, `两部剧应该有 2 条封面，实际 ${covers.length} 条`);
    const dramas = covers.map((it) => it.drama).sort();
    assert.deepStrictEqual(dramas, ['另一个剧名', '遇见你，恰逢其时'].sort());
  });

  // 普通的非封面图片还是各算一条：别把「也记图片」本来的用途一起砍掉
  feed('https://a.example.com/img/thumb1.jpg', 'image/jpeg');
  feed('https://a.example.com/img/thumb2.jpg', 'image/jpeg');

  t('非封面图片不受影响，仍按文件各记一条', () => {
    const thumbs = list({ kind: 'image' }).filter((it) => !it.isCover);
    assert.strictEqual(thumbs.length, 2, `应该 2 条普通图片，实际 ${thumbs.length} 条`);
  });

  // 回归 #245 续：离开播放页回到首页/推荐瀑布流（窗口无剧名）时，绝不能把首页封面覆盖到上一部剧
  state.title = { drama: '武道破迷局，江家子弟归来', ep: 1, episode: '第1集' };
  feed(`${COVER_DIR}/wudao_real.jpg`, 'image/jpeg');
  state.title = { drama: '', ep: 0, episode: '' };
  feed(`${COVER_DIR}/home_rec_1.jpg`, 'image/jpeg');
  feed(`${COVER_DIR}/home_rec_2.jpg`, 'image/jpeg');

  t('回到首页推荐流（无剧名）不会串封面覆盖上一部剧', () => {
    state.title = { drama: '武道破迷局，江家子弟归来', ep: 1, episode: '第1集' };
    const info = state.handlers.get('sniff.cover')();
    assert.strictEqual(info.drama, '武道破迷局，江家子弟归来');
    assert.ok(info.url.includes('wudao_real.jpg'), `应保留本剧真实封面，实际 ${info.url}`);
  });

  // 历史缓存扫描（fromCacheScan）不能覆盖已实时捕获的本剧封面
  state.onCapture({
    method: 'GET',
    url: `${COVER_DIR}/old_cache_other.jpg`,
    status: 200,
    contentType: 'image/jpeg',
    contentLength: '12000',
    fromCache: true,
    fromCacheScan: true,
    headers: { referer: `https://servicewechat.com/${APPID}/129/page-frame.html`, 'user-agent': 'WeChat/7.0' }
  });

  t('读取最近缓存的历史封面不会覆盖已实时捕获的本剧封面', () => {
    const info = state.handlers.get('sniff.cover')();
    assert.ok(info.url.includes('wudao_real.jpg'), `历史缓存不应覆盖实时封面，实际 ${info.url}`);
    assert.ok(info.candidateCount >= 2, `应保留候选封面池，实际 ${info.candidateCount}`);
  });

  // 手动切换候选封面并锁定后，后续推荐封面不会再覆盖
  t('手动切换候选封面（换一张）后锁定，不被后台推荐流覆盖', () => {
    const before = state.handlers.get('sniff.cover')();
    const after = state.handlers.get('sniff.cover.cycle')({ step: 1 });
    assert.strictEqual(after.locked, true);
    assert.notStrictEqual(after.url, before.url);
    feed(`${COVER_DIR}/bg_rec_noise.jpg`, 'image/jpeg');
    const latest = state.handlers.get('sniff.cover')();
    assert.strictEqual(latest.url, after.url, '锁定后不应被后续推荐封面覆盖');
  });

  await state.handlers.get('sniff.stop')();

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 临时目录，删不掉就算了 */ }
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.log('  ✗ 测试跑不起来 — ' + (e && e.stack || e));
  process.exit(1);
});
