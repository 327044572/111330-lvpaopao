'use strict';

/**
 * 从微信小程序窗口里读当前在播的「剧名 + 第几集」。
 *
 * 绿泡泡短剧的接口走微信内部通道（wx.operateWXData），不经过系统代理，
 * 嗅探抓不到剧名；但小程序窗口是 Chromium 窗口，UI Automation 能读到
 * 屏幕上那些文本：`第3集` 这条文本正上方 22px 就是剧名。
 *
 * 这里起一个常驻 PowerShell 子进程连续读窗口文本（没有固定间隔，读完马上再读），
 * 文本变化时才吐一行 JSON。拿不到就把上一次的好值保留一小会儿，
 * 免得切集的一瞬间把标题清空。
 */

const path = require('path');
const { spawn } = require('child_process');
const { parseProgressText, isNoiseDramaTitle, decodeUnicodeEscapes } = require('./titleparse');

const KEEP_MS = 15000;   // 窗口读不到时，旧值最多沿用这么久
const NULL_CLEAR_MS = 1500; // 连续读到无剧名（退回首页/关窗）超过 1.5s 立即清空旧剧名，防止切新剧第1集串归旧剧（#1984）
const RETRY_MS = 5000;   // 子进程意外退出后的重启间隔

class WindowTitles {
  constructor(options) {
    const opts = options || {};
    this.log = typeof opts.log === 'function' ? opts.log : () => {};
    this.script = opts.script || path.join(__dirname, 'windowtitle.ps1');
    this.child = null;
    this.buf = '';
    this.state = null;      // { drama, episode, ep, at }
    this._nullSince = 0;    // 连续读到 {"drama":null} 的起始时刻
    this.onChange = null;   // 剧名/集数变了就回调，用来补上刚抓到、当时还没标题的记录
    this.running = false;
    this.retryTimer = null;
    this.supported = process.platform === 'win32';
    this.lastError = '';
  }

  start() {
    if (!this.supported || this.running) return false;
    this.running = true;
    this.spawnChild();
    return true;
  }

  stop() {
    this.running = false;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.killChild();
    this.state = null;
    this._nullSince = 0;
    this.buf = '';
  }

  killChild() {
    const child = this.child;
    this.child = null;
    if (!child) return;
    try { child.stdin.end(); } catch (e) { /* ignore */ }
    try { child.kill(); } catch (e) { /* ignore */ }
  }

  spawnChild() {
    let child;
    try {
      child = spawn('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-File', this.script
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      this.lastError = (err && err.message) || String(err);
      this.log(`读窗口标题的进程起不来：${this.lastError}`);
      this.scheduleRetry();
      return;
    }
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.onData(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      const text = String(chunk || '').trim();
      if (!text) return;
      // PowerShell 的进度/警告只会刷屏，只在确实是错误时记一行
      if (/error|exception|失败/i.test(text)) this.log(`读窗口标题：${text.slice(0, 200)}`);
    });
    child.on('error', (err) => {
      this.lastError = (err && err.message) || String(err);
      this.log(`读窗口标题的进程出错：${this.lastError}`);
    });
    child.on('exit', (code) => {
      if (this.child === child) this.child = null;
      if (!this.running) return;
      this.lastError = `读窗口标题的进程退出（${code}）`;
      this.scheduleRetry();
    });
    this.lastError = '';
  }

  scheduleRetry() {
    if (!this.running || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.running && !this.child) this.spawnChild();
    }, RETRY_MS);
    if (this.retryTimer.unref) this.retryTimer.unref();
  }

  onData(chunk) {
    this.buf += String(chunk || '');
    if (this.buf.length > 65536) this.buf = this.buf.slice(-8192);
    let idx = this.buf.indexOf('\n');
    while (idx >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (line) this.onLine(line);
      idx = this.buf.indexOf('\n');
    }
  }

  onLine(line) {
    let data;
    try { data = JSON.parse(line); } catch (e) { return; }
    if (!data || !data.drama) {
      // 切集瞬间的短暂空白保留旧值，但连续 >= NULL_CLEAR_MS 无剧名（已退回首页/切剧）则清空旧剧名
      const now = Number(data && data.ts) || Date.now();
      if (!this._nullSince) this._nullSince = now;
      else if (this.state && now - this._nullSince >= NULL_CLEAR_MS) {
        this.state = null;
      }
      return;
    }
    this._nullSince = 0;
    const rawDrama = decodeUnicodeEscapes(data.drama).trim();
    if (!rawDrama) return;
    // 选集栏里的数字、进度文案（「观看至5集 共47集」）、UI 按钮词不能顶掉真剧名（#300/#302）
    const prog = parseProgressText(rawDrama);
    const drama = prog.matched ? prog.stripped : rawDrama;
    if (!drama || isNoiseDramaTitle(drama)) return;
    let episode = decodeUnicodeEscapes(data.episode || '').trim();
    let ep = Number(data.ep) || 0;
    if (!ep && prog.ep > 0) {
      ep = prog.ep;
      if (!episode) episode = `第${ep}集`;
    }
    const rawTotal = Math.max(0, Number(data.totalEps) || prog.totalEps || 0);
    // 子进程带上读窗口的时刻；用它判断「抓包之后窗口是否重新读过」，
    // 比按收到这行的时间算更准（扫描本身可能花几十毫秒）
    const at = Number(data.ts) || Date.now();
    const prev = this.state;
    const prevTotal = (prev && prev.drama === drama && prev.totalEps > 0) ? prev.totalEps : 0;
    const totalEps = Math.max(rawTotal, prevTotal);
    const changed = !prev || prev.drama !== drama || prev.episode !== episode || prev.ep !== ep || prev.totalEps !== totalEps;
    const changedAt = changed ? at : (Number(prev && prev.changedAt) || at);
    // 每读一次都更新时间：调用方要判断「抓包之后窗口是否又刷新过」；changedAt 记最近一次切集时刻
    this.state = { drama, episode, ep, totalEps, at, changedAt, pid: Number(data.pid) || 0, window: String(data.window || '') };
    if (changed && typeof this.onChange === 'function') {
      try { this.onChange(this.state); } catch (e) { /* 回调出错不影响读窗口 */ }
    }
  }

  /** 当前能用的标题；超过 KEEP_MS 没更新就当作没有 */
  current() {
    if (!this.state) return null;
    if (Date.now() - this.state.at > KEEP_MS) return null;
    return this.state;
  }

  /** 「剧名 第3集」；读不到返回空串 */
  label() {
    const cur = this.current();
    if (!cur) return '';
    return cur.episode ? `${cur.drama} ${cur.episode}` : cur.drama;
  }

  status() {
    return {
      supported: this.supported,
      running: !!this.child,
      state: this.state ? { drama: this.state.drama, episode: this.state.episode, ep: this.state.ep, totalEps: this.state.totalEps || 0 } : null,
      lastError: this.lastError
    };
  }
}

module.exports = { WindowTitles };
