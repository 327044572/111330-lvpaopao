'use strict';

/**
 * 绿泡泡下载器单测：只测 lib/wechat.js 的纯逻辑和一次真实的临时目录往返。
 * 运行：node test/unit.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const w = require('../lib/wechat');
const naming = require('../lib/naming');
const { EpisodeIndex } = require('../lib/episodeindex');
const { EpisodeMemo } = require('../lib/episodememo');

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
async function ta(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  ✓ ' + name);
  } catch (e) {
    failed += 1;
    console.log('  ✗ ' + name + ' — ' + (e && e.message));
  }
}

function xor(buf, key) {
  const out = Buffer.allocUnsafe(buf.length);
  for (let i = 0; i < buf.length; i += 1) out[i] = buf[i] ^ key;
  return out;
}

function mkFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lvpaopao-'));
  const base = path.join(root, 'FileStorage');
  const imgDir = path.join(base, 'Image', '2024-05');
  const vidDir = path.join(base, 'Video', '2024-05');
  const fileDir = path.join(base, 'File', '2024-05');
  const cacheDir = path.join(base, 'Cache', '2024-05');
  for (const d of [imgDir, vidDir, fileDir, cacheDir]) fs.mkdirSync(d, { recursive: true });

  // 一张「jpg」：明文是 FF D8 FF E0 开头，用单字节异或加密成 .dat
  const plain = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(200, 7)]);
  fs.writeFileSync(path.join(imgDir, 'aaa.dat'), xor(plain, 0x5a));
  fs.writeFileSync(path.join(vidDir, 'bbb.mp4'), Buffer.alloc(1024, 1));
  fs.writeFileSync(path.join(fileDir, 'doc.txt'), 'hello');
  fs.writeFileSync(path.join(cacheDir, 'junk.tmp'), 'x');
  return { root, plain };
}

(async () => {
  console.log('lib/wechat.js');

  t('识别微信 3.x / 4.x 目录', () => {
    assert.strictEqual(w.detectLayout('D:\\Documents\\WeChat Files').kind, 'v3');
    assert.strictEqual(w.detectLayout('D:\\Documents\\xwechat_files').kind, 'v4');
    assert.strictEqual(w.detectLayout('D:\\other').kind, 'unknown');
  });

  t('按目录和扩展名判断类型', () => {
    assert.strictEqual(w.guessType('FileStorage\\Image\\2024-05\\a.dat', '.dat'), 'image');
    assert.strictEqual(w.guessType('FileStorage\\Video\\2024-05\\a.mp4', '.mp4'), 'video');
    assert.strictEqual(w.guessType('FileStorage\\File\\2024-05\\a.docx', '.docx'), 'file');
    assert.strictEqual(w.guessType('msg\\attach\\abc\\2024-05\\Img\\a.dat', '.dat'), 'image');
  });

  t('从路径取会话标识与月份', () => {
    assert.strictEqual(w.chatKeyOf('FileStorage\\MsgAttach\\deadbeef\\Image\\2024-05\\a.dat'), 'deadbeef');
    assert.strictEqual(w.chatKeyOf('msg\\attach\\cafebabe\\2024-05\\Vid\\b.mp4'), 'cafebabe');
    assert.strictEqual(w.chatKeyOf('FileStorage\\File\\2024-05\\a.txt'), '');
    assert.strictEqual(w.monthOf('msg\\attach\\x\\2024-11\\File\\a.txt'), '2024-11');
    assert.strictEqual(w.monthOf('FileStorage\\File\\a.txt'), '');
  });

  t('文件名清洗：去掉非法字符和开头的点', () => {
    assert.strictEqual(w.safeName('a/b:c*d?.txt'), 'a_b_c_d_.txt');
    assert.strictEqual(w.safeName('...hidden'), 'hidden');
    assert.strictEqual(w.safeName(''), 'file');
  });

  t('.dat 单字节异或还原', () => {
    const plain = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 3)]);
    const enc = xor(plain, 0x33);
    const got = w.decodeDat(enc);
    assert.ok(got, '应该识别出来');
    assert.strictEqual(got.ext, '.jpg');
    assert.ok(got.buffer.equals(plain));
  });

  t('认不出来的 .dat 返回 null（原样导出）', () => {
    assert.strictEqual(w.decodeDat(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])), null);
  });

  t('同名文件自动加序号', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-unique-'));
    fs.writeFileSync(path.join(dir, 'a.txt'), '1');
    fs.writeFileSync(path.join(dir, 'a (1).txt'), '2');
    assert.strictEqual(path.basename(w.uniquePath(dir, 'a.txt')), 'a (2).txt');
  });

  const { root, plain } = mkFixture();

  await ta('扫描：过滤缓存目录，三种类型都识别', async () => {
    const res = await w.scanDir({ root });
    assert.strictEqual(res.items.length, 3, JSON.stringify(res.items.map((i) => i.rel)));
    const types = res.items.map((i) => i.type).sort();
    assert.deepStrictEqual(types, ['file', 'image', 'video']);
  });

  await ta('筛选：按类型和关键词', async () => {
    const res = await w.scanDir({ root });
    assert.strictEqual(w.filterItems(res.items, { type: 'image' }).length, 1);
    assert.strictEqual(w.filterItems(res.items, { q: 'doc' }).length, 1);
    assert.strictEqual(w.filterItems(res.items, { month: '2024-05' }).length, 3);
    assert.strictEqual(w.filterItems(res.items, { month: '2023-01' }).length, 0);
  });

  await ta('导出：.dat 还原成 jpg，保留目录结构，缓存不进结果', async () => {
    const res = await w.scanDir({ root });
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-out-'));
    const out = await w.exportItems({ items: res.items, destDir: dest, keepFolder: true });
    assert.strictEqual(out.copied, 3, JSON.stringify(out));
    assert.strictEqual(out.skipped, 0);
    const jpg = path.join(dest, 'FileStorage', 'Image', '2024-05', 'aaa.jpg');
    assert.ok(fs.existsSync(jpg), '应该还原出 aaa.jpg');
    assert.ok(fs.readFileSync(jpg).equals(plain), '还原内容应与原图一致');
    assert.ok(fs.existsSync(path.join(dest, 'FileStorage', 'Video', '2024-05', 'bbb.mp4')));
    assert.ok(fs.existsSync(path.join(dest, 'FileStorage', 'File', '2024-05', 'doc.txt')));
    assert.ok(!fs.existsSync(path.join(dest, 'FileStorage', 'Cache')), '缓存目录不该被导出');
  });

  await ta('导出：平铺 + 同内容去重', async () => {
    const res = await w.scanDir({ root });
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-flat-'));
    // 两个路径但内容相同：复制一份视频，内容一致
    const dup = Object.assign({}, res.items[0]);
    const items = res.items.concat([Object.assign({}, dup, { id: dup.id + '#2', rel: dup.rel + '.copy' })]);
    const out = await w.exportItems({ items, destDir: dest, keepFolder: false });
    assert.strictEqual(out.copied + out.skipped, items.length);
    assert.ok(out.skipped >= 1, '重复内容应该被跳过');
    const names = fs.readdirSync(dest);
    assert.ok(!names.some((n) => n.endsWith('.zcpart')), '不该留下临时文件');
  });

  await ta('导出：没有文件时报错', async () => {
    await assert.rejects(() => w.exportItems({ items: [], destDir: os.tmpdir() }), /没有选中/);
  });

  // ---------------- 短剧嗅探：媒体规则 ----------------

  console.log('\nlib/media.js');
  const media = require('../lib/media');

  t('按响应头和扩展名识别媒体', () => {
    assert.strictEqual(media.classify({ url: 'https://a.com/x', contentType: 'video/mp4' }).kind, 'video');
    assert.strictEqual(media.classify({ url: 'https://a.com/x.mp4' }).kind, 'video');
    assert.strictEqual(media.classify({ url: 'https://a.com/x.m3u8' }).kind, 'hls');
    assert.strictEqual(media.classify({ url: 'https://a.com/x', contentType: 'application/vnd.apple.mpegurl' }).kind, 'hls');
    assert.strictEqual(media.classify({ url: 'https://a.com/x.m4a' }).kind, 'audio');
    assert.strictEqual(media.classify({ url: 'https://a.com/x.jpg' }).kind, 'image');
  });

  t('分段和无关请求不进列表', () => {
    assert.strictEqual(media.classify({ url: 'https://a.com/seg1.ts' }), null);
    assert.strictEqual(media.classify({ url: 'https://a.com/seg1.m4s' }), null);
    assert.strictEqual(media.classify({ url: 'https://a.com/api/list', contentType: 'application/json' }), null);
    assert.strictEqual(media.classify({ url: 'https://a.com/dl', contentType: 'application/octet-stream', contentLength: '2048' }), null);
  });

  t('无扩展名的二进制大文件按视频处理', () => {
    const hit = media.classify({ url: 'https://a.com/dl?id=9', contentType: 'application/octet-stream', contentLength: String(3 * 1024 * 1024) });
    assert.strictEqual(hit.kind, 'video');
  });

  t('媒体身份：同一个文件换了时效签名还是同一个', () => {
    const a = media.mediaKey('https://cdn.x.com/a/b/bf3147c3/v.f1.mp4?t=6b1047cd&us=6b102bad&sign=b445f0');
    const b = media.mediaKey('https://cdn.x.com/a/b/bf3147c3/v.f1.mp4?t=6b104845&us=6b102c25&sign=159529');
    assert.strictEqual(a, b);
    assert.strictEqual(a, 'cdn.x.com/a/b/bf3147c3/v.f1.mp4');
    // 不同文件不能并成一条
    assert.notStrictEqual(a, media.mediaKey('https://cdn.x.com/a/b/9e75fd28/v.f1.mp4?t=1&us=2&sign=3'));
    // 带了清晰度、分段号这类参数：保留原地址，不合并
    assert.strictEqual(
      media.mediaKey('https://cdn.x.com/v.mp4?quality=hd&t=1'),
      'https://cdn.x.com/v.mp4?quality=hd&t=1'
    );
  });

  t('文件名：去非法字符、按类型补扩展名', () => {
    assert.strictEqual(media.guessName({ url: 'https://a.com/a/b%E7%9A%84.mp4', kind: 'video' }), 'b的.mp4');
    assert.ok(media.guessName({ url: 'https://a.com/play?id=3', kind: 'hls' }).endsWith('.mp4'));
    assert.ok(!/[:*?"<>|]/.test(media.guessName({ url: 'https://a.com/a:b*c.mp4', kind: 'video' })));
  });

  t('从 Referer 认出是哪个小程序发的请求', () => {
    assert.strictEqual(
      media.appidFromReferer('https://servicewechat.com/wx404dde55fb12df78/114/page-frame.html'),
      'wx404dde55fb12df78'
    );
    assert.strictEqual(
      media.appidFromReferer('https://servicewechat.com/WX404DDE55FB12DF78/1/page-frame.html'),
      'wx404dde55fb12df78'
    );
    assert.strictEqual(media.appidFromReferer('https://chong.qq.com/x'), '');
    assert.strictEqual(media.appidFromReferer(undefined), '');
  });

  t('封面：认得出短剧封面，不把普通图片当封面（#245）', () => {
    const cover = 'https://wxaintpcos.wxqcloud.qq.com.cn/public/wx95b3cd2f969f4fbd/WxaDramaCoverImage/c51978c7184f7654f6a2b57ad74839e6.jpg';
    assert.strictEqual(media.isCoverImage(cover), true);
    assert.strictEqual(media.isCoverImage(`${cover}?t=1&sign=x`), true);
    assert.strictEqual(media.isCoverImage('https://wxaintpcos.wxqcloud.qq.com.cn/public/wx95b3cd2f969f4fbd/WxaDramaCoverImage/c519.jpg'), true);
    assert.strictEqual(media.isCoverImage('https://a.com/img/abc.jpg'), false);
    assert.strictEqual(media.isCoverImage('https://a.com/x/f0.mp4'), false);
    assert.strictEqual(media.isCoverImage(''), false);
  });

  t('封面按剧合并：同一部剧每集一张封面也只算一条（#245）', () => {
    // 反馈日志里同一部剧连播 8 集，出现过 8 张 hash 不同的封面
    const urls = ['3a775e84', 'ba391e29', 'c42b8d75', '0769d572', 'ab4458ee', '1285c7ee']
      .map((hash) => `https://wxaintpcos.wxqcloud.qq.com.cn/public/wxed914341764e2785/WxaDramaCoverImage/${hash}.jpg`);
    const drama = '遇见你，恰逢其时';
    // 按文件认会是好几条（列表被封面刷满），按剧认只有一条
    assert.strictEqual(new Set(urls.map((u) => media.mediaKey(u))).size, urls.length);
    assert.strictEqual(new Set(urls.map(() => media.coverKeyOf(drama))).size, 1);
    // 换了剧就另算一条；剧名两边的空格不算换剧
    assert.notStrictEqual(media.coverKeyOf(drama), media.coverKeyOf('另一部剧'));
    assert.strictEqual(media.coverKeyOf(` ${drama} `), media.coverKeyOf(drama));
    assert.strictEqual(media.coverKeyOf(''), 'cover|');
  });

  t('绑定：认分享文字 / AppID / 页面地址', () => {
    const share = media.parseBinding('#小程序://绿泡泡短剧/74tyEoh5HQfz3ct');
    assert.strictEqual(share.appid, 'wx404dde55fb12df78');
    assert.strictEqual(share.name, '绿泡泡短剧');
    assert.strictEqual(share.token, '74tyEoh5HQfz3ct');

    assert.strictEqual(media.parseBinding('wx404dde55fb12df78').name, '绿泡泡短剧');
    assert.strictEqual(
      media.parseBinding('https://servicewechat.com/wx404dde55fb12df78/3/page-frame.html').appid,
      'wx404dde55fb12df78'
    );

    // 不认识的小程序：名字留着，AppID 空着，等抓包再认
    const other = media.parseBinding('#小程序://某某短剧/abc123');
    assert.strictEqual(other.appid, '');
    assert.strictEqual(other.name, '某某短剧');

    assert.strictEqual(media.parseBinding('随便一段话'), null);
    assert.strictEqual(media.parseBinding(''), null);
  });

  t('已知小程序的名字和域名', () => {
    assert.strictEqual(media.appNameOf('wx404dde55fb12df78'), '绿泡泡短剧');
    assert.deepStrictEqual(media.presetOf('wx404dde55fb12df78').hosts, ['chong.qq.com', 'playlet.qq.com']);
    assert.strictEqual(media.appNameOf('wx0000000000000000'), '');
    assert.strictEqual(media.presetOf(''), null);
  });

  // ---------------- 证书 ----------------

  console.log('\nlib/cert.js');
  const crypto = require('crypto');
  const tls = require('tls');
  const net = require('net');
  const http = require('http');
  const https = require('https');
  const { CertAuthority } = require('../lib/cert');
  const titlesForTest = require('../lib/titles');

  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-cert-'));
  const ca = new CertAuthority({ dir: certDir }).load();

  t('CA 自签并能给域名签证书', () => {
    assert.ok(fs.existsSync(ca.certPath), 'CA 证书应落盘');
    assert.ok(fs.existsSync(ca.keyPath), 'CA 私钥应落盘');
    const caCert = new crypto.X509Certificate(ca.certPem);
    assert.ok(caCert.ca, 'CA 证书应带 CA:TRUE');
    const leaf = ca.certForHost('example.com');
    const leafCert = new crypto.X509Certificate(leaf.certOnly);
    assert.ok(leafCert.checkIssued(caCert), 'issuer 应与 CA subject 一致');
    assert.strictEqual(leafCert.verify(caCert.publicKey), true, '签名应能被 CA 验证');
    assert.ok(String(leafCert.subjectAltName).includes('example.com'));
    assert.strictEqual(leafCert.ca, false);
  });

  t('重新加载后仍是同一张 CA', () => {
    const again = new CertAuthority({ dir: certDir }).load();
    assert.strictEqual(again.fingerprint, ca.fingerprint);
    const leaf = again.certForHost('example.com');
    const leafCert = new crypto.X509Certificate(leaf.certOnly);
    assert.strictEqual(leafCert.verify(new crypto.X509Certificate(again.certPem).publicKey), true);
  });

  t('同一域名重复签发走缓存', () => {
    const a = ca.certForHost('cache.test');
    const b = ca.certForHost('CACHE.test');
    assert.strictEqual(a, b);
  });

  // ---------------- 代理 ----------------

  console.log('\nlib/proxy.js');
  const { SniffProxy } = require('../lib/proxy');

  const listen = (server, host) => new Promise((resolve) => {
    server.listen(0, host || '127.0.0.1', () => resolve(server.address().port));
  });

  await ta('HTTP：按绝对地址转发，并记录到回调', async () => {
    const captured = [];
    const proxy = new SniffProxy({ cert: ca, onCapture: (r) => captured.push(r) });
    const info = await proxy.start({ host: '127.0.0.1', port: 0 });
    const target = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': '4' });
      res.end('abcd');
    });
    const tport = await listen(target);
    try {
      const body = await new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1',
          port: info.port,
          method: 'GET',
          path: `http://127.0.0.1:${tport}/a.mp4`,
          headers: { host: `127.0.0.1:${tport}`, referer: 'https://chong.qq.com/' }
        }, (res) => {
          const chunks = [];
          res.on('data', (d) => chunks.push(d));
          res.on('end', () => resolve(Buffer.concat(chunks).toString()));
        });
        req.on('error', reject);
        req.end();
      });
      assert.strictEqual(body, 'abcd');
      assert.strictEqual(captured.length, 1);
      assert.ok(captured[0].url.endsWith('/a.mp4'));
      assert.strictEqual(captured[0].contentType, 'video/mp4');
      assert.ok(captured[0].headers.referer.includes('chong.qq.com'));
    } finally {
      proxy.stop();
      target.close();
    }
  });

  /** 通过代理做一次 HTTPS 请求：CONNECT 之后自己接管 TLS */
  function httpsViaProxy(proxyPort, host, port, path, caPem) {
    return new Promise((resolve, reject) => {
      const socket = net.connect(proxyPort, '127.0.0.1', () => {
        socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
      });
      let head = Buffer.alloc(0);
      const onData = (buf) => {
        head = Buffer.concat([head, buf]);
        const end = head.indexOf('\r\n\r\n');
        if (end < 0) return;
        socket.removeListener('data', onData);
        const status = head.subarray(0, end).toString();
        if (!/ 200 /.test(status)) {
          reject(new Error(`CONNECT 失败：${status}`));
          return;
        }
        const rest = head.subarray(end + 4);
        if (rest.length) socket.unshift(rest);
        const secure = tls.connect({ socket, servername: host, ca: caPem }, () => {
          secure.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
        });
        const chunks = [];
        secure.on('data', (d) => chunks.push(d));
        secure.on('end', () => resolve(Buffer.concat(chunks).toString()));
        secure.on('error', reject);
      };
      socket.on('data', onData);
      socket.on('error', reject);
    });
  }

  await ta('HTTPS：中间人接管后能抓到 m3u8', async () => {
    const captured = [];
    const proxy = new SniffProxy({ cert: ca, onCapture: (r) => captured.push(r) });
    const info = await proxy.start({ host: '127.0.0.1', port: 0 });
    const leaf = ca.certForHost('localhost');
    const target = https.createServer({ key: leaf.key, cert: leaf.cert }, (req, res) => {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-ENDLIST\n');
    });
    const tport = await listen(target);
    try {
      const text = await httpsViaProxy(info.port, 'localhost', tport, '/v/play.m3u8', ca.certPem);
      assert.ok(text.includes('#EXTM3U'), '应拿到真实响应');
      const hit = captured.find((c) => c.url.includes('/v/play.m3u8'));
      assert.ok(hit, '应收录到 m3u8 地址');
      assert.strictEqual(hit.contentType, 'application/vnd.apple.mpegurl');
    } finally {
      proxy.stop();
      target.close();
    }
  });

  await ta('接口 JSON：正文能拿到给标题用，转发不受影响', async () => {
    const bodies = [];
    const proxy = new SniffProxy({ cert: ca, onJson: (m) => bodies.push(m) });
    const info = await proxy.start({ host: '127.0.0.1', port: 0 });
    const leaf = ca.certForHost('localhost');
    const payload = JSON.stringify({ data: { drama_name: '测剧', title: '第1集', play_url: 'https://a.com/f0.mp4?t=1' } });
    const target = https.createServer({ key: leaf.key, cert: leaf.cert }, (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(payload)) });
      res.end(payload);
    });
    const tport = await listen(target);
    try {
      const text = await httpsViaProxy(info.port, 'localhost', tport, '/api/ep', ca.certPem);
      assert.ok(text.includes('drama_name'), '客户端仍要收到完整正文');
      assert.strictEqual(bodies.length, 1);
      assert.ok(bodies[0].body.includes('play_url'));
      const pairs = titlesForTest.extractTitles(bodies[0].body);
      assert.strictEqual(pairs[0].title, '测剧 第1集');
    } finally {
      proxy.stop();
      target.close();
    }
  });

  await ta('接口 JSON：gzip + text/plain 也能读出标题', async () => {
    const bodies = [];
    const proxy = new SniffProxy({ cert: ca, onJson: (m) => bodies.push(m) });
    const info = await proxy.start({ host: '127.0.0.1', port: 0 });
    const leaf = ca.certForHost('localhost');
    const payload = JSON.stringify({ data: { drama_name: '压缩剧', list: [{ episode: 2, play_url: 'https://a.com/f0.mp4?t=2' }] } });
    const gz = zlib.gzipSync(Buffer.from(payload));
    const target = https.createServer({ key: leaf.key, cert: leaf.cert }, (req, res) => {
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-encoding': 'gzip',
        'content-length': String(gz.length)
      });
      res.end(gz);
    });
    const tport = await listen(target);
    try {
      const text = await httpsViaProxy(info.port, 'localhost', tport, '/api/play', ca.certPem);
      assert.ok(/content-encoding:\s*gzip/i.test(text), '客户端仍要收到压缩正文');
      assert.ok(!text.includes('压缩剧'), '转发时不能替客户端解压');
      assert.strictEqual(bodies.length, 1);
      const pairs = titlesForTest.extractTitles(bodies[0].body);
      assert.strictEqual(pairs[0].title, '压缩剧 第2集');
    } finally {
      proxy.stop();
      target.close();
    }
  });

  await ta('HTTPS：不在名单里的域名原样透传', async () => {
    let seen = 0;
    const proxy = new SniffProxy({
      cert: ca,
      shouldMitm: () => false,
      onCapture: () => { seen += 1; }
    });
    const info = await proxy.start({ host: '127.0.0.1', port: 0 });
    const leaf = ca.certForHost('localhost');
    const target = https.createServer({ key: leaf.key, cert: leaf.cert }, (req, res) => {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.end('pass');
    });
    const tport = await listen(target);
    try {
      const text = await httpsViaProxy(info.port, 'localhost', tport, '/raw.mp4', ca.certPem);
      assert.ok(text.includes('pass'));
      assert.strictEqual(seen, 0, '透传的连接不该被记录');
    } finally {
      proxy.stop();
      target.close();
    }
  });

  await ta('握手失败会回调，方便把该域名拉黑', async () => {
    const failed = [];
    const proxy = new SniffProxy({ cert: ca, onTlsError: (host) => failed.push(host) });
    const info = await proxy.start({ host: '127.0.0.1', port: 0 });
    const target = net.createServer((sock) => {
      // 假装是 TLS，其实回垃圾字节
      sock.once('data', () => {
        sock.end(Buffer.from('not tls at all'));
      });
    });
    const tport = await listen(target);
    try {
      const socket = net.connect(info.port, '127.0.0.1', () => {
        socket.write(`CONNECT pinned.test:${tport} HTTP/1.1\r\nHost: pinned.test\r\n\r\n`);
      });
      socket.on('data', () => {
        if (!socket.__sent) {
          socket.__sent = true;
          socket.write('-----BEGIN TLS-----\r\n');
        }
      });
      socket.on('error', () => {});
      await new Promise((r) => setTimeout(r, 600));
      assert.deepStrictEqual(failed, ['pinned.test']);
    } finally {
      proxy.stop();
      target.close();
    }
  });

  // ---------------- HLS ----------------

  console.log('\nlib/hls.js');
  const hls = require('../lib/hls');

  t('解析主播放列表和分片', () => {
    const master = hls.parsePlaylist([
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
      'low/index.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720',
      'high/index.m3u8'
    ].join('\n'), 'https://cdn.test/v/master.m3u8');
    assert.strictEqual(master.master, true);
    assert.strictEqual(master.variants.length, 2);
    assert.strictEqual(hls.pickVariant(master.variants).resolution, '1280x720');
    assert.strictEqual(master.variants[1].url, 'https://cdn.test/v/high/index.m3u8');

    const mediaList = hls.parsePlaylist([
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:6',
      '#EXT-X-MEDIA-SEQUENCE:10',
      '#EXT-X-KEY:METHOD=AES-128,URI="/key?id=1",IV=0x000102030405060708090a0b0c0d0e0f',
      '#EXTINF:5.5,',
      'seg1.ts',
      '#EXTINF:6,',
      'https://cdn2.test/seg2.ts',
      '#EXT-X-ENDLIST'
    ].join('\n'), 'https://cdn.test/v/media.m3u8');
    assert.strictEqual(mediaList.master, false);
    assert.strictEqual(mediaList.segments.length, 2);
    assert.strictEqual(mediaList.segments[0].url, 'https://cdn.test/v/seg1.ts');
    assert.strictEqual(mediaList.segments[0].sequence, 10);
    assert.strictEqual(mediaList.segments[0].key.uri, 'https://cdn.test/key?id=1');
    assert.strictEqual(mediaList.segments[1].sequence, 11);
    assert.strictEqual(mediaList.endList, true);
  });

  t('输出扩展名：TS 分片给 .ts，fMP4 给 .mp4', () => {
    const ts = hls.parsePlaylist('#EXTM3U\n#EXTINF:2,\na.ts\n', 'https://x/a.m3u8');
    assert.strictEqual(hls.outputExtension(ts), '.ts');
    const fmp4 = hls.parsePlaylist('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2,\na.m4s\n', 'https://x/a.m3u8');
    assert.strictEqual(hls.outputExtension(fmp4), '.mp4');
  });

  await ta('下载：挑最高清晰度、AES-128 解密、按序拼成一个文件', async () => {
    const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const iv = Buffer.from('0f0e0d0c0b0a09080706050403020100', 'hex');
    const plain = [Buffer.from('SEG-1-'), Buffer.from('SEG-2-'), Buffer.from('SEG-3')];
    const encrypt = (buf) => {
      const c = crypto.createCipheriv('aes-128-cbc', key, iv);
      return Buffer.concat([c.update(buf), c.final()]);
    };
    const server = http.createServer((req, res) => {
      const pathname = req.url.split('?')[0];
      if (pathname === '/master.m3u8') {
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=900\nhigh.m3u8\n');
        return;
      }
      if (pathname === '/high.m3u8' || pathname === '/low.m3u8') {
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        res.end([
          '#EXTM3U',
          '#EXT-X-TARGETDURATION:2',
          '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x0f0e0d0c0b0a09080706050403020100',
          '#EXTINF:2,',
          's1.ts',
          '#EXTINF:2,',
          's2.ts',
          '#EXTINF:2,',
          's3.ts',
          '#EXT-X-ENDLIST'
        ].join('\n'));
        return;
      }
      if (pathname === '/key.bin') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(key);
        return;
      }
      const m = pathname.match(/^\/s(\d)\.ts$/);
      if (m) {
        res.writeHead(200, { 'content-type': 'video/mp2t' });
        res.end(encrypt(plain[Number(m[1]) - 1]));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const port = await listen(server);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-hls-'));
    try {
      const out = await hls.downloadHls({
        url: `http://127.0.0.1:${port}/master.m3u8`,
        dir,
        filename: '第1集'
      });
      assert.strictEqual(out.segments, 3);
      assert.strictEqual(path.extname(out.path), '.ts');
      const got = fs.readFileSync(out.path);
      assert.ok(got.equals(Buffer.concat(plain)), '分片应解密后按序拼接');
      assert.ok(!fs.existsSync(`${out.path}.part`), '不该留下临时文件');
    } finally {
      server.close();
    }
  });

  await ta('下载：fMP4 先写初始化段，合成 .mp4', async () => {
    const init = Buffer.from('INIT-');
    const segs = [Buffer.from('A-'), Buffer.from('B')];
    const server = http.createServer((req, res) => {
      const pathname = req.url.split('?')[0];
      if (pathname === '/a.m3u8') {
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        res.end('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2,\n1.m4s\n#EXTINF:2,\n2.m4s\n#EXT-X-ENDLIST\n');
        return;
      }
      if (pathname === '/init.mp4') {
        res.writeHead(200);
        res.end(init);
        return;
      }
      const m = pathname.match(/^\/(\d)\.m4s$/);
      if (m) {
        res.writeHead(200);
        res.end(segs[Number(m[1]) - 1]);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const port = await listen(server);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-hls4-'));
    try {
      const out = await hls.downloadHls({ url: `http://127.0.0.1:${port}/a.m3u8`, dir, filename: 'ep' });
      assert.strictEqual(path.extname(out.path), '.mp4');
      assert.ok(fs.readFileSync(out.path).equals(Buffer.concat([init].concat(segs))));
    } finally {
      server.close();
    }
  });

  // ---------------- 整文件直下 ----------------

  console.log('\nlib/fetchfile.js');
  const fetchFile = require('../lib/fetchfile');

  await ta('整文件下载：写完整、进度有回调', async () => {
    const payload = Buffer.alloc(8192, 7);
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(payload.length) });
      res.end(payload);
    });
    const port = await listen(server);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-ff-'));
    let started = null;
    try {
      const out = await fetchFile.downloadFile({
        url: `http://127.0.0.1:${port}/f0.mp4`,
        dir,
        filename: 'ep1.mp4',
        onStart: (info) => { started = info; }
      });
      assert.strictEqual(out.bytes, payload.length);
      assert.ok(fs.readFileSync(out.path).equals(payload));
      assert.strictEqual(started.status, 200);
      assert.ok(!fs.existsSync(`${out.path}.part`), '不该留下 .part');
    } finally {
      server.close();
    }
  });

  await ta('整文件下载：404 报状态码，不留残文件', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(404);
      res.end('nope');
    });
    const port = await listen(server);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-ff2-'));
    try {
      await assert.rejects(
        () => fetchFile.downloadFile({ url: `http://127.0.0.1:${port}/x.mp4`, dir, filename: 'x.mp4' }),
        /404/
      );
      assert.deepStrictEqual(fs.readdirSync(dir), []);
    } finally {
      server.close();
    }
  });

  await ta('整文件下载：同名再下一次不覆盖原来的', async () => {
    let n = 0;
    const server = http.createServer((req, res) => {
      n += 1;
      const payload = Buffer.alloc(64, n);
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(payload.length) });
      res.end(payload);
    });
    const port = await listen(server);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-ff3-'));
    try {
      const one = await fetchFile.downloadFile({ url: `http://127.0.0.1:${port}/a.mp4`, dir, filename: '第46集.mp4' });
      const two = await fetchFile.downloadFile({ url: `http://127.0.0.1:${port}/b.mp4`, dir, filename: '第46集.mp4' });
      assert.strictEqual(path.basename(one.path), '第46集.mp4');
      assert.strictEqual(path.basename(two.path), '第46集 (2).mp4');
      assert.strictEqual(fs.readdirSync(dir).length, 2, '两次下载都要留文件，不能丢');
      assert.ok(fs.readFileSync(one.path).equals(Buffer.alloc(64, 1)), '先下的那个不许被覆盖');
      assert.ok(fs.readFileSync(two.path).equals(Buffer.alloc(64, 2)));
    } finally {
      server.close();
    }
  });

  console.log('\nlib/titles.js');
  const titles = require('../lib/titles');

  t('标题：剧名 + 集名，配上播放地址', () => {
    const got = titles.extractTitles(JSON.stringify({
      code: 0,
      data: {
        drama_name: '重生之都市神医',
        episodes: [
          { title: '第1集', play_url: 'https://a.com/x/f0.mp4?t=1&sign=abc' },
          { title: '第2集', play_url: 'https://a.com/y/f0.mp4?t=2' }
        ]
      }
    }));
    assert.strictEqual(got.length, 2);
    assert.strictEqual(got[0].title, '重生之都市神医 第1集');
    assert.ok(got[0].url.endsWith('sign=abc'));
    assert.strictEqual(got[1].title, '重生之都市神医 第2集');
  });

  t('标题：只有集名、m3u8、别的字段名也认', () => {
    const got = titles.extractTitles(JSON.stringify([
      { name: '第3集', videoUrl: 'https://b.com/a.m3u8?x=1' }
    ]));
    assert.strictEqual(got.length, 1);
    assert.strictEqual(got[0].title, '第3集');
  });

  t('标题：只给集数也能拼出第N集', () => {
    const got = titles.extractTitles(JSON.stringify({
      album_name: '某剧',
      list: [{ episode: 3, play_url: 'https://a.com/3/f0.mp4?x=1' }]
    }));
    assert.strictEqual(got[0].title, '某剧 第3集');
  });

  t('标题：JSONP 包一层也能认', () => {
    const got = titles.extractTitles('cb({"drama_name":"某剧","list":[{"episode":1,"play_url":"https://a.com/1/f0.mp4?x=1"}]});');
    assert.strictEqual(got[0].title, '某剧 第1集');
  });

  t('调试：列出 JSON 字段名', () => {
    const keys = titles.topKeys(JSON.stringify({ code: 0, data: { drama_name: 'x', list: [{ title: 'a', play_url: 'u' }] } }));
    assert.ok(keys.includes('code'));
    assert.ok(keys.includes('data.drama_name'));
    assert.ok(keys.includes('data.list.title'));
    assert.strictEqual(titles.topKeys('nope'), '(不是 JSON)');
  });

  t('标题：不是媒体地址、不是 JSON 都不算', () => {
    assert.deepStrictEqual(titles.extractTitles(JSON.stringify({ title: '第1集', play_url: 'https://a.com/api/1' })), []);
    assert.deepStrictEqual(titles.extractTitles('<html>no</html>'), []);
    assert.deepStrictEqual(titles.extractTitles(''), []);
    assert.deepStrictEqual(titles.extractTitles('{bad json'), []);
  });

  t('命名：没有标题时按顺序编号', () => {
    const item = { kind: 'video', url: 'https://a.com/x/f0.mp4?t=1' };
    assert.strictEqual(naming.fileName(item, 1, '某剧'), '某剧 第1集.mp4');
    assert.strictEqual(naming.fileName(item, 2, ''), '第2集.mp4');
    assert.strictEqual(naming.fileName(item, 0, '某剧'), '某剧.mp4');
    assert.strictEqual(naming.fileName({ kind: 'video', url: 'https://a.com/x/f0.mp4', title: '某剧 第1集' }, 1, ''), '某剧 第1集.mp4');
    assert.strictEqual(naming.fileName({ kind: 'video', url: 'https://a.com/x/f0.mp4', title: '某剧 第3集' }, 3, '某剧'), '某剧 第3集.mp4');
    assert.strictEqual(naming.fileName(item, 1, 'a/b'), 'a_b 第1集.mp4');
  });

  t('命名：列表里的封面存成「剧名 封面.jpg」（#245）', () => {
    const item = { kind: 'image', isCover: true, drama: '遇见你，恰逢其时', url: 'https://x/WxaDramaCoverImage/abc.jpg', title: '' };
    assert.strictEqual(naming.fileName(item, 1, ''), '遇见你，恰逢其时 封面.jpg');
    assert.strictEqual(naming.fileName(item, 0, '别的剧'), '别的剧 封面.jpg');
    assert.strictEqual(naming.fileName({ ...item, drama: '' }, 0, ''), '封面.jpg');
    // 普通图片还是按原来的文件名规则走
    assert.strictEqual(naming.fileName({ kind: 'image', url: 'https://a.com/img/abc.jpg' }, 0, ''), 'abc.jpg');
  });

  t('命名：等不到集数时写「集号不明」，不按顺序编集数', () => {
    const unknown = { kind: 'video', url: 'https://a.com/x/f0.mp4', titleState: 'unknown' };
    assert.strictEqual(naming.fileName(unknown, 0, '某剧'), '某剧 集号不明.mp4');
    assert.strictEqual(naming.fileName(unknown, 2, '某剧'), '某剧 集号不明(2).mp4');
    assert.strictEqual(naming.fileName(unknown, 0, ''), '集号不明.mp4');
    assert.strictEqual(naming.fileName({ kind: 'video', url: 'https://a.com/x/f0.mp4', titleState: 'pending' }, 0, '某剧'), '某剧 集号不明.mp4');
    // 认出标题的照旧
    assert.strictEqual(naming.fileName({ kind: 'video', url: 'u', title: '某剧 第3集', titleState: 'matched' }, 0, '某剧'), '某剧 第3集.mp4');
  });

  t('集号：窗口还停在第1集时预载的第2集不会被当成第1集', () => {
    // #147 的真实日志：第1集的片源和预载的第2集都拿到了「第1集」
    const book = new EpisodeIndex();
    const t0 = 1000000;
    const s1 = { drama: '胖丑媳妇好旺家', episode: '第1集', ep: 1 };
    const a = { id: 'a', at: t0, hits: 1 };
    const b = { id: 'b', at: t0 + 1500, hits: 1 };
    assert.strictEqual(book.note(a, s1, t0), 'take', '第1集的片源按第1集定名');
    assert.strictEqual(book.note(b, s1, t0 + 1500), 'wait', '同一集期间又冒出来的地址是预载，不定名');
    // 用户这时点下载：b 没定名，不会被存成「第1集」
    assert.strictEqual(book.adopt('胖丑媳妇好旺家', 1, t0 + 2000), '', '第1集已经有主了，不会再认一条');
    assert.strictEqual(naming.fileName({ kind: 'video', url: 'u', titleState: 'pending' }, 0, '胖丑媳妇好旺家'), '胖丑媳妇好旺家 集号不明.mp4');
  });

  t('集号：请求比标题先到时，切集那一刻把它认成这一集', () => {
    const book = new EpisodeIndex();
    const t0 = 2000000;
    book.note({ id: 'a', at: t0, hits: 1 }, { drama: '某剧', ep: 1 }, t0);
    // 点了下一集：请求先到，窗口标题 300ms 后才刷新
    assert.strictEqual(book.note({ id: 'b', at: t0 + 500 }, { drama: '某剧', ep: 1 }, t0 + 500), 'wait');
    assert.strictEqual(book.adopt('某剧', 2, t0 + 800), 'b', '切到第2集时把这条认成第2集');
    // 第3集预载
    assert.strictEqual(book.note({ id: 'c', at: t0 + 1200 }, { drama: '某剧', ep: 2 }, t0 + 1200), 'wait');
    assert.strictEqual(book.adopt('某剧', 3, t0 + 1500), 'c');
  });

  t('集号：标题先到、请求后到，直接按这一集定名', () => {
    const book = new EpisodeIndex();
    const t0 = 3000000;
    const s2 = { drama: '某剧', ep: 2 };
    assert.strictEqual(book.note({ id: 'b', at: t0, hits: 1 }, s2, t0), 'take');
    // 同一个地址再请求（拖动/换清晰度重签）还是这一集
    assert.strictEqual(book.note({ id: 'b', at: t0 + 2000, hits: 2 }, s2, t0 + 2000), 'take');
  });

  t('集号：不同的剧各自从第1集算，不互相抢号', () => {
    const book = new EpisodeIndex();
    const t0 = 4000000;
    assert.strictEqual(book.note({ id: 'x', at: t0, hits: 1 }, { drama: '甲剧', ep: 1 }, t0), 'take');
    assert.strictEqual(book.note({ id: 'y', at: t0 + 100, hits: 1 }, { drama: '乙剧', ep: 1 }, t0 + 100), 'take');
  });

  t('集号：读不到窗口时先挂着，等标题出来再认', () => {
    const book = new EpisodeIndex();
    const t0 = 5000000;
    assert.strictEqual(book.note({ id: 'a', at: t0, hits: 1 }, null, t0), 'wait');
    assert.strictEqual(book.adopt('某剧', 1, t0 + 1200), 'a');
    // 太久以前的预载不硬认成新的一集（用户直接跳到后面了）
    assert.strictEqual(book.note({ id: 'b', at: t0 + 2000, hits: 1 }, { drama: '某剧', ep: 1 }, t0 + 2000), 'wait');
    assert.strictEqual(book.adopt('某剧', 9, t0 + 9000), '', '几秒前的预载不当成第9集');
  });

  // #159 的真实日志：一口气往后划，第N集的地址在窗口还停在第N-1集时就到了；
  // 中途又往回翻了一集。结果「第39集」存成了第40集的片源，还多下了一份第40集。
  t('集号：往回翻时，预载的下一集不会被安到别的集上（#159）', () => {
    const book = new EpisodeIndex();
    const t0 = 6000000;
    // 第35集正在播，预载的第36集到了
    assert.strictEqual(book.note({ id: 'p35', at: t0, hits: 1 }, { drama: '宴席规矩', ep: 35 }, t0), 'take');
    assert.strictEqual(book.note({ id: 'p36', at: t0 + 1300 }, { drama: '宴席规矩', ep: 35 }, t0 + 1300), 'wait');
    // 用户突然往回翻到第33集：挂在队列里的第36集不能认成第33集
    assert.strictEqual(book.adopt('宴席规矩', 33, t0 + 3100), '');
    // 再往前划到第36集：这时才是它
    assert.strictEqual(book.adopt('宴席规矩', 36, t0 + 6300), 'p36');
    assert.strictEqual(naming.fileName({ kind: 'video', url: 'u', title: '宴席规矩 第36集' }, 0, ''), '宴席规矩 第36集.mp4');
  });

  t('集号：预载要等标题真切过去才定名，等几秒也不会错（#159）', () => {
    const book = new EpisodeIndex();
    const t0 = 7000000;
    const at = (ms, ep) => ({ drama: '宴席规矩', ep });
    // 第38集正在播，预载第39集
    assert.strictEqual(book.note({ id: 'p38', at: t0 }, at(t0, 38), t0), 'take');
    assert.strictEqual(book.note({ id: 'p39', at: t0 + 1500 }, at(t0 + 1500, 38), t0 + 1500), 'wait');
    // 标题 4 秒后才切到 39（原来的 3 秒窗口会让它错过，后面全部错一位）
    assert.strictEqual(book.adopt('宴席规矩', 39, t0 + 5200), 'p39');
    // 第40集的预载同理
    assert.strictEqual(book.note({ id: 'p40', at: t0 + 6000 }, at(t0 + 6000, 39), t0 + 6000), 'wait');
    assert.strictEqual(book.adopt('宴席规矩', 40, t0 + 9900), 'p40');
    // 同一集已经有主了，不会因为再请求一次又给出第二条
    assert.strictEqual(book.adopt('宴席规矩', 40, t0 + 10000), '');
  });

  t('集号：另一条剧的预载不会串到这条剧上', () => {
    const book = new EpisodeIndex();
    const t0 = 8000000;
    assert.strictEqual(book.note({ id: 'a1', at: t0 }, { drama: '甲剧', ep: 5 }, t0), 'take');
    assert.strictEqual(book.note({ id: 'a2', at: t0 + 100 }, { drama: '甲剧', ep: 5 }, t0 + 100), 'wait');
    // 乙剧切集时不能把甲剧的预载认过来
    assert.strictEqual(book.adopt('乙剧', 6, t0 + 300), '');
    assert.strictEqual(book.adopt('甲剧', 6, t0 + 400), 'a2');
  });

  t('集号：停在已缓存的第1集点第2集，请求比标题早到不会把第2集认成第1集（#147）', () => {
    const book = new EpisodeIndex();
    const t0 = 8100000;
    // 第1集早就播着/走缓存没发请求，用户点了第2集：ep2 和 ep3 预载比窗口标题早到 300ms
    assert.strictEqual(book.defer({ id: 'ep2', at: t0 }, { drama: '胖丑媳妇好旺家', ep: 1 }, t0), 'wait');
    assert.strictEqual(book.defer({ id: 'ep3', at: t0 + 30 }, { drama: '胖丑媳妇好旺家', ep: 1 }, t0 + 30), 'wait');
    assert.strictEqual(book.ownerOf('胖丑媳妇好旺家', 1), '', '等确认期间绝不先占第1集');
    // 350ms 后窗口刷出第2集：ep2 归第2集，ep3 顺手转入第2集下的预载
    assert.strictEqual(book.adopt('胖丑媳妇好旺家', 2, t0 + 350), 'ep2');
    assert.strictEqual(book.ownerOf('胖丑媳妇好旺家', 2), 'ep2');
    // 切到第3集：ep3 准确归第3集
    assert.strictEqual(book.adopt('胖丑媳妇好旺家', 3, t0 + 4000), 'ep3');
    assert.strictEqual(book.ownerOf('胖丑媳妇好旺家', 3), 'ep3');
  });

  t('集号：跳选非相邻集（第1集直接点第5集）请求先到也能对上第5集（#147）', () => {
    const book = new EpisodeIndex();
    const t0 = 8200000;
    assert.strictEqual(book.defer({ id: 'ep5', at: t0 }, { drama: '某剧', ep: 1 }, t0), 'wait');
    assert.strictEqual(book.defer({ id: 'ep6', at: t0 + 40 }, { drama: '某剧', ep: 1 }, t0 + 40), 'wait');
    assert.strictEqual(book.adopt('某剧', 5, t0 + 300), 'ep5');
    assert.strictEqual(book.adopt('某剧', 6, t0 + 3000), 'ep6');
  });

  t('集号：等完没切集（原地拖动进度条），settling 落回当前集且多余的转预载（#147）', () => {
    const book = new EpisodeIndex();
    const t0 = 8300000;
    book.defer({ id: 'ep1', at: t0 }, { drama: '某剧', ep: 1 }, t0);
    book.defer({ id: 'ep2', at: t0 + 200 }, { drama: '某剧', ep: 1 }, t0 + 200);
    assert.strictEqual(book.flushSettling('某剧', 1, t0 + 700), 'ep1');
    assert.strictEqual(book.ownerOf('某剧', 1), 'ep1');
    assert.strictEqual(book.adopt('某剧', 2, t0 + 5000), 'ep2');
  });

  t('集号：预载误占第1集后切到第2集重请求，自动更正并打破全剧错位（#147）', () => {
    const book = new EpisodeIndex();
    const t0 = 8400000;
    const d = '胖丑媳妇好旺家';
    // 第1集走缓存没请求，停留很久后 ep2 预载误占了第1集
    assert.strictEqual(book.note({ id: 'ep2', at: t0 }, { drama: d, ep: 1 }, t0), 'take');
    assert.strictEqual(book.ownerOf(d, 1), 'ep2');
    // 用户切到第2集：ep2 立刻被播放器重请求（304/206）
    const r = book.reconcileRehit({ id: 'ep2', at: t0, hits: 2 }, { drama: d, ep: 2 }, t0 + 5000);
    assert.strictEqual(r.action, 'reassigned');
    assert.strictEqual(r.fromEp, 1);
    assert.strictEqual(r.toEp, 2);
    assert.strictEqual(book.ownerOf(d, 1), '', '旧错号释放');
    assert.strictEqual(book.ownerOf(d, 2), 'ep2', 'ep2 归位第2集');
    // 800ms 后 ep3 预载到来：第2集已有主，ep3 进 pending，不再顶替第2集
    assert.strictEqual(book.note({ id: 'ep3', at: t0 + 5800 }, { drama: d, ep: 2 }, t0 + 5800), 'wait');
    assert.strictEqual(book.adopt(d, 3, t0 + 9000), 'ep3');
  });

  t('集号：并发抢跑时（ep3 预载比 ep2 重请求快 5ms）ep2 夺回第2集、ep3 退回预载（#147/#243）', () => {
    const book = new EpisodeIndex();
    const t0 = 8500000;
    const d = '被辜负的她';
    // ep2 误占第1集
    assert.strictEqual(book.note({ id: 'ep2', at: t0 }, { drama: d, ep: 1 }, t0), 'take');
    // 切到第2集，ep3 预载抢先 5ms 到达并临时占了第2集
    assert.strictEqual(book.note({ id: 'ep3', at: t0 + 5000 }, { drama: d, ep: 2 }, t0 + 5000), 'take');
    assert.strictEqual(book.ownerOf(d, 2), 'ep3');
    // 5ms 后 ep2 的 304 到达：夺回第2集，把 ep3 退回 pending
    const r = book.reconcileRehit({ id: 'ep2', at: t0, hits: 2 }, { drama: d, ep: 2 }, t0 + 5005);
    assert.strictEqual(r.action, 'reassigned');
    assert.strictEqual(r.demotedId, 'ep3');
    assert.strictEqual(book.ownerOf(d, 2), 'ep2');
    // 再切第3集：退回 pending 的 ep3 准确归第3集
    assert.strictEqual(book.adopt(d, 3, t0 + 8000), 'ep3');
  });

  t('集号：完整回放 #243 真实日志（第53集缓存开嗅探 → 54..59 全集零错位）', () => {
    const book = new EpisodeIndex();
    const d = '被辜负的她，成了我的底气';
    const base = 8600000;
    // 00:46:52 初始停在 53（未发请求）；00:47:01.313 ep54、.340 ep55 先到，.697 窗口切到 54
    book.defer({ id: 'e54' }, { drama: d, ep: 53 }, base + 1313);
    book.defer({ id: 'e55' }, { drama: d, ep: 53 }, base + 1340);
    assert.strictEqual(book.adopt(d, 54, base + 1697), 'e54');
    // 00:47:06.384 切到 55；.486 e56 预载，.491 e55 重请求
    assert.strictEqual(book.adopt(d, 55, base + 6384), 'e55');
    assert.strictEqual(book.note({ id: 'e56' }, { drama: d, ep: 55 }, base + 6486), 'wait');
    assert.strictEqual(book.reconcileRehit({ id: 'e55' }, { drama: d, ep: 55 }, base + 6491).action, 'keep');
    // 00:47:08.940 切到 56；.043 e57 预载，.087 e56 重请求
    assert.strictEqual(book.adopt(d, 56, base + 8940), 'e56');
    assert.strictEqual(book.note({ id: 'e57' }, { drama: d, ep: 56 }, base + 9043), 'wait');
    // 00:47:11.403 e57 重请求、.410 e58 预载先于窗口 71ms 到达，.481 窗口切到 57
    assert.strictEqual(book.note({ id: 'e58' }, { drama: d, ep: 56 }, base + 11410), 'wait');
    assert.strictEqual(book.adopt(d, 57, base + 11481), 'e57');
    // 00:47:20.003 切到 58；.142 e59 预载，.177 e58 重请求
    assert.strictEqual(book.adopt(d, 58, base + 20003), 'e58');
    assert.strictEqual(book.note({ id: 'e59' }, { drama: d, ep: 58 }, base + 20142), 'wait');
    // 00:47:24.312 切到 59
    assert.strictEqual(book.adopt(d, 59, base + 24312), 'e59');
    for (let ep = 54; ep <= 59; ep += 1) {
      assert.strictEqual(book.ownerOf(d, ep), `e${ep}`, `第${ep}集必须对上 e${ep}`);
    }
  });

  t('补抓记忆：forget 只清指定地址的旧集记录', () => {
    const memo = new EpisodeMemo();
    const t0 = 8900000;
    memo.remember({ kind: 'video', url: 'https://cdn.x/v/ep2.mp4', drama: '某剧', ep: 1, headers: {} }, t0);
    assert.strictEqual(memo.forget('某剧', 1, 'https://cdn.x/v/other.mp4'), false);
    assert.strictEqual(memo.get('某剧', 1, t0 + 100).url, 'https://cdn.x/v/ep2.mp4');
    assert.strictEqual(memo.forget('某剧', 1, 'https://cdn.x/v/ep2.mp4'), true);
    assert.strictEqual(memo.get('某剧', 1, t0 + 100), null);
  });

  t('补抓记忆：记住每集地址，清空重来还能取回（#243）', () => {
    const memo = new EpisodeMemo();
    const t0 = 9000000;
    const item = {
      kind: 'video',
      url: 'https://cdn.x/v/54.mp4?t=1&us=2&sign=3',
      drama: '某剧',
      ep: 54,
      title: '某剧 第54集',
      label: '视频',
      size: 100,
      host: 'cdn.x',
      hostname: 'cdn.x',
      tail: 'v/54.mp4',
      appid: 'wx1',
      referer: 'https://servicewechat.com/wx1/1/page-frame.html',
      headers: { referer: 'r', 'user-agent': 'ua', cookie: 'c', origin: 'o' }
    };
    memo.remember(item, t0);
    const got = memo.get('某剧', 54, t0 + 1000);
    assert.strictEqual(got.url, item.url);
    assert.strictEqual(got.ep, 54);
    assert.strictEqual(got.headers.cookie, 'c');
    // 取出来的是副本：改它不影响记下的
    got.headers.cookie = 'x';
    got.url = 'y';
    assert.strictEqual(memo.get('某剧', 54, t0 + 2000).url, item.url);
    // 别的剧同一集不能串
    assert.strictEqual(memo.get('别的剧', 54, t0 + 1000), null);
  });

  t('补抓记忆：同一集换了签名地址会覆盖，太旧的不再补', () => {
    const memo = new EpisodeMemo({ ttlMs: 60 * 1000 });
    const t0 = 9100000;
    const base = { kind: 'video', drama: '某剧', ep: 3, title: '某剧 第3集', size: 1, headers: {} };
    memo.remember(Object.assign({}, base, { url: 'https://cdn.x/v/a.mp4?sign=old' }), t0);
    memo.remember(Object.assign({}, base, { url: 'https://cdn.x/v/a.mp4?sign=new' }), t0 + 1000);
    assert.strictEqual(memo.get('某剧', 3, t0 + 2000).url, 'https://cdn.x/v/a.mp4?sign=new');
    assert.strictEqual(memo.get('某剧', 3, t0 + 62 * 1000), null, '过期地址不再补回');
  });

  t('补抓记忆：只记视频/播放列表/音频，图片和没集号的不记', () => {
    const memo = new EpisodeMemo();
    memo.remember({ kind: 'image', url: 'https://cdn.x/c.jpg', drama: '某剧', ep: 1, headers: {} });
    memo.remember({ kind: 'video', url: 'https://cdn.x/v/1.mp4', drama: '某剧', ep: 0, headers: {} });
    memo.remember({ kind: 'video', url: 'https://cdn.x/v/1.mp4', drama: '', ep: 1, headers: {} });
    assert.strictEqual(memo.size(), 0);
    memo.remember({ kind: 'hls', url: 'https://cdn.x/v/1.m3u8', drama: '某剧', ep: 1, headers: {} });
    memo.remember({ kind: 'audio', url: 'https://cdn.x/v/1.m4a', drama: '某剧', ep: 2, headers: {} });
    assert.strictEqual(memo.size(), 2);
  });

  t('补抓记忆：条目太多时丢最旧的', () => {
    const memo = new EpisodeMemo({ max: 2 });
    const t0 = 9200000;
    for (let ep = 1; ep <= 3; ep += 1) {
      memo.remember({ kind: 'video', url: `https://cdn.x/v/${ep}.mp4`, drama: '某剧', ep, headers: {} }, t0 + ep * 1000);
    }
    assert.strictEqual(memo.size(), 2);
    assert.strictEqual(memo.get('某剧', 1, t0 + 5000), null);
    assert.ok(memo.get('某剧', 3, t0 + 5000));
  });

  t('命名：同名文件已经在了就换个名字，不覆盖', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-uname-'));
    try {
      const first = naming.uniquePath(dir, '某剧 第1集.mp4');
      assert.strictEqual(path.basename(first), '某剧 第1集.mp4');
      fs.writeFileSync(first, 'a');
      const second = naming.uniquePath(dir, '某剧 第1集.mp4');
      assert.strictEqual(path.basename(second), '某剧 第1集 (2).mp4');
      fs.writeFileSync(second, 'b');
      assert.strictEqual(path.basename(naming.uniquePath(dir, '某剧 第1集.mp4')), '某剧 第1集 (3).mp4');
      assert.strictEqual(fs.readFileSync(first, 'utf8'), 'a');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  t('剧名：窗口读到的「剧名 第N集」直接当文件名', () => {
    const { WindowTitles } = require('../lib/windowtitle');
    const w = new WindowTitles({});
    w.state = { drama: '某剧', episode: '第3集', ep: 3, at: Date.now() };
    assert.strictEqual(w.label(), '某剧 第3集');
    assert.strictEqual(naming.fileName({ kind: 'video', url: 'https://a.com/x/f0.mp4', title: w.label() }, 1, '某剧'), '某剧 第3集.mp4');
    w.state.at = Date.now() - 60000;   // 窗口早就关了：不许再用旧标题
    assert.strictEqual(w.label(), '');
    assert.strictEqual(w.current(), null);
    w.stop();
  });

  t('系统代理：注册表的 0x0 不能被当成「开着」', () => {
    const { dwordOn } = require('../lib/sysproxy');
    assert.strictEqual(dwordOn('0x0'), false);   // reg query 的原始输出
    assert.strictEqual(dwordOn('0x1'), true);
    assert.strictEqual(dwordOn('0'), false);
    assert.strictEqual(dwordOn('1'), true);
    assert.strictEqual(dwordOn(null), false);
    assert.strictEqual(dwordOn(''), false);
  });

  t('集数：同一集连着读也刷新时间，切集才通知', () => {
    const { WindowTitles } = require('../lib/windowtitle');
    const w = new WindowTitles({});
    let changes = 0;
    w.onChange = () => { changes += 1; };
    w.onLine(JSON.stringify({ drama: '某剧', episode: '第3集', ep: 3 }));
    assert.strictEqual(changes, 1);
    const first = w.state.at;
    const t0 = Date.now();
    while (Date.now() - t0 < 30) { /* 等一小会儿，让时间戳能分开 */ }
    // 同一集再读一次：时间是新的（抓包后能确认窗口刷新过），但不算「切集」
    w.onLine(JSON.stringify({ drama: '某剧', episode: '第3集', ep: 3 }));
    assert.strictEqual(changes, 1);
    assert.ok(w.state.at > first);
    assert.strictEqual(w.label(), '某剧 第3集');
    w.onLine(JSON.stringify({ drama: '某剧', episode: '第4集', ep: 4 }));
    assert.strictEqual(changes, 2);
    assert.strictEqual(w.label(), '某剧 第4集');
  });

  await ta('协议校验：hls/fetchfile/proxy 拒绝非 http(s) 与畸形 Upgrade URL', async () => {
    const hlsMod = require('../lib/hls');
    const ffMod = require('../lib/fetchfile');
    const { SniffProxy: SP } = require('../lib/proxy');

    await assert.rejects(() => hlsMod.requestStream('file:///C:/Windows/win.ini'), /仅支持 http\/https/);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-proto-'));
    try {
      await assert.rejects(
        () => ffMod.downloadFile({ url: 'ftp://example.com/a.mp4', dir: tmpDir, filename: 'a.mp4' }),
        /仅支持 http\/https/
      );
      const srv = http.createServer((req, res) => {
        res.writeHead(302, { Location: 'file:///C:/Windows/win.ini' });
        res.end();
      });
      const port = await listen(srv);
      try {
        await assert.rejects(() => hlsMod.requestStream(`http://127.0.0.1:${port}/r`), /仅支持 http\/https/);
        await assert.rejects(
          () => ffMod.downloadFile({ url: `http://127.0.0.1:${port}/r`, dir: tmpDir, filename: 'b.mp4' }),
          /仅支持 http\/https/
        );
      } finally {
        srv.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    const proxy = new SP({});
    let ended = '';
    proxy.tunnelUpgrade({ url: 'not-a-valid-url' }, { end: (s) => { ended = s; } }, null);
    assert.ok(ended.includes('400 Bad Request'));
    ended = '';
    proxy.tunnelUpgrade({ url: 'file:///C:/Windows/win.ini' }, { end: (s) => { ended = s; } }, null);
    assert.ok(ended.includes('400 Bad Request'));
  });

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})();
