'use strict';

/**
 * 本地抓包代理。
 *
 * 只做「看地址 + 看响应头」，不改正文、不改页面：
 *   - 普通 HTTP：按绝对地址转发；
 *   - HTTPS：CONNECT 之后用本地 CA 现签的证书接管 TLS（中间人），再按普通 HTTP 转发；
 *   - 不在抓取名单里的域名，CONNECT 后原样透传（不碰它的内容）。
 *
 * 微信 PC 端（含小程序里的 webview）会走系统代理，所以把系统代理指到本机这个端口，
 * 用户在微信里播放短剧时，视频 / m3u8 的地址就会出现在回调里。
 */

const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const zlib = require('zlib');

const SNIFF_MAX = 1024 * 1024;

const HOP_HEADERS = new Set([
  'proxy-connection',
  'proxy-authorization',
  'proxy-authenticate',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer'
]);

function cleanHeaders(headers) {
  const out = {};
  for (const key of Object.keys(headers || {})) {
    if (HOP_HEADERS.has(key.toLowerCase())) continue;
    if (headers[key] === undefined) continue;
    out[key] = headers[key];
  }
  return out;
}

function splitHostPort(authority, fallbackPort) {
  const text = String(authority || '');
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    const host = text.slice(1, end);
    const port = text.slice(end + 1).replace(/^:/, '');
    return { host, port: Number(port) || fallbackPort };
  }
  const idx = text.lastIndexOf(':');
  if (idx > 0) {
    return { host: text.slice(0, idx), port: Number(text.slice(idx + 1)) || fallbackPort };
  }
  return { host: text, port: fallbackPort };
}

/** 客户端一般带着 Accept-Encoding，接口回的可能是压缩过的；Node 转发时不会替我们解，自己解一下 */
function uncompress(buf, encoding) {
  const enc = String(encoding || '').toLowerCase().trim();
  try {
    if (!enc || enc === 'identity') return buf;
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf);
    if (enc === 'deflate') {
      try {
        return zlib.inflateSync(buf);
      } catch (e) {
        return zlib.inflateRawSync(buf);
      }
    }
    if (enc === 'br') return zlib.brotliDecompressSync(buf);
    if (enc === 'zstd' && typeof zlib.zstdDecompressSync === 'function') return zlib.zstdDecompressSync(buf);
  } catch (e) {
    return null;
  }
  return null;
}

class SniffProxy {
  /**
   * @param {object} opts
   *   cert        CertAuthority 实例
   *   onCapture   (record) => void
   *   shouldMitm  (host) => boolean，返回 false 的域名只透传不抓
   *   onError     (err) => void
   */
  constructor(opts) {
    const o = opts || {};
    this.cert = o.cert;
    this.onCapture = typeof o.onCapture === 'function' ? o.onCapture : () => {};
    this.shouldMitm = typeof o.shouldMitm === 'function' ? o.shouldMitm : () => true;
    this.onError = typeof o.onError === 'function' ? o.onError : () => {};
    // TLS 握手就失败（通常是对方用了证书固定）：回调里记下来，下次这个域名直接透传
    this.onTlsError = typeof o.onTlsError === 'function' ? o.onTlsError : () => {};
    // 小的 JSON 响应：里面常常带「播放地址 + 剧名/集名」，用来给抓到的地址配标题
    this.onJson = typeof o.onJson === 'function' ? o.onJson : () => {};
    this.server = null;
    this.inner = null;
    this.port = 0;
    this.host = '127.0.0.1';
    this.running = false;
    this.stats = { requests: 0, tunnels: 0, captured: 0 };
    this.sockets = new Set();
  }

  start(options) {
    if (this.running) return Promise.resolve({ host: this.host, port: this.port });
    const o = options || {};
    this.host = o.host || '0.0.0.0';
    const port = Number(o.port) || 0;

    this.inner = http.createServer((req, res) => this.handleRequest(req, res, true));
    this.server = http.createServer((req, res) => this.handleRequest(req, res, false));
    this.server.on('connect', (req, socket, head) => this.handleConnect(req, socket, head));
    this.server.on('upgrade', (req, socket, head) => this.tunnelUpgrade(req, socket, head));
    this.server.on('connection', (socket) => this.track(socket));
    this.inner.on('connection', (socket) => this.track(socket));
    this.server.on('clientError', (err, socket) => {
      try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (e) { /* ignore */ }
      this.onError(err);
    });

    return new Promise((resolve, reject) => {
      const onError = (err) => {
        this.server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.removeListener('error', onError);
        this.running = true;
        this.port = this.server.address().port;
        resolve({ host: this.host, port: this.port });
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(port, this.host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1');
    });
  }

  stop() {
    this.running = false;
    for (const socket of this.sockets) {
      try { socket.destroy(); } catch (e) { /* ignore */ }
    }
    this.sockets.clear();
    for (const srv of [this.server, this.inner]) {
      if (!srv) continue;
      try { srv.close(); } catch (e) { /* ignore */ }
    }
    this.server = null;
    this.inner = null;
    this.port = 0;
  }

  track(socket) {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => this.sockets.delete(socket));
    socket.setTimeout(120000, () => {
      try { socket.destroy(); } catch (e) { /* ignore */ }
    });
  }

  // ---------------- CONNECT ----------------

  handleConnect(req, socket, head) {
    const target = splitHostPort(req.url, 443);
    if (!target.host) {
      try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (e) { /* ignore */ }
      return;
    }
    const port = target.port;
    const host = target.host;
    const mitm = this.shouldMitm(host);

    if (!mitm) {
      this.stats.tunnels += 1;
      const upstream = net.connect(port, host, () => {
        try { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); } catch (e) { /* ignore */ }
        if (head && head.length) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      const done = () => {
        try { upstream.destroy(); } catch (e) { /* ignore */ }
        try { socket.destroy(); } catch (e) { /* ignore */ }
      };
      upstream.on('error', done);
      socket.on('error', done);
      socket.on('close', done);
      return;
    }

    let ctx;
    try {
      ctx = this.cert.certForHost(host);
    } catch (err) {
      this.onError(err);
      try { socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch (e) { /* ignore */ }
      return;
    }
    try { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); } catch (e) { /* ignore */ }
    // CONNECT 之后紧跟的 TLS ClientHello 可能已经被读进 head，先塞回 socket，交给 TLS 层
    if (head && head.length) socket.unshift(head);

    const tlsSocket = new tls.TLSSocket(socket, {
      isServer: true,
      secureContext: ctx.secureContext,
      SNICallback: (servername, cb) => {
        try {
          cb(null, this.cert.certForHost(servername || host).secureContext);
        } catch (err) {
          cb(err);
        }
      }
    });
    tlsSocket.__proxyTarget = { host, port };
    let secured = false;
    tlsSocket.on('error', (err) => {
      // 客户端证书校验失败 / 用了证书固定，属于预期情况：这条连接直接关掉
      this.onError(err);
      if (!secured) this.onTlsError(host, err);
      try { tlsSocket.destroy(); } catch (e) { /* ignore */ }
    });
    tlsSocket.once('secure', () => {
      secured = true;
      this.inner.emit('connection', tlsSocket);
    });
  }

  /** WebSocket 之类的 Upgrade 请求原样透传 */
  tunnelUpgrade(req, socket, head) {
    let u;
    try {
      u = new URL(req.url);
    } catch (e) {
      try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (e2) { /* ignore */ }
      return;
    }
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) {
      try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (e2) { /* ignore */ }
      return;
    }
    const isTls = u.protocol === 'https:' || u.protocol === 'wss:';
    const port = Number(u.port) || (isTls ? 443 : 80);
    const upstream = (isTls ? tls : net).connect({
      host: u.hostname,
      port,
      servername: isTls ? u.hostname : undefined,
      rejectUnauthorized: false
    }, () => {
      const headers = [`${req.method} ${u.pathname}${u.search} HTTP/1.1`];
      for (const key of Object.keys(req.headers)) headers.push(`${key}: ${req.headers[key]}`);
      upstream.write(`${headers.join('\r\n')}\r\n\r\n`);
      if (head && head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => { try { socket.destroy(); } catch (e) { /* ignore */ } });
    socket.on('error', () => { try { upstream.destroy(); } catch (e) { /* ignore */ } });
  }

  // ---------------- 转发 ----------------

  handleRequest(req, res, decrypted) {
    this.stats.requests += 1;
    const tunnelTarget = decrypted && req.socket ? req.socket.__proxyTarget : null;
    let target;
    try {
      if (!decrypted && /^https?:\/\//i.test(req.url || '')) {
        target = new URL(req.url);
      } else {
        const headerHost = String(req.headers.host || '').trim();
        const fallback = tunnelTarget || { host: 'localhost', port: 443 };
        const hasPort = /:\d+$/.test(headerHost) || headerHost.startsWith('[');
        const withPort = hasPort || fallback.port === 443
          ? (headerHost || `${fallback.host}:${fallback.port}`)
          : `${headerHost}:${fallback.port}`;
        target = new URL(`https://${withPort}${req.url || '/'}`);
      }
    } catch (e) {
      res.writeHead(400);
      res.end();
      return;
    }
    const isHttps = decrypted || target.protocol === 'https:';
    const mod = isHttps ? https : http;
    const port = Number(target.port) || (isHttps ? 443 : 80);
    const headers = cleanHeaders(req.headers);
    if (!headers.host) headers.host = target.host;

    const request = mod.request({
      protocol: isHttps ? 'https:' : 'http:',
      hostname: target.hostname,
      port,
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers,
      servername: isHttps ? target.hostname : undefined,
      rejectUnauthorized: false
    }, (upRes) => {
      this.capture(target.href, req, upRes);
      this.sniffJson(target.href, req, upRes);
      const outHeaders = cleanHeaders(upRes.headers);
      try {
        res.writeHead(upRes.statusCode || 502, outHeaders);
      } catch (e) {
        try { res.writeHead(502); } catch (e2) { /* ignore */ }
      }
      upRes.pipe(res);
      upRes.on('error', () => { try { res.destroy(); } catch (e) { /* ignore */ } });
    });

    request.setTimeout(60000, () => {
      try { request.destroy(new Error('上游超时')); } catch (e) { /* ignore */ }
    });
    request.on('error', (err) => {
      this.onError(err);
      if (!res.headersSent) {
        try {
          res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('代理转发失败');
        } catch (e) { /* ignore */ }
      } else {
        try { res.destroy(); } catch (e) { /* ignore */ }
      }
    });
    req.on('error', () => { try { request.destroy(); } catch (e) { /* ignore */ } });
    req.pipe(request);
  }

  /** 只看小的文本类响应（最多 512KB），正文像 JSON 就交给 onJson；不拦不改，原样往下传 */
  sniffJson(url, req, upRes) {
    const type = String(upRes.headers['content-type'] || '').toLowerCase();
    // 小程序的接口不一定老实标 application/json，text/plain、octet-stream 也常见
    const textual = !type
      || /json/.test(type)
      || /^text\//.test(type)
      || /^application\/(xml|javascript|x-www-form-urlencoded)/.test(type)
      || /octet-stream/.test(type);
    if (!textual) return;
    const length = Number(upRes.headers['content-length']) || 0;
    if (length > SNIFF_MAX) return;

    const chunks = [];
    let size = 0;
    let giveUp = false;
    upRes.on('data', (buf) => {
      if (giveUp) return;
      size += buf.length;
      if (size > SNIFF_MAX) {
        giveUp = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buf);
    });
    upRes.on('end', () => {
      if (giveUp || !chunks.length) return;
      const raw = uncompress(Buffer.concat(chunks), upRes.headers['content-encoding']);
      if (!raw || raw.length > SNIFF_MAX * 2) return;
      let body;
      try {
        body = raw.toString('utf8');
      } catch (e) {
        return;
      }
      const head = body.trimStart();
      // 也可能是 JSONP（callback({...})），先交给解析器判断
      if (!head.startsWith('{') && !head.startsWith('[') && !/^[\w.$]+\s*\(/.test(head)) return;
      try {
        this.onJson({ url, body, referer: (req && req.headers && req.headers.referer) || '' });
      } catch (err) {
        this.onError(err);
      }
    });
    upRes.on('error', () => { giveUp = true; chunks.length = 0; });
  }

  capture(url, req, upRes) {
    let record;
    try {
      record = {
        url,
        method: req.method || 'GET',
        contentType: upRes.headers['content-type'] || '',
        contentLength: upRes.headers['content-length'] || '',
        status: upRes.statusCode || 0,
        headers: {
          referer: req.headers.referer || '',
          'user-agent': req.headers['user-agent'] || '',
          cookie: req.headers.cookie || '',
          origin: req.headers.origin || ''
        }
      };
    } catch (e) {
      return;
    }
    this.stats.captured += 1;
    try {
      this.onCapture(record);
    } catch (err) {
      this.onError(err);
    }
  }
}

module.exports = { SniffProxy, splitHostPort, cleanHeaders };
