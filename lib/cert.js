'use strict';

/**
 * 本地证书机构（CA）。
 *
 * 抓 HTTPS 需要给每个域名现签一张证书，所以这里自带一个极简的 X.509 / DER 编码器，
 * 不依赖任何第三方库（插件包里只有 Node 和 Electron）。只做三件事：
 *   1. 生成并持久化一张自签 CA（放在插件数据目录，卸载插件时一并删掉）；
 *   2. 用这张 CA 给任意域名签一张 825 天的服务器证书；
 *   3. 输出 PEM，交给 tls.createSecureContext 用。
 *
 * 私钥只用 RSA 2048，兼容性最好；证书签名算法是 sha256WithRSAEncryption。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ---------------- DER 编码 ----------------

function derLength(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  let v = n;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content || []);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

function seq(items) {
  return tlv(0x30, Buffer.concat(items || []));
}

function set(items) {
  return tlv(0x31, Buffer.concat(items || []));
}

function bool(value) {
  return tlv(0x01, Buffer.from([value ? 0xff : 0x00]));
}

function nullValue() {
  return Buffer.from([0x05, 0x00]);
}

function integer(buf) {
  let body = Buffer.isBuffer(buf) ? buf : Buffer.from([buf]);
  while (body.length > 1 && body[0] === 0x00 && (body[1] & 0x80) === 0) body = body.subarray(1);
  if (body.length && (body[0] & 0x80)) body = Buffer.concat([Buffer.from([0x00]), body]);
  return tlv(0x02, body);
}

function integerFromNumber(n) {
  const bytes = [];
  let v = n;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return integer(Buffer.from(bytes.length ? bytes : [0]));
}

function bitString(buf, unused) {
  return tlv(0x03, Buffer.concat([Buffer.from([unused || 0]), buf]));
}

function octetString(buf) {
  return tlv(0x04, buf);
}

function utf8String(str) {
  return tlv(0x0c, Buffer.from(String(str), 'utf8'));
}

function ia5String(str) {
  return tlv(0x16, Buffer.from(String(str), 'ascii'));
}

function contextTag(n, content, constructed) {
  return tlv((constructed ? 0xa0 : 0x80) | n, content);
}

function oid(str) {
  const parts = String(str).split('.').map((x) => Number(x));
  const body = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    if (part < 0x80) {
      body.push(part);
      continue;
    }
    const stack = [part & 0x7f];
    let v = Math.floor(part / 128);
    while (v > 0) {
      stack.unshift((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    body.push(...stack);
  }
  return tlv(0x06, Buffer.from(body));
}

/** UTCTime（2050 年前）或 GeneralizedTime */
function timeValue(date) {
  const y = date.getUTCFullYear();
  const pad = (n, w) => String(n).padStart(w || 2, '0');
  if (y >= 1950 && y < 2050) {
    const s = `${pad(y % 100)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
      `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
    return tlv(0x17, Buffer.from(s, 'ascii'));
  }
  const s = `${pad(y, 4)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return tlv(0x18, Buffer.from(s, 'ascii'));
}

function name(cn, org) {
  return seq([
    set([seq([oid('2.5.4.3'), utf8String(cn)])]),
    set([seq([oid('2.5.4.10'), utf8String(org || 'Lvpaopao Local CA')])])
  ]);
}

const OID = {
  sha256WithRSA: '1.2.840.113549.1.1.11',
  commonName: '2.5.4.3',
  extensionRequest: '1.2.840.113549.1.9.14',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  subjectAltName: '2.5.29.17',
  subjectKeyId: '2.5.29.14',
  authorityKeyId: '2.5.29.35',
  serverAuth: '1.3.6.1.5.5.7.3.1'
};

function algorithm() {
  return seq([oid(OID.sha256WithRSA), nullValue()]);
}

function extension(id, critical, value) {
  const parts = [oid(id)];
  if (critical) parts.push(bool(true));
  parts.push(octetString(value));
  return seq(parts);
}

/** 从 SPKI 里取出 publicKey BIT STRING 的内容（用于算 SKI） */
function publicKeyBits(spkiDer) {
  // SEQUENCE { AlgorithmIdentifier, BIT STRING }
  let offset = 0;
  function readTLV(buf, at) {
    const tag = buf[at];
    let len = buf[at + 1];
    let head = 2;
    if (len & 0x80) {
      const n = len & 0x7f;
      len = 0;
      for (let i = 0; i < n; i += 1) len = len * 256 + buf[at + 2 + i];
      head = 2 + n;
    }
    return { tag, head, len, start: at + head, end: at + head + len };
  }
  const outer = readTLV(spkiDer, 0);
  const first = readTLV(spkiDer, outer.start);
  const second = readTLV(spkiDer, first.end);
  if (second.tag !== 0x03) return spkiDer;
  return spkiDer.subarray(second.start + 1, second.end); // 跳过 unused bits
}

function keyIdentifier(spkiDer) {
  return crypto.createHash('sha1').update(publicKeyBits(spkiDer)).digest();
}

function randomSerial() {
  const buf = crypto.randomBytes(16);
  buf[0] &= 0x7f;
  if (buf[0] === 0) buf[0] = 1;
  return buf;
}

function pem(base64Body, label) {
  const lines = [];
  const text = base64Body.toString('base64');
  for (let i = 0; i < text.length; i += 64) lines.push(text.slice(i, i + 64));
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

// ---------------- 证书对象 ----------------

class CertAuthority {
  constructor(opts) {
    const o = opts || {};
    this.dir = o.dir;
    this.org = o.org || 'Lvpaopao';
    this.caDays = o.caDays || 3650;
    this.leafDays = o.leafDays || 825;
    this.hosts = new Map();
    this.ca = null;
    this.leafKey = null;
  }

  /** 读取已有的 CA；没有就先生成（同步，进程启动时调一次） */
  load() {
    fs.mkdirSync(this.dir, { recursive: true });
    const keyPath = path.join(this.dir, 'ca.key.pem');
    const certPath = path.join(this.dir, 'ca.crt.pem');
    if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
      try {
        const keyPem = fs.readFileSync(keyPath, 'utf8');
        const certPem = fs.readFileSync(certPath, 'utf8');
        const cert = new crypto.X509Certificate(certPem);
        const notAfter = Date.parse(cert.validTo);
        if (notAfter > Date.now() + 30 * 24 * 3600 * 1000) {
          const spki = cert.publicKey.export({ type: 'spki', format: 'der' });
          this.ca = {
            keyPem,
            certPem,
            cert,
            der: cert.raw,
            serial: cert.serialNumber,
            ski: keyIdentifier(spki)
          };
          return this;
        }
      } catch (e) {
        // 文件坏了就重新生成
      }
    }
    this.generate();
    return this;
  }

  generate() {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    const subject = name('绿泡泡下载器 本地根证书', this.org);
    const serial = randomSerial();
    const now = new Date();
    const notBefore = new Date(now.getTime() - 24 * 3600 * 1000);
    const notAfter = new Date(now.getTime() + this.caDays * 24 * 3600 * 1000);
    const ski = keyIdentifier(spki);

    const tbs = seq([
      contextTag(0, integerFromNumber(2), true),
      integer(serial),
      algorithm(),
      subject,
      seq([timeValue(notBefore), timeValue(notAfter)]),
      subject,
      spki,
      contextTag(3, seq([
        extension(OID.basicConstraints, true, seq([bool(true)])),
        extension(OID.keyUsage, true, bitString(Buffer.from([0x86]), 1)),
        extension(OID.subjectKeyId, false, octetString(ski))
      ]), true)
    ]);
    const signature = crypto.sign('sha256', tbs, privateKey);
    const der = seq([tbs, algorithm(), bitString(signature, 0)]);
    const certPem = pem(der, 'CERTIFICATE');

    fs.writeFileSync(path.join(this.dir, 'ca.key.pem'), keyPem, { mode: 0o600 });
    fs.writeFileSync(path.join(this.dir, 'ca.crt.pem'), certPem);
    this.ca = {
      keyPem,
      certPem,
      cert: new crypto.X509Certificate(certPem),
      der,
      serial: serial.toString('hex'),
      ski
    };
    this.hosts.clear();
    return this;
  }

  get ready() {
    return !!(this.ca && this.ca.keyPem);
  }

  get certPem() {
    return this.ca ? this.ca.certPem : '';
  }

  get certPath() {
    return path.join(this.dir, 'ca.crt.pem');
  }

  get keyPath() {
    return path.join(this.dir, 'ca.key.pem');
  }

  /** 指纹用来让用户在系统证书列表里核对：AA:BB:… */
  get fingerprint() {
    return this.ca ? String(this.ca.cert.fingerprint256 || '') : '';
  }

  get validTo() {
    return this.ca ? this.ca.cert.validTo : '';
  }

  /** 复用一把叶子私钥，只换证书，省掉每个域名的密钥生成时间 */
  leafPrivateKey() {
    if (!this.leafKey) {
      this.leafKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    }
    return this.leafKey;
  }

  /** 给域名签一张证书，返回 { key, cert, secureContext } */
  certForHost(hostname) {
    const host = String(hostname || '').trim().toLowerCase();
    if (!host) throw new Error('缺少域名');
    if (this.hosts.has(host)) return this.hosts.get(host);
    if (!this.ready) this.load();

    const { privateKey, publicKey } = this.leafPrivateKey();
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    const now = new Date();
    const notBefore = new Date(now.getTime() - 24 * 3600 * 1000);
    const notAfter = new Date(now.getTime() + this.leafDays * 24 * 3600 * 1000);
    const serial = randomSerial();
    const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
    const sanParts = [];
    if (isIp) sanParts.push(contextTag(7, Buffer.from(host.split('.').map((x) => Number(x)))));
    else sanParts.push(contextTag(2, Buffer.from(host, 'ascii')));
    const ski = keyIdentifier(spki);
    const caKey = crypto.createPrivateKey(this.ca.keyPem);

    const tbs = seq([
      contextTag(0, integerFromNumber(2), true),
      integer(serial),
      algorithm(),
      this.issuerNameDer(),
      seq([timeValue(notBefore), timeValue(notAfter)]),
      name(host, this.org),
      spki,
      contextTag(3, seq([
        extension(OID.basicConstraints, true, seq([])),
        extension(OID.keyUsage, true, bitString(Buffer.from([0xa0]), 5)),
        extension(OID.extKeyUsage, false, seq([oid(OID.serverAuth)])),
        extension(OID.subjectAltName, false, seq(sanParts)),
        extension(OID.subjectKeyId, false, octetString(ski)),
        extension(OID.authorityKeyId, false, seq([contextTag(0, this.ca.ski)]))
      ]), true)
    ]);
    const signature = crypto.sign('sha256', tbs, caKey);
    const der = seq([tbs, algorithm(), bitString(signature, 0)]);
    const certPem = pem(der, 'CERTIFICATE');
    const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const chainPem = `${certPem}${this.ca.certPem}`;

    const out = {
      key: keyPem,
      cert: chainPem,
      certOnly: certPem,
      secureContext: require('tls').createSecureContext({ key: keyPem, cert: chainPem })
    };
    this.hosts.set(host, out);
    if (this.hosts.size > 500) {
      // 只保留最近签发的 200 个，避免长期运行内存膨胀
      const keys = Array.from(this.hosts.keys()).slice(0, 300);
      for (const k of keys) this.hosts.delete(k);
    }
    return out;
  }

  /** 签发者名字必须和 CA 证书里的 subject 完全一致，直接从 CA 的 TBSCertificate 里抠出来 */
  issuerNameDer() {
    if (this._issuer) return this._issuer;
    const der = this.ca.der;
    // Certificate ::= SEQ { tbs, alg, sig }；tbs ::= SEQ { [0] ver, serial, alg, issuer, ... }
    function readTLV(buf, at) {
      const tag = buf[at];
      let len = buf[at + 1];
      let head = 2;
      if (len & 0x80) {
        const n = len & 0x7f;
        len = 0;
        for (let i = 0; i < n; i += 1) len = len * 256 + buf[at + 2 + i];
        head = 2 + n;
      }
      return { tag, start: at + head, end: at + head + len };
    }
    const cert = readTLV(der, 0);
    const tbs = readTLV(der, cert.start);
    let at = tbs.start;
    const version = readTLV(der, at);
    at = version.end;
    const serial = readTLV(der, at);
    at = serial.end;
    const sigAlg = readTLV(der, at);
    at = sigAlg.end;
    const issuer = readTLV(der, at); // 0x30
    this._issuer = der.subarray(at, issuer.end);
    return this._issuer;
  }

  /** 删除 CA（用户在界面点「撤销证书」时用；不碰系统证书库） */
  reset() {
    for (const p of [this.keyPath, this.certPath]) {
      try { fs.unlinkSync(p); } catch (e) { /* 不存在就算了 */ }
    }
    this.ca = null;
    this._issuer = null;
    this.hosts.clear();
  }
}

module.exports = { CertAuthority };
