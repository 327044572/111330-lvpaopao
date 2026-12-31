'use strict';

/**
 * 一键托管自动翻集状态机（非侵入式 Windows 标准输入，零进程注入）：
 * 1. 读取当前微信短剧窗口的「剧名 + 第 N 集」；
 * 2. 等待本集被缓存监听/代理抓到（超时尝试补抓，最多等 captureWaitMs）；
 * 3. 确认本集已捕获后稍作停顿（settleMs），向微信窗口发送一次下滑翻集；
 * 4. 等待窗口集号递增为第 N+1 集；若连续 2 次翻集未递增（到达尾集/遇到解锁弹窗/窗口被切走），自动停止并通知界面。
 */

const path = require('path');
const { execFile } = require('child_process');

const SCRIPT = path.join(__dirname, 'autonext.ps1');

const BG_ACTIONS = ['bg-wheel', 'bg-swipe', 'bg-down'];
const ALL_ACTIONS = ['bg-wheel', 'bg-swipe', 'bg-down', 'swipe', 'wheel'];
const ACTION_LABEL = {
  'bg-wheel': '后台静默滚轮',
  'bg-swipe': '后台静默上滑',
  'bg-down': '后台方向下键',
  swipe: '前台模拟上滑',
  wheel: '前台模拟滚轮',
  down: '前台方向下键'
};

function sendNextInput({ pid = 0, action = 'bg-wheel', windowTitle = '' } = {}) {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, reason: 'unsupported_platform' });
  }
  return new Promise((resolve) => {
    const args = [
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', SCRIPT,
      '-TargetPid', String(pid || 0),
      '-Action', String(action || 'bg-wheel')
    ];
    if (windowTitle) args.push('-TargetTitle', String(windowTitle));
    execFile('powershell.exe', args, { windowsHide: true, timeout: 10000, encoding: 'utf8' }, (err, stdout) => {
      if (err) return resolve({ ok: false, reason: err.message });
      try {
        const line = String(stdout || '').trim().split(/\r?\n/).pop() || '';
        const parsed = JSON.parse(line);
        resolve(parsed);
      } catch {
        resolve({ ok: true, action });
      }
    });
  });
}

class AutoPilot {
  constructor(options = {}) {
    this.getWindow = options.getWindow || (() => null);
    this.hasEpisode = options.hasEpisode || (() => false);
    this.tryRecover = options.tryRecover || (() => {});
    this.sendNext = options.sendNext || sendNextInput;
    this.onChange = typeof options.onChange === 'function' ? options.onChange : () => {};
    this.log = typeof options.log === 'function' ? options.log : () => {};

    this.running = false;
    this.drama = '';
    this.startEp = 0;
    this.lastEp = 0;
    this.totalEps = 0;
    this.maxEpisodes = 100;
    this.flippedCount = 0;
    this.message = '';
    this._timer = null;
    this._stepBusy = false;
    this._epSeenAt = 0;
    this._windowMissingSince = 0;
    this._waitAdvanceFrom = 0;
    this._waitAdvanceSince = 0;
    this._stuckRetries = 0;
    this.advanceWaitMs = Math.max(1000, Number(options.advanceWaitMs) || 4500);
    this.windowMissingLimitMs = Math.max(1000, Number(options.windowMissingLimitMs) || 12000);
    this._allowMouseFallback = false;
    this._actions = BG_ACTIONS;
    this._preferredAction = 'bg-wheel';
    this._lastActionSent = 'bg-wheel';
  }

  start({ maxEpisodes = 100, allowMouseFallback = false } = {}) {
    if (this.running) return this.status();
    const cur = this.getWindow();
    if (!cur || !cur.drama || !cur.ep) {
      const err = new Error('未检测到微信短剧播放窗口：请先在微信里打开绿泡泡短剧并进入第 1 集，让窗口可见后再点「自动翻集」');
      err.code = 'NO_WINDOW';
      throw err;
    }
    this.running = true;
    this.drama = cur.drama;
    this.startEp = cur.ep;
    this.lastEp = cur.ep;
    this.totalEps = Math.max(0, Number(cur.totalEps) || 0);
    this.maxEpisodes = Math.max(2, Math.min(500, Number(maxEpisodes) || 100));
    this.flippedCount = 0;
    this._epSeenAt = Date.now();
    this._windowMissingSince = 0;
    this._waitAdvanceFrom = 0;
    this._waitAdvanceSince = 0;
    this._stuckRetries = 0;
    this._allowMouseFallback = !!allowMouseFallback;
    this._actions = this._allowMouseFallback ? ALL_ACTIONS : BG_ACTIONS;
    this._preferredAction = this._actions[0];
    this._lastActionSent = this._actions[0];
    const totalText = this.totalEps ? ` / 共 ${this.totalEps} 集` : '';
    this.message = `已开启后台静默托管（不碰鼠标）：《${this.drama}》从第 ${this.startEp} 集${totalText}开始`;
    this.log(this.message);
    this.onChange(this.status());

    this._timer = setInterval(() => this._tick(), 600);
    return this.status();
  }

  stop(reason = '') {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    const wasRunning = this.running;
    this.running = false;
    this._stepBusy = false;
    this._windowMissingSince = 0;
    if (reason) this.message = reason;
    else if (wasRunning) this.message = `已停止托管（共自动翻集 ${this.flippedCount} 次，停在第 ${this.lastEp} 集）`;
    if (wasRunning) {
      this.log(this.message);
      this.onChange(this.status());
    }
    return this.status();
  }

  status() {
    return {
      running: this.running,
      drama: this.drama,
      startEp: this.startEp,
      lastEp: this.lastEp,
      totalEps: this.totalEps,
      maxEpisodes: this.maxEpisodes,
      flippedCount: this.flippedCount,
      message: this.message
    };
  }

  async _tick() {
    if (!this.running || this._stepBusy) return;
    this._stepBusy = true;
    try {
      const now = Date.now();
      const cur = this.getWindow();
      if (!cur || !cur.drama || !cur.ep) {
        if (!this._windowMissingSince) {
          this._windowMissingSince = now;
          this.message = '暂未识别到剧集画面（可能遇到上滑广告/解锁弹窗或窗口被遮挡），本插件不支持自动跳过广告，请手动处理并返回剧集页…';
          this.onChange(this.status());
        } else if (now - this._windowMissingSince > this.windowMissingLimitMs) {
          this.stop('微信短剧窗口离开剧集画面超过 12 秒（可能停在广告/解锁页或窗口已关闭），托管自动停止；手动划过广告进入下一集后再点「一键自动翻集」即可续跑');
        }
        return;
      }
      this._windowMissingSince = 0;

      if (cur.drama !== this.drama) {
        this.stop(`检测到切换到了另一部剧《${cur.drama}》，托管自动停止`);
        return;
      }

      if (cur.totalEps && cur.totalEps > this.totalEps) {
        this.totalEps = cur.totalEps;
      }

      if (cur.ep !== this.lastEp) {
        if (this._waitAdvanceFrom > 0 && cur.ep > this._waitAdvanceFrom && this._lastActionSent) {
          this._preferredAction = this._lastActionSent;
        }
        this.lastEp = cur.ep;
        this._epSeenAt = now;
        this._waitAdvanceFrom = 0;
        this._waitAdvanceSince = 0;
        this._stuckRetries = 0;
        const tot = this.totalEps ? `/${this.totalEps}` : '';
        this.message = `正在等待第 ${cur.ep}${tot} 集捕获…（已翻 ${this.flippedCount} 集）`;
        this.onChange(this.status());
      }

      if (this.flippedCount >= this.maxEpisodes) {
        this.stop(`已达到设定上限（${this.maxEpisodes} 集），托管自动完成`);
        return;
      }

      // 若正在等上一次翻集动作生效：依次轮换后台静默手势（bg-wheel → bg-swipe → bg-down），全程不碰物理鼠标
      if (this._waitAdvanceFrom > 0 && cur.ep === this._waitAdvanceFrom) {
        if (now - this._waitAdvanceSince < this.advanceWaitMs) return;
        this._stuckRetries += 1;
        const pool = this._actions || BG_ACTIONS;
        if (this._stuckRetries >= pool.length) {
          this.stop(`第 ${cur.ep} 集尝试后台静默滚轮/上滑/方向键后未再切集（可能已到最后一集，或遇到上滑广告/看广告解锁弹窗）；本插件不支持自动跳过广告，请在微信里手动划过或完成解锁进入下一集后，再点「一键自动翻集」继续`);
          return;
        }
        const curIdx = Math.max(0, pool.indexOf(this._lastActionSent));
        const nextAction = pool[(curIdx + 1) % pool.length];
        this._lastActionSent = nextAction;
        this.message = `第 ${cur.ep} 集未切过去，改用「${ACTION_LABEL[nextAction] || nextAction}」重试（不碰鼠标）…`;
        this.onChange(this.status());
        this._waitAdvanceSince = now;
        const retryRes = await this.sendNext({ pid: cur.pid || 0, action: nextAction, windowTitle: cur.window || '' });
        if (!this.running || this._waitAdvanceFrom !== cur.ep) return;
        // 以动作真正发送完成的时间起算，避免 PowerShell 启动耗时挤占等待窗口（#348）
        this._waitAdvanceSince = Date.now();
        this.log(`翻集重试 action=${nextAction} ok=${!!(retryRes && retryRes.ok)} bg=${retryRes && retryRes.background} target=${(retryRes && retryRes.target) || '-'} rect=${(retryRes && retryRes.rect) || '-'}`);
        return;
      }

      const captured = this.hasEpisode(cur.drama, cur.ep);
      const isLastEp = this.totalEps > 0 && cur.ep >= this.totalEps;
      const stayedMs = now - this._epSeenAt;
      const waitLimitMs = isLastEp ? 10000 : 5500;

      if (!captured && stayedMs < waitLimitMs) {
        if ((cur.ep === 1 && stayedMs >= 600) || stayedMs >= 2600) {
          try { this.tryRecover(cur); } catch {}
        }
        return;
      }

      // 到达最后一集时不再多翻；若仍未捕获则明确提醒用户而不是误报「托管自动完成」
      if (isLastEp) {
        if (!captured) {
          try { this.tryRecover(cur); } catch {}
          if (!this.hasEpisode(cur.drama, cur.ep)) {
            this.stop(`已到达最后一集（第 ${cur.ep}/${this.totalEps} 集），但本集尚未捕获，请拖动进度条或点「读取最近缓存」`);
            return;
          }
        }
        this.stop(`已到达最后一集（第 ${cur.ep}/${this.totalEps} 集），托管自动完成`);
        return;
      }

      // 已捕获（或等满 5.5 秒仍无新流），再稳定 1 秒后切下一集
      if (captured && stayedMs < 1300) return;

      const action = this._preferredAction || 'bg-wheel';
      this._lastActionSent = action;
      this._waitAdvanceFrom = cur.ep;
      this._waitAdvanceSince = now;
      this.flippedCount += 1;
      const tot = this.totalEps ? `/${this.totalEps}` : '';
      this.message = `第 ${cur.ep}${tot} 集${captured ? '已捕获' : '已跳过'}，正在${ACTION_LABEL[action] || '后台切换'}到第 ${cur.ep + 1} 集（不碰鼠标）…`;
      this.onChange(this.status());
      const res = await this.sendNext({ pid: cur.pid || 0, action, windowTitle: cur.window || '' });
      if (!this.running) return;
      if (this._waitAdvanceFrom === cur.ep) this._waitAdvanceSince = Date.now();
      this.log(`翻集发送 ep=${cur.ep} action=${action} ok=${!!(res && res.ok)} bg=${res && res.background} target=${(res && res.target) || '-'} rect=${(res && res.rect) || '-'}`);
      if (!res || !res.ok) {
        const reasonText = res && res.reason === 'window_minimized'
          ? '微信短剧窗口已最小化，请还原显示在桌面上（可放在一旁，不必抢焦点）'
          : ((res && res.reason) || '未找到窗口');
        this.stop(`无法向微信短剧窗口发送翻集指令（${reasonText}），托管已停止`);
      }
    } finally {
      this._stepBusy = false;
    }
  }
}

module.exports = { AutoPilot, sendNextInput };
