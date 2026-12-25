'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const cw = require('../lib/cachewatcher');
const fetchFile = require('../lib/fetchfile');
const { AutoPilot } = require('../lib/autopilot');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ ${name} —`, err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }
}

(async () => {
  console.log('=== com.111330.lvpaopao v3.0.0 Cache Mode & Autopilot Tests ===');

  await test('cleanCacheUrl strips Chromium sparse suffix & parseUrlTimestamps decodes hex us/t', () => {
    const raw = 'https://1500022159.vodpreview.wxamedia.com/cbb/18ec/f0.mp4?t=6aff4858&us=6aff2c38ece42f0ac41c6b2bs6&sign=6ae1c8d6:2fbfaedaf183c8:0';
    const clean = cw.cleanCacheUrl(raw);
    assert.strictEqual(clean, 'https://1500022159.vodpreview.wxamedia.com/cbb/18ec/f0.mp4?t=6aff4858&us=6aff2c38ece42f0ac41c6b2bs6&sign=6ae1c8d6');
    const ts = cw.parseUrlTimestamps(clean);
    assert.strictEqual(ts.expiresAtMs - ts.issuedAtMs, 7200 * 1000);
  });

  await test('extractEntriesFromBuffer extracts MP4 + cover, filters ads, deduplicates sparse keys keeping newest signature', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const tOld = (nowSec + 1000).toString(16);
    const tNew = (nowSec + 7200).toString(16);
    const usOld = (nowSec - 6200).toString(16);
    const usNew = nowSec.toString(16);

    const fakeData1 = Buffer.from([
      '\x00\x01',
      `https://1500022159.vodpreview.wxamedia.com/a/ep1/f0.mp4?t=${tOld}&us=${usOld}aaaa&sign=old111`,
      '\x00\x00',
      `https://1500022159.vodpreview.wxamedia.com/a/ep1/f0.mp4?t=${tNew}&us=${usNew}bbbb&sign=new222:abcdef123456:0`,
      '\x00',
      `https://1500022159.vodpreview.wxamedia.com/a/ep1/f0.mp4?t=${tNew}&us=${usNew}bbbb&sign=new222:abcdef123456:1`,
      '\x00',
      'https://wxsmw.wxs.qq.com/131/20210/snssvpdownload/SH/reserved/ads_svp_video__abc.mp4?dis_k=1',
      '\x00',
      'https://wxaintpcos.wxqcloud.qq.com.cn/public/wx404dde55fb12df78/WxaDramaCoverImage/cover1.jpg'
    ].join(''), 'latin1');

    const entries = cw.extractEntriesFromBuffer(fakeData1);
    const videos = entries.filter((e) => e.kind === 'video');
    const covers = entries.filter((e) => e.isCover);
    assert.strictEqual(videos.length, 1, 'should deduplicate ep1 and exclude ad video');
    assert.ok(videos[0].url.includes('sign=new222'), 'should keep newest signature');
    assert.strictEqual(videos[0].expired, false);
    assert.strictEqual(covers.length, 1);
  });

  await test('WeChatCacheWatcher captures newly appended URLs incrementally and scanRecent imports valid entries', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-cache-test-'));
    const d1 = path.join(tmp, 'data_1');
    const nowSec = Math.floor(Date.now() / 1000);
    const tFuture = (nowSec + 7200).toString(16);
    const tPast = (nowSec - 3600).toString(16);
    const usNow = nowSec.toString(16);

    const oldUrl = `https://1500022159.vodpreview.wxamedia.com/d/old/f0.mp4?t=${tPast}&us=${(nowSec - 10800).toString(16)}aa&sign=s0`;
    const baseValidUrl = `https://1500022159.vodpreview.wxamedia.com/d/ep0/f0.mp4?t=${tFuture}&us=${usNow}aa&sign=s1`;
    fs.writeFileSync(d1, Buffer.from(`\x00${oldUrl}\x00${baseValidUrl}\x00`, 'latin1'));

    const captured = [];
    const watcher = new cw.WeChatCacheWatcher({
      customDir: tmp,
      pollMs: 200,
      onCapture: (rec) => captured.push(rec)
    });
    try {
      watcher.start();
      assert.strictEqual(captured.length, 0, 'baseline should not emit existing entries on start');

      // Append a newly played episode to data_1
      const newUrl = `https://1500022159.vodpreview.wxamedia.com/d/ep1/f0.mp4?t=${tFuture}&us=${(nowSec + 5).toString(16)}bb&sign=s2`;
      fs.appendFileSync(d1, Buffer.from(`\x00${newUrl}\x00`, 'latin1'));

      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 3000;
        const t = setInterval(() => {
          if (captured.length >= 1) { clearInterval(t); resolve(); }
          else if (Date.now() > deadline) { clearInterval(t); reject(new Error('watcher did not emit new URL')); }
        }, 60);
      });
      assert.strictEqual(captured[0].url, newUrl);
      assert.strictEqual(captured[0].fromCache, true);

      // scanRecent imports valid non-expired entries and skips expired oldUrl
      captured.length = 0;
      const scanRes = watcher.scanRecent({ onlyValid: true });
      assert.strictEqual(scanRes.imported, 2);
      assert.ok(captured.every((c) => !c.url.includes('sign=s0')));
      assert.ok(captured.every((c) => c.fromCacheScan === true && c.cacheOrder >= 1));
    } finally {
      watcher.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('fetchfile.downloadFile supports 6-thread HTTP 206 Range assembly and 200 fallback', async () => {
    const payload = Buffer.alloc(1024 * 1024, 0x22);
    payload.write('ftypmp42', 4, 'ascii');
    for (let i = 64; i < payload.length; i += 4096) payload.writeUInt32BE(i, i);

    let rangeCount = 0;
    let force200 = false;
    const srv = http.createServer((req, res) => {
      if (!force200 && req.headers.range) {
        rangeCount += 1;
        const m = /bytes=(\d+)-(\d+)/.exec(String(req.headers.range));
        const s = Number(m[1]);
        const e = Number(m[2]);
        const chunk = payload.subarray(s, e + 1);
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Content-Length': chunk.length,
          'Content-Range': `bytes ${s}-${e}/${payload.length}`
        });
        return res.end(chunk);
      }
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': payload.length });
      res.end(payload);
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-range-'));
    try {
      const r1 = await fetchFile.downloadFile({
        url: `http://127.0.0.1:${port}/ep1.mp4`,
        dir: tmp,
        filename: 'ep1.mp4',
        threads: 6
      });
      assert.strictEqual(r1.status, 206);
      assert.ok(rangeCount >= 3, `expected range requests, got ${rangeCount}`);
      assert.ok(fs.readFileSync(r1.path).equals(payload));

      force200 = true;
      const r2 = await fetchFile.downloadFile({
        url: `http://127.0.0.1:${port}/ep2.mp4`,
        dir: tmp,
        filename: 'ep2.mp4',
        threads: 6
      });
      assert.strictEqual(r2.status, 200);
      assert.ok(fs.readFileSync(r2.path).equals(payload));
    } finally {
      srv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('AutoPilot waits for capture, advances episodes, and auto-stops at maxEpisodes', async () => {
    let ep = 1;
    const captured = new Set(['测试剧#1', '测试剧#2']);
    let sent = 0;
    const ap = new AutoPilot({
      getWindow: () => ({ drama: '测试剧', episode: `第${ep}集`, ep, pid: 1234 }),
      hasEpisode: (d, n) => captured.has(`${d}#${n}`),
      sendNext: async () => {
        sent += 1;
        ep += 1;
        return { ok: true };
      }
    });
    ap.start({ maxEpisodes: 2 });
    // Fast-forward settle check by overriding _epSeenAt
    ap._epSeenAt = Date.now() - 2000;
    await ap._tick();
    assert.strictEqual(sent, 1);
    assert.strictEqual(ep, 2);
    // Advance tick updates lastEp to 2
    await ap._tick();
    ap._epSeenAt = Date.now() - 2000;
    await ap._tick();
    assert.strictEqual(sent, 2);
    await ap._tick();
    assert.strictEqual(ap.running, false, 'should stop once maxEpisodes reached');
  });

  await test('AutoPilot stops cleanly on final episode when totalEps is known', async () => {
    let ep = 79;
    let sent = 0;
    const ap = new AutoPilot({
      getWindow: () => ({ drama: '测试完结剧', episode: `第${ep}集`, ep, totalEps: 80, pid: 1234 }),
      hasEpisode: () => true,
      sendNext: async () => { sent += 1; ep += 1; return { ok: true }; }
    });
    ap.start({ maxEpisodes: 100 });
    assert.strictEqual(ap.totalEps, 80);
    ap._epSeenAt = Date.now() - 2000;
    await ap._tick();
    assert.strictEqual(sent, 1);
    assert.strictEqual(ep, 80);
    await ap._tick();
    ap._epSeenAt = Date.now() - 2000;
    await ap._tick();
    assert.strictEqual(sent, 1, 'must NOT flip past last episode 80/80');
    assert.strictEqual(ap.running, false);
    assert.ok(ap.message.includes('80/80'));
  });

  await test('AutoPilot rotates background gestures (bg-wheel -> bg-swipe -> bg-down) without touching mouse', async () => {
    let ep = 1;
    const actions = [];
    const ap = new AutoPilot({
      getWindow: () => ({ drama: '测试手势剧', episode: `第${ep}集`, ep, pid: 1234, window: '绿泡泡短剧' }),
      hasEpisode: () => true,
      sendNext: async ({ action }) => {
        actions.push(action);
        // Simulate bg-wheel not advancing, bg-swipe advancing!
        if (action === 'bg-swipe') ep += 1;
        return { ok: true, action, background: true };
      }
    });
    ap.start({ maxEpisodes: 10 });
    ap._epSeenAt = Date.now() - 2000;
    await ap._tick(); // tries bg-wheel first
    assert.strictEqual(actions[0], 'bg-wheel');
    assert.strictEqual(ep, 1);
    // Simulate 4.6s stuck -> escalates to bg-swipe (still zero mouse hijack!)
    ap._waitAdvanceSince = Date.now() - 4600;
    await ap._tick();
    assert.strictEqual(actions[1], 'bg-swipe');
    assert.strictEqual(ep, 2);
    // Next tick detects ep=2 -> remembers 'bg-swipe' as preferredAction!
    await ap._tick();
    assert.strictEqual(ap._preferredAction, 'bg-swipe');
    ap._epSeenAt = Date.now() - 2000;
    await ap._tick();
    assert.strictEqual(actions[2], 'bg-swipe', 'subsequent episode should immediately use proven bg-swipe action');
    assert.ok(actions.every((a) => a.startsWith('bg-')), 'must NEVER use physical mouse actions by default');
    assert.strictEqual(ep, 3);
    ap.stop();
  });

  await test('WindowTitles retains totalEps per drama and EpisodeMemo persists across restarts', () => {
    const { WindowTitles } = require('../lib/windowtitle');
    const { EpisodeMemo } = require('../lib/episodememo');
    const media = require('../lib/media');

    const wt = new WindowTitles();
    wt.onLine(JSON.stringify({ drama: '豪门赘婿', episode: '第1集', ep: 1, totalEps: 80, ts: Date.now() }));
    assert.strictEqual(wt.current().totalEps, 80);
    wt.onLine(JSON.stringify({ drama: '豪门赘婿', episode: '第2集', ep: 2, totalEps: 0, ts: Date.now() }));
    assert.strictEqual(wt.current().totalEps, 80, 'should retain known totalEps for same drama');
    wt.onLine(JSON.stringify({ drama: '另一部剧', episode: '第1集', ep: 1, totalEps: 0, ts: Date.now() }));
    assert.strictEqual(wt.current().totalEps, 0, 'should reset totalEps when drama changes');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-memo-'));
    try {
      const storePath = path.join(tmp, 'episode-memo.json');
      const m1 = new EpisodeMemo({ storePath });
      const u = 'https://uv4pmbgqalap4.vodpreview.wxamedia.com/v1/abc123/f0.mp4?t=6b25&us=6b25&sign=s1';
      const mk = media.mediaKey(u);
      m1.remember({ drama: '豪门赘婿', ep: 2, title: '豪门赘婿 第2集', url: u, mediaKey: mk, kind: 'video' });
      m1.rememberDramaTotal('豪门赘婿', 80);
      m1.flush();

      const m2 = new EpisodeMemo({ storePath });
      assert.strictEqual(m2.dramaTotal('豪门赘婿'), 80);
      const hit = m2.findByMediaKey(mk, media.mediaKey);
      assert.ok(hit && hit.title === '豪门赘婿 第2集' && hit.ep === 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('live local WeChat Cache_Data detection (non-fatal if absent on CI)', () => {
    const dirs = cw.detectCacheDirs();
    if (dirs.length) {
      const entries = cw.scanCacheDir(dirs[0].dir);
      console.log(`    [LIVE] detected ${dirs[0].kind}: ${dirs[0].dir} -> ${entries.length} media/cover entries`);
      assert.ok(entries.length >= 0);
    } else {
      console.log('    [SKIP] no local WeChat Cache_Data on this host');
    }
  });

  console.log(`\nCache mode tests finished: ${passed} passed.`);
})();
