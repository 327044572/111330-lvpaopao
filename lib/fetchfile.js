'use strict';

/**
 * 直接下载一个整文件（mp4 之类），走插件自己的 HTTP/HTTPS 请求。
 *
 * v3.0.0 升级：
 * - 支持 6 路 HTTP Range 并行分片加速（实测腾讯短剧 CDN 提速 2~3 倍）；
 * - 探测到服务端不支持 Range 206 或文件小于 768KB 时自动无感回退单流下载；
 * - 完整保留状态码、响应头、取消信号、不覆盖已有文件（uniquePath）行为。
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { requestStream } = require('./hls');
const naming = require('./naming');

const RANGE_MIN_BYTES = 768 * 1024;
const IDLE_TIMEOUT_MS = 25000;
const HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 15000 });
const HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 15000 });

function abortErr() {
  const err = new Error('已取消');
  err.code = 'ABORTED';
  return err;
}

function parseHttpUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw || ''));
  } catch (e) {
    return { ok: false, error: new Error('下载地址无效') };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: new Error(`仅支持 http/https 下载协议（收到 ${parsed.protocol}）`) };
  }
  return { ok: true, url: parsed.toString(), isHttps: parsed.protocol === 'https:' };
}

function fetchRangeBuffer(url, start, end, { headers = {}, signal, timeout = IDLE_TIMEOUT_MS, onBytes, maxHops = 5 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortErr());
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    const run = (target, hops) => {
      const checked = parseHttpUrl(target);
      if (!checked.ok) return finish(checked.error);
      const isHttps = checked.isHttps;
      const mod = isHttps ? https : http;
      const reqHeaders = Object.assign({ 'Accept-Encoding': 'identity' }, headers, {
        Range: `bytes=${start}-${end}`
      });
      const req = mod.get(checked.url, {
        agent: isHttps ? HTTPS_AGENT : HTTP_AGENT,
        headers: reqHeaders
      }, (res) => {
        const status = res.statusCode || 0;
        const loc = res.headers && res.headers.location;
        if (status >= 300 && status < 400 && loc && hops < maxHops) {
          res.resume();
          let nextUrl = '';
          try { nextUrl = new URL(loc, checked.url).toString(); } catch (e) { nextUrl = ''; }
          const nextChecked = parseHttpUrl(nextUrl);
          if (!nextChecked.ok) return finish(nextChecked.error);
          return run(nextChecked.url, hops + 1);
        }
        if (status !== 206) {
          res.resume();
          const err = new Error(`分片请求返回 HTTP ${status}`);
          err.status = status;
          err.code = status === 200 ? 'NO_RANGE' : 'HTTP_ERR';
          return finish(err);
        }
        const chunks = [];
        let got = 0;
        let idle = null;
        const resetIdle = () => {
          if (idle) clearTimeout(idle);
          idle = setTimeout(() => req.destroy(new Error('分片读取超时')), timeout);
        };
        const cleanup = () => {
          if (idle) clearTimeout(idle);
          if (signal) signal.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
          cleanup();
          req.destroy(abortErr());
          finish(abortErr());
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        resetIdle();

        res.on('data', (chunk) => {
          resetIdle();
          chunks.push(chunk);
          got += chunk.length;
          if (onBytes) onBytes(chunk.length);
        });
        res.on('error', (err) => { cleanup(); finish(err); });
        res.on('end', () => {
          cleanup();
          const expected = end - start + 1;
          if (got !== expected) {
            return finish(new Error(`分片字节不符（期望 ${expected}，实收 ${got}）`));
          }
          finish(null, {
            buf: Buffer.concat(chunks, got),
            contentRange: String(res.headers['content-range'] || ''),
            contentType: String(res.headers['content-type'] || '').split(';')[0].trim(),
            url: target
          });
        });
      });
      req.setTimeout(timeout, () => req.destroy(new Error('分片连接超时')));
      req.on('error', (err) => finish(err));
    };

    run(url, 0);
  });
}

function parseTotalFromContentRange(header) {
  const m = /\/(\d+)$/.exec(String(header || '').trim());
  return m ? Number(m[1]) : 0;
}

function probeOrStream(url, { headers = {}, signal, timeout = IDLE_TIMEOUT_MS, maxHops = 5 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortErr());
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    const run = (target, hops) => {
      const checked = parseHttpUrl(target);
      if (!checked.ok) return finish(checked.error);
      const isHttps = checked.isHttps;
      const mod = isHttps ? https : http;
      const reqHeaders = Object.assign({ 'Accept-Encoding': 'identity' }, headers, {
        Range: 'bytes=0-0'
      });
      const req = mod.get(checked.url, {
        agent: isHttps ? HTTPS_AGENT : HTTP_AGENT,
        headers: reqHeaders
      }, (res) => {
        const status = res.statusCode || 0;
        const loc = res.headers && res.headers.location;
        if (status >= 300 && status < 400 && loc && hops < maxHops) {
          res.resume();
          let nextUrl = '';
          try { nextUrl = new URL(loc, checked.url).toString(); } catch (e) { nextUrl = ''; }
          const nextChecked = parseHttpUrl(nextUrl);
          if (!nextChecked.ok) return finish(nextChecked.error);
          return run(nextChecked.url, hops + 1);
        }
        // 服务端不支持 Range 直接给了 200：直接复用这次响应流落盘，不重发第二次请求
        if (status === 200) {
          return finish(null, {
            kind: 'stream',
            res: { status, headers: res.headers, url: target, stream: res }
          });
        }
        if (status === 206) {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('error', (err) => finish(err));
          res.on('end', () => finish(null, {
            kind: 'range',
            contentRange: String(res.headers['content-range'] || ''),
            contentType: String(res.headers['content-type'] || '').split(';')[0].trim(),
            url: target
          }));
          return;
        }
        res.resume();
        const err = new Error(`请求失败（HTTP ${status}）`);
        err.status = status;
        err.code = 'HTTP_ERR';
        return finish(err);
      });
      req.setTimeout(timeout, () => req.destroy(new Error('探测连接超时')));
      req.on('error', (err) => finish(err));
    };

    run(url, 0);
  });
}

async function pipeStreamToFile(res, opts, dest, part) {
  const total = Number(res.headers['content-length']) || 0;
  const type = String(res.headers['content-type'] || '').split(';')[0].trim();
  if (opts.onStart) opts.onStart({ status: res.status, total, type, url: res.url });

  let received = 0;
  let lastTick = 0;
  fs.mkdirSync(path.dirname(part), { recursive: true });
  const out = fs.createWriteStream(part, { highWaterMark: 256 * 1024 });
  try {
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        try { res.stream.destroy(abortErr()); } catch (e) { /* ignore */ }
        try { out.destroy(); } catch (e) { /* ignore */ }
      };
      res.stream.on('data', (buf) => {
        received += buf.length;
        const now = Date.now();
        if (opts.onProgress && now - lastTick > 200) {
          lastTick = now;
          opts.onProgress({ received, total, percent: total ? Math.min(100, (received / total) * 100) : 0 });
        }
      });
      res.stream.on('error', (err) => { cleanup(); reject(err); });
      res.stream.pipe(out);
      out.on('error', (err) => { cleanup(); reject(err); });
      out.on('finish', () => { cleanup(); resolve(); });
      if (opts.signal) {
        if (opts.signal.aborted) onAbort();
        else opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  } catch (err) {
    try { out.destroy(); } catch (e) { /* ignore */ }
    try { fs.unlinkSync(part); } catch (e) { /* ignore */ }
    throw err;
  }

  if (!received) {
    try { fs.unlinkSync(part); } catch (e) { /* ignore */ }
    const err = new Error(`下载到 0 字节（HTTP ${res.status}，${type || '无类型'}）`);
    err.status = res.status;
    throw err;
  }
  fs.renameSync(part, dest);
  if (opts.onProgress) opts.onProgress({ received, total: total || received, percent: 100 });
  return { path: dest, bytes: received, status: res.status, url: res.url };
}

async function downloadSingleStream(opts, dest, part) {
  const res = await requestStream(opts.url, {
    headers: opts.headers || {},
    timeout: opts.timeout || 60000,
    signal: opts.signal
  });
  return pipeStreamToFile(res, opts, dest, part);
}

/**
 * @param {object} o { url, headers, dir, filename, signal, timeout, threads, onStart, onProgress }
 * @returns {Promise<{path: string, bytes: number, status: number, url: string}>}
 */
async function downloadFile(o) {
  const opts = o || {};
  const dir = String(opts.dir || '');
  const filename = String(opts.filename || 'download');
  if (!dir) throw new Error('没有下载目录');
  fs.mkdirSync(dir, { recursive: true });

  const dest = naming.uniquePath(dir, filename);
  const part = `${dest}.part`;
  const threads = Math.max(1, Math.min(8, Number(opts.threads) || 6));

  if (threads <= 1) {
    return downloadSingleStream(opts, dest, part);
  }

  // 先做 1 字节 Range 探测：若服务端直接回 200 则复用该响应流落盘（零额外请求），回 206 则按大小决定并发分片或单流
  let probe = null;
  try {
    probe = await probeOrStream(opts.url, {
      headers: opts.headers || {},
      signal: opts.signal,
      timeout: Math.min(15000, opts.timeout || 15000)
    });
  } catch (err) {
    if (err && err.code === 'ABORTED') throw err;
    if (err && err.code === 'HTTP_ERR' && err.status >= 400 && err.status < 500 && err.status !== 416) {
      throw err;
    }
    return downloadSingleStream(opts, dest, part);
  }

  if (probe.kind === 'stream') {
    return pipeStreamToFile(probe.res, opts, dest, part);
  }

  const totalSize = parseTotalFromContentRange(probe.contentRange);
  if (!totalSize || totalSize < RANGE_MIN_BYTES) {
    return downloadSingleStream(opts, dest, part);
  }

  const targetUrl = probe.url || opts.url;
  if (opts.onStart) opts.onStart({ status: 206, total: totalSize, type: probe.contentType, url: targetUrl });

  const sliceCount = Math.max(threads, Math.min(threads * 2, Math.ceil(totalSize / (1024 * 1024))));
  const sliceSize = Math.ceil(totalSize / sliceCount);
  const ranges = [];
  for (let i = 0; i < sliceCount; i += 1) {
    const start = i * sliceSize;
    if (start >= totalSize) break;
    const end = Math.min(totalSize - 1, start + sliceSize - 1);
    ranges.push({ start, end });
  }

  let received = 0;
  let lastTick = 0;
  fs.mkdirSync(path.dirname(part), { recursive: true });
  const fh = await fs.promises.open(part, 'w');
  let nextIdx = 0;
  let failedErr = null;
  let noRange = false;

  const report = (delta) => {
    received += delta;
    const now = Date.now();
    if (opts.onProgress && now - lastTick >= 200) {
      lastTick = now;
      opts.onProgress({
        received: Math.min(totalSize, received),
        total: totalSize,
        percent: Math.min(100, (received / totalSize) * 100)
      });
    }
  };

  const worker = async () => {
    while (!failedErr) {
      if (opts.signal && opts.signal.aborted) {
        failedErr = abortErr();
        return;
      }
      const idx = nextIdx++;
      if (idx >= ranges.length) return;
      const { start, end } = ranges[idx];
      let ok = false;
      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let gotAttempt = 0;
        try {
          const res = await fetchRangeBuffer(targetUrl, start, end, {
            headers: opts.headers || {},
            signal: opts.signal,
            timeout: IDLE_TIMEOUT_MS,
            onBytes: (n) => { gotAttempt += n; report(n); }
          });
          await fh.write(res.buf, 0, res.buf.length, start);
          ok = true;
          break;
        } catch (err) {
          received = Math.max(0, received - gotAttempt);
          lastErr = err;
          if (err && err.code === 'ABORTED') { failedErr = err; return; }
          if (err && err.code === 'NO_RANGE') { noRange = true; failedErr = err; return; }
        }
      }
      if (!ok) {
        failedErr = lastErr || new Error('分片下载失败');
        return;
      }
    }
  };

  try {
    const pool = [];
    for (let i = 0; i < Math.min(threads, ranges.length); i += 1) pool.push(worker());
    await Promise.all(pool);
  } finally {
    try { await fh.close(); } catch (e) { /* ignore */ }
  }

  if (noRange) {
    try { if (fs.existsSync(part)) fs.unlinkSync(part); } catch (e) { /* ignore */ }
    return downloadSingleStream(opts, dest, part);
  }
  if (failedErr) {
    try { if (fs.existsSync(part)) fs.unlinkSync(part); } catch (e) { /* ignore */ }
    throw failedErr;
  }

  fs.renameSync(part, dest);
  if (opts.onProgress) opts.onProgress({ received: totalSize, total: totalSize, percent: 100 });
  return { path: dest, bytes: totalSize, status: 206, url: targetUrl };
}

module.exports = { downloadFile, parseTotalFromContentRange };
