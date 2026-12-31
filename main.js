'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { createApp } = require('./kit/main/app');
const wechat = require('./lib/wechat');
const media = require('./lib/media');

// 这个插件就是给绿泡泡短剧用的：没手动解绑之前，默认就绑着它
const DEFAULT_BIND = { appid: 'wx404dde55fb12df78', name: '绿泡泡短剧' };
const hls = require('./lib/hls');
const titles = require('./lib/titles');
const fetchFile = require('./lib/fetchfile');
const naming = require('./lib/naming');
const { CertAuthority } = require('./lib/cert');
const { SniffProxy } = require('./lib/proxy');
const { SystemProxy } = require('./lib/sysproxy');
const { WindowTitles } = require('./lib/windowtitle');
const { cleanDramaTitle, isNoiseDramaTitle, parseEpisodeLabel, decodeUnicodeEscapes } = require('./lib/titleparse');
const { EpisodeIndex } = require('./lib/episodeindex');
const { EpisodeMemo } = require('./lib/episodememo');
const { WeChatCacheWatcher, parseUrlTimestamps, compareEntryAsc, formatClock, shortAssetTag, toCaptureRecord } = require('./lib/cachewatcher');
const { AutoPilot } = require('./lib/autopilot');

const MAX_CAPTURES = 600;
const COVER_KEEP_MS = 10 * 60 * 1000;   // 窗口读不到剧名时，最近一张封面最多沿用这么久
const SETTLE_MS = 650;                  // 窗口停旧集无主时新到的视频先等片刻，确认不是正在切集
const STALE_WINDOW_MS = 1500;           // 窗口停在同一集超过这么久仍没抓到本集，新请求先等确认

module.exports = createApp({
  title: '绿泡泡下载器',
  page: 'ui/index.html',
  width: 1080,
  height: 760,
  minWidth: 920,
  minHeight: 620,
  tools: [],
  settings: {
    wxDir: '',
    exportDir: '',
    keepFolder: true,
    sniffMode: 'cache',
    cacheDir: '',
    autopilotMax: 100,
    sniffPort: 8899,
    sniffLan: false,
    captureImages: false,
    sniffPrefix: '',
    sniffPrefixLocked: false,
    autoDownload: false,
    autoDownloadQ: '',
    bindAppid: '',
    bindName: '',
    bindOnly: true,
    bindCleared: false
  },
  setup(app) {
    // 扫描结果留在插件进程里，界面按页来取，不把几万条记录来回搬
    let scan = { root: '', at: 0, items: [], truncated: false, error: '' };

    // ---------------- 短剧嗅探 ----------------

    const certDir = path.join(app.dataDir, 'cert');
    const cert = new CertAuthority({ dir: certDir });
    const sysProxy = new SystemProxy({ backupFile: path.join(app.dataDir, 'sysproxy-backup.json') });

    // 嗅探自己的日志：出问题时用户能直接把这段发给开发，不用靠复述界面文字
    const logDir = path.join(app.dataDir, 'logs');
    const logFile = path.join(logDir, 'sniff.log');
    function logLine(scope, text) {
      const line = `${new Date().toISOString()} [${scope}] ${text}`;
      try {
        fs.mkdirSync(logDir, { recursive: true });
        if (fs.existsSync(logFile) && fs.statSync(logFile).size > 2 * 1024 * 1024) {
          fs.renameSync(logFile, `${logFile}.1`);
        }
        fs.appendFileSync(logFile, `${line}\n`);
      } catch (e) { /* 日志写不进去不影响功能 */ }
      app.log(line);
    }
    function logTail(limit) {
      try {
        const lines = fs.readFileSync(logFile, 'utf8').split('\n');
        return lines.slice(-Math.max(20, Number(limit) || 200)).join('\n');
      } catch (e) {
        return '';
      }
    }

    // 剧名/集数从微信小程序窗口里读：接口走微信内部通道，只有屏幕上有
    const windowTitles = new WindowTitles({ log: (text) => logLine('title', text) });
    let lastWindowLabel = '';

    const sniff = {
      running: false,
      mode: 'cache',
      proxy: null,
      port: 0,
      lan: false,
      captures: [],
      byId: new Map(),
      byUrl: new Map(),    // 完整地址（带当次签名）→ 记录 id
      byKey: new Map(),    // 去掉时效签名后的文件地址 → 记录 id（同一个文件换签名还是同一条）
      byAssetKey: new Map(), // 腾讯云点播片源 <host>/<fileId> → 记录 id（同集不同清晰度合并升级，防串号）
      broken: new Set(),   // 握手就失败的域名，之后直接透传
      titles: new Map(),   // 播放地址 → 剧名/集名（从接口 JSON 里认）
      coverByDrama: new Map(),  // 剧名 → 这部剧当前选定的封面图
      coverCandidates: new Map(), // 剧名 → 候选封面列表（最多 12 张，供「换一张」切换）
      coverLocked: new Map(),   // 剧名 → 用户手动选定后锁定，防止后台推荐流覆盖
      coverRecent: [],          // 全局最近抓到的封面（最多 12 张，兼容进剧瞬间标题尚未刷新时的封面）
      coverLatest: null,   // 最近一张封面（窗口读不到剧名时兜底）
      jsonDebug: 0,        // 认不出标题的接口日志最多记 30 条
      netDebug: 0,         // 绑定小程序发起的请求最多记 200 条（只写主机名，用来找接口）
      lastError: '',
      startedAt: 0
    };

    // 集号只有窗口上有，而小程序又会提前预载下一集：
    // 不能照抓包那一刻的标题给号，得按「窗口真正切到这一集」来对号。
    const episodes = new EpisodeIndex();

    // 看过一遍的集缓存在本机，再播时可能完全没有网络请求：
    // 把认过号的地址与 mediaKey→剧名/集号 映射持久化落盘，重开插件点「读取最近缓存」也能还原剧名与集号。
    const memo = new EpisodeMemo({ storePath: path.join(app.dataDir, 'episode-memo.json') });

    let windowChanges = 0;
    let windowChangedAt = 0;
    let lastWindowKey = '';
    let settleTimer = null;
    let settleTarget = null;

    function lockedPrefix() {
      if (app.settings.get('sniffPrefixLocked') !== true) return '';
      return String(app.settings.get('sniffPrefix') || '').trim();
    }

    function clearSettle() {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = null;
      settleTarget = null;
    }

    function scheduleSettle(state) {
      if (!state || !state.drama || !state.ep) return;
      if (settleTimer && settleTarget && settleTarget.drama === state.drama && settleTarget.ep === state.ep) return;
      clearSettle();
      const want = { drama: state.drama, episode: state.episode, ep: state.ep };
      settleTarget = want;
      settleTimer = setTimeout(() => {
        settleTimer = null;
        settleTarget = null;
        const cur = windowTitles.current();
        if (!cur || cur.drama !== want.drama || cur.ep !== want.ep) return;
        const chosenId = episodes.flushSettling(want.drama, want.ep, Date.now());
        if (!chosenId) return;
        const item = sniff.byId.get(chosenId);
        if (item && !item.done && !item.title) {
          setTitle(item, `${want.drama} ${want.episode}`);
          runAutoDownload();
        }
      }, SETTLE_MS);
    }

    function demoteToPending(id) {
      const other = sniff.byId.get(id);
      if (!other || other.done) return;
      autoPending = autoPending.filter((x) => x.id !== other.id);
      other.autoDl = false;
      other.title = '';
      other.ep = 0;
      other.titleState = 'pending';
      app.emit('sniff:capture', other);
    }

    // 只用来记日志：能看清窗口什么时候切集，和抓包时间对照
    windowTitles.onChange = (state) => {
      if (!state) return;
      const cleanDrama = cleanDramaTitle(state.drama);
      if (!cleanDrama || isNoiseDramaTitle(cleanDrama)) return;
      const ep = Number(state.ep) || 0;
      const episode = decodeUnicodeEscapes(state.episode || '') || (ep ? `第${ep}集` : '');
      const safeState = Object.assign({}, state, { drama: cleanDrama, ep, episode });
      if (safeState.drama && safeState.totalEps > 0) {
        memo.rememberDramaTotal(safeState.drama, safeState.totalEps);
      }
      const winKey = `${cleanDrama}|${ep}`;
      const epChanged = winKey !== lastWindowKey;
      if (epChanged) {
        lastWindowKey = winKey;
        windowChanges += 1;
        windowChangedAt = Number(safeState.changedAt) || Date.now();
        clearSettle();
        // 切集时把先抓到的预载/待确认条目认成这一集（请求常常比标题先到）
        const adopted = episodes.adopt(cleanDrama, ep, Date.now());
        if (adopted) {
          const item = sniff.byId.get(adopted);
          if (item && !item.done) {
            setTitle(item, `${cleanDrama} ${episode}`);
            runAutoDownload();
          }
        }
      }
      const totalSuffix = safeState.totalEps ? `（共 ${safeState.totalEps} 集）` : '';
      const displayDrama = lockedPrefix() || cleanDrama;
      const label = episode ? `${displayDrama} ${episode}${totalSuffix}` : displayDrama;
      if (label !== lastWindowLabel) {
        lastWindowLabel = label;
        logLine('title', `窗口：${label}`);
        emitState();
      }
      // 这一集如果播放器用的是本地缓存，就不会有任何新请求：
      // 第 1 集先尝试从启动基线中安全补回（避免第 2 集预载抢占第 1 集），
      // 其余集等几秒确认真的没有，再按记住的地址补回列表。
      if (epChanged) {
        if (sniff.mode === 'cache' && ep === 1 && !capturedEpisode(cleanDrama, 1)) {
          recoverFromBaseline(cleanDrama, 1);
        }
        scheduleRecover(safeState);
      }
    };

    function episodeOfLabel(label) {
      const m = /第\s*(\d+)\s*集/.exec(String(label || ''));
      return m ? Number(m[1]) : 0;
    }

    /** 把「剧名 第N集」写到这一条上，同时记住地址，供下次补回 */
    function setTitle(item, label) {
      if (!item || !label) return false;
      const parsed = parseEpisodeLabel(label);
      const manual = lockedPrefix();
      const drama = manual || parsed.drama || cleanDramaTitle(item.drama);
      if (!drama || isNoiseDramaTitle(drama)) return false;
      const ep = parsed.ep || episodeOfLabel(label);
      const finalLabel = ep ? `${drama} 第${ep}集` : drama;
      item.title = finalLabel;
      item.titleState = 'matched';
      item.ep = ep;
      item.drama = drama;
      item.prefixLocked = !!manual;
      item.titleAt = Date.now();
      memo.remember(item, item.titleAt);
      logLine('title', `视频 → ${finalLabel}`);
      app.emit('sniff:capture', item);
      return true;
    }

    /**
     * 抓到一条视频：窗口上这一集还没认过就是它；
     * 但如果窗口早就停在这一集（开嗅探前就在播、或本集走缓存一直没发请求），
     * 新冒出来的视频可能是用户刚点了下一集但标题还没刷新过来，先等片刻再定名；
     * 已经有主了就是预载的下一集，先挂着不定名（界面显示「等播到这一集」）。
     */
    function assignTitle(item) {
      if (!item) return false;
      if (item.title) return true;
      const state = windowTitles.current();
      const now = Date.now();
      if (state && state.drama && isNoiseDramaTitle(state.drama)) {
        return false;
      }
      if (state && state.drama && state.ep && !episodes.ownerOf(state.drama, state.ep)) {
        const refAt = Number(state.changedAt) || windowChangedAt || now;
        const shouldSettle = episodes.hasSettling(state.drama, state.ep)
          || windowChanges <= 1
          || (now - refAt > STALE_WINDOW_MS);
        if (shouldSettle) {
          episodes.defer(item, state, now);
          item.titleState = 'pending';
          scheduleSettle(state);
          return false;
        }
      }
      const verdict = episodes.note(item, state, now);
      if (verdict !== 'take') {
        item.titleState = 'pending';
        return false;
      }
      return setTitle(item, `${state.drama} ${state.episode}`);
    }

    /** 已抓到过的视频再次被请求：若之前预载误占了上一集，窗口切到本集后自动更正，打破整部剧错一位 */
    function handleExistingVideo(item, now) {
      const state = windowTitles.current();
      if (state && state.drama && state.ep && !isNoiseDramaTitle(state.drama)) {
        const res = episodes.reconcileRehit(item, state, now, {
          canDemote: (id) => {
            const x = sniff.byId.get(id);
            return !!(x && !x.done && (x.hits || 1) <= 1);
          },
          canClaim: (id) => {
            const x = sniff.byId.get(id);
            return !!(x && (!x.title || x.titleState === 'pending' || x.titleState === 'cache'));
          }
        });
        if (res.action === 'reassigned' || res.action === 'reclaimed') {
          if (res.demotedId) demoteToPending(res.demotedId);
          if (res.fromEp) memo.forget(state.drama, res.fromEp, item.url, item.mediaKey);
          if (!item.done) {
            autoPending = autoPending.filter((x) => x.id !== item.id);
            item.autoDl = false;
            setTitle(item, `${state.drama} ${state.episode}`);
            const msg = res.action === 'reassigned'
              ? `更正集号：第${res.fromEp}集 → ${state.drama} ${state.episode}（切集后重请求确认是本集）`
              : (res.demotedId
                ? `夺回集号：${state.drama} ${state.episode}（抢跑预载已退回待定）`
                : `认领集号：${state.drama} ${state.episode}（未定名条目重请求确认）`);
            logLine('title', msg);
            runAutoDownload();
          } else {
            logLine('title', `集号占用更正：${state.drama} ${state.episode} 实为已下载的那条（防止后续集继续错位）`);
          }
          return true;
        }
      }
      if (!item.title || item.titleState === 'cache') {
        if (item.titleState === 'cache') item.title = '';
        assignTitle(item);
        runAutoDownload();
        return true;
      }
      return false;
    }

    // ---------------- 缓存播放的集：补回列表 ----------------

    // 播放器把看过的集缓存在本机，再播时可能一条请求都不发。窗口切到这一集后等几秒，
    // 如果还是没有任何新记录，就把之前记住的地址补回列表（用户不用重新拖一遍）。
    let recoverTimer = null;
    let lastMissLabel = '';

    function capturedEpisode(drama, ep) {
      const manual = lockedPrefix();
      return sniff.captures.find((it) => it.ep === ep
        && (it.drama === drama
          || (manual && it.drama === manual)
          || String(it.title || '').startsWith(`${drama} `)
          || (manual && String(it.title || '').startsWith(`${manual} `)))) || null;
    }

    function buildMemoItem(snap, drama, ep, label) {
      const now = Date.now();
      return {
        id: crypto.createHash('sha1').update(`memo|${drama}|${ep}`).digest('hex').slice(0, 12),
        kind: snap.kind,
        label: media.KIND[snap.kind] || '视频',
        url: snap.url,
        host: snap.host,
        hostname: snap.hostname,
        tail: snap.tail,
        title: label,
        titleState: 'matched',
        ep,
        drama,
        contentType: snap.contentType,
        size: snap.size,
        at: now,
        lastAt: now,
        hits: 1,
        done: false,
        saved: '',
        appid: snap.appid,
        appName: media.appNameOf(snap.appid),
        referer: snap.referer,
        headers: {
          referer: snap.headers.referer,
          'user-agent': snap.headers['user-agent'],
          cookie: snap.headers.cookie,
          origin: snap.headers.origin
        },
        titleAt: now,
        fromMemo: true,
        memoAt: snap.at,
        memoStale: now - snap.at > 30 * 60 * 1000
      };
    }

    function unattributedBaselineVideos(drama, now = Date.now()) {
      if (sniff.mode !== 'cache' || !cacheWatcher || typeof cacheWatcher.recentBaselineVideos !== 'function') return [];
      const d = cleanDramaTitle(drama);
      return cacheWatcher.recentBaselineVideos({ sinceMs: 0, nowMs: now })
        .filter((e) => {
          if (sniff.byUrl.has(e.url) || (e.mediaKey && sniff.byKey.has(e.mediaKey))) return false;
          const hit = findMemoByMediaKey(e.mediaKey);
          const hitDrama = hit ? cleanDramaTitle(hit.drama) : '';
          if (d && hitDrama && hitDrama !== d) return false;
          return true;
        });
    }

    function vodStreamPrefix(url) {
      try {
        const u = new URL(String(url || ''));
        const seg = u.pathname.split('/').filter(Boolean)[0] || '';
        return `${u.host.toLowerCase()}/${seg.toLowerCase()}`;
      } catch {
        return '';
      }
    }

    /**
     * 免代理缓存模式启动前若已有未过期的缓存直链，其直链会被写进启动基线而不触发新事件；
     * 仅在确定归属时补回：
     * 1) memo 精确命中本剧本集（不限 3 分钟窗口）；
     * 2) 第 1 集启动前 3 分钟内仅有 1 条未归属缓存视频；
     * 3) 第 1 集启动前 3 分钟内恰好有 2 条同源且签发间隔 <= 20s 的未归属视频（微信播第1集时顺带预载第2集，#1984）：
     *    早签发的归第1集，晚签发的挂为第1集期间预载，切到第2集自动对号，彻底消除「第1集抓不到 + 全剧错一位」。
     */
    function recoverFromBaseline(drama, ep) {
      if (sniff.mode !== 'cache' || !cacheWatcher || typeof cacheWatcher.recentBaselineVideos !== 'function') return null;
      const d = cleanDramaTitle(drama);
      const n = Number(ep) || 0;
      if (!d || isNoiseDramaTitle(d) || !n) return null;
      if (capturedEpisode(d, n) || episodes.ownerOf(d, n)) return null;
      const now = Date.now();
      const baseList = cacheWatcher.recentBaselineVideos({ sinceMs: 0, nowMs: now })
        .filter((e) => !sniff.byUrl.has(e.url) && (!e.mediaKey || !sniff.byKey.has(e.mediaKey)));
      if (!baseList.length) return null;

      let chosen = null;
      let preloadNext = null;
      let reason = '';
      for (const e of baseList) {
        const hit = findMemoByMediaKey(e.mediaKey);
        if (hit && cleanDramaTitle(hit.drama) === d && Number(hit.ep) === n) {
          chosen = e;
          reason = 'memo-baseline';
          break;
        }
      }
      if (!chosen && n === 1) {
        const minTs = Math.max(0, (sniff.startedAt || now) - 180 * 1000);
        const candidates = baseList.filter((e) => {
          if (!e.issuedAtMs || e.issuedAtMs < minTs) return false;
          const hit = findMemoByMediaKey(e.mediaKey);
          if (hit && cleanDramaTitle(hit.drama) && cleanDramaTitle(hit.drama) !== d) return false;
          return true;
        }).sort(compareEntryAsc);
        if (candidates.length === 1) {
          chosen = candidates[0];
          reason = 'single-recent-baseline';
        } else if (candidates.length === 2) {
          const gapMs = Math.abs((candidates[1].issuedAtMs || 0) - (candidates[0].issuedAtMs || 0));
          const p0 = vodStreamPrefix(candidates[0].url);
          const p1 = vodStreamPrefix(candidates[1].url);
          if (p0 && p0 === p1 && gapMs <= 20 * 1000) {
            chosen = candidates[0];
            preloadNext = candidates[1];
            reason = 'ep1-with-preload-baseline';
          } else {
            logLine('cache', `第1集启动基线有 ${candidates.length} 条近 3 分钟未归属缓存，暂不猜测；可拖动进度条或点「读取最近缓存」`);
          }
        } else if (candidates.length > 2) {
          logLine('cache', `第1集启动基线有 ${candidates.length} 条近 3 分钟未归属缓存，暂不猜测；可拖动进度条或点「读取最近缓存」`);
        }
      }
      if (!chosen) return null;

      const label = `${d} 第${n}集`;
      pushCapture(toCaptureRecord(chosen, { historical: true }));
      const id = sniff.byUrl.get(chosen.url) || (chosen.mediaKey ? sniff.byKey.get(chosen.mediaKey) : '');
      const item = id ? sniff.byId.get(id) : null;
      if (!item) return null;
      item.fromCacheScan = false;
      setTitle(item, label);
      episodes.claim(item.drama || d, n, item.id);
      logLine('title', `补回 ${label}（启动基线缓存 ${reason}）`);

      if (preloadNext) {
        pushCapture(toCaptureRecord(preloadNext, { historical: true }));
        const nextId = sniff.byUrl.get(preloadNext.url) || (preloadNext.mediaKey ? sniff.byKey.get(preloadNext.mediaKey) : '');
        const nextItem = nextId ? sniff.byId.get(nextId) : null;
        if (nextItem && !nextItem.done) {
          nextItem.fromCacheScan = false;
          nextItem.title = '';
          nextItem.ep = 0;
          nextItem.drama = item.drama || d;
          nextItem.titleState = 'pending';
          episodes.notePreload(nextItem, item.drama || d, n, now);
          app.emit('sniff:capture', nextItem);
          logLine('title', `已将启动基线里紧随第1集的预载视频挂入待定队列（切到第2集自动对号）`);
        }
      }

      runAutoDownload();
      return { added: true, reason: 'recovered-baseline', label, id: item.id };
    }

    /**
     * 窗口停在某一集、列表里却没有这一集时，用记住的地址补回来。
     * @returns {{reason: string, added: boolean, label: string, id?: string, baselineCandidates?: number, baselineTags?: string[]}}
     */
    function recoverEpisode(state) {
      const rawDrama = cleanDramaTitle((state && state.drama) || '');
      const manual = lockedPrefix();
      const drama = manual || rawDrama;
      const ep = Number(state && state.ep) || 0;
      if (!drama || isNoiseDramaTitle(drama) || !ep) return { added: false, reason: 'no-window', label: '' };
      const label = `${drama} ${decodeUnicodeEscapes(String((state && state.episode) || '')) || `第${ep}集`}`;

      let already = capturedEpisode(drama, ep) || (rawDrama && rawDrama !== drama ? capturedEpisode(rawDrama, ep) : null);
      if (already) return { added: false, reason: 'exists', label, id: already.id };

      // 缓存模式下先强制复扫一次 data_1/data_2/data_3，避免 Windows mtime 延迟更新或 data_3 未扫导致的漏抓
      if (sniff.mode === 'cache' && cacheWatcher && cacheWatcher.running && typeof cacheWatcher.pollNow === 'function') {
        cacheWatcher.pollNow({ force: true });
        already = capturedEpisode(drama, ep) || (rawDrama && rawDrama !== drama ? capturedEpisode(rawDrama, ep) : null);
        if (already) return { added: false, reason: 'exists', label, id: already.id };
        if (episodes.hasSettling(rawDrama, ep) || episodes.hasSettling(drama, ep)) {
          return { added: false, reason: 'settling', label };
        }
      }

      // 优先检查启动基线里是否已有 memo 精确命中本剧本集、且尚未过期的最新缓存链
      const now = Date.now();
      const rawSnap = memo.get(drama, ep, now) || (rawDrama && rawDrama !== drama ? memo.get(rawDrama, ep, now) : null);
      const snapTs = rawSnap ? parseUrlTimestamps(rawSnap.url) : null;
      const snapAgeMs = rawSnap ? Math.max(0, now - (Number(rawSnap.at) || 0)) : 0;
      const snapExpired = !!(snapTs && snapTs.expiresAtMs > 0 && snapTs.expiresAtMs <= now && snapAgeMs > 60 * 1000);
      if (snapExpired && rawSnap) {
        // 记下的签名已过期（下载必 403）：不拿失效链接占住本集槽位，先看基线有没有新签名（#439 / #1984）
        memo.forget(rawSnap.drama || drama, ep, rawSnap.url, rawSnap.mediaKey || media.mediaKey(rawSnap.url));
        const fromBase = recoverFromBaseline(drama, ep) || (rawDrama && rawDrama !== drama ? recoverFromBaseline(rawDrama, ep) : null);
        if (fromBase) return fromBase;
        logLine('title', `跳过已过期记忆 ${label}（旧签名已失效，避免 403 占号导致后续集错位；拖动进度条即可重新抓取）`);
      }
      const snap = snapExpired ? null : rawSnap;
      if (!snap) {
        const fromBase = recoverFromBaseline(drama, ep) || (rawDrama && rawDrama !== drama ? recoverFromBaseline(rawDrama, ep) : null);
        if (fromBase) return fromBase;
        const unattributed = unattributedBaselineVideos(rawDrama || drama);
        const baselineTags = unattributed.slice(0, 5).map((e) => {
          const tag = shortAssetTag(e.url) || 'video';
          const clk = (e.issuedAtMs || e.expiresAtMs) ? `@${formatClock(e.issuedAtMs || e.expiresAtMs)}` : '';
          return `${tag}${clk}`;
        });
        return { added: false, reason: 'no-memo', label, expiredMemo: snapExpired, baselineCandidates: unattributed.length, baselineTags };
      }

      // 地址其实在这次会话里抓到过、只是还没对号：直接起名，不用多出一条
      const key = media.mediaKey(snap.url);
      const existingId = sniff.byUrl.get(snap.url) || (key ? sniff.byKey.get(key) : '');
      if (existingId) {
        const hit = sniff.byId.get(existingId);
        if (hit) {
          if (!hit.title) {
            setTitle(hit, label);
            episodes.claim(hit.drama, hit.ep, hit.id);
            runAutoDownload();
            logLine('title', `补回 ${label}（地址已在本次抓包里，先到后名）`);
            return { added: false, reason: 'recovered', label, id: hit.id };
          }
          return { added: false, reason: 'exists', label: hit.title || label, id: hit.id };
        }
      }

      const item = buildMemoItem(snap, drama, ep, label);
      sniff.captures.unshift(item);
      sniff.byId.set(item.id, item);
      sniff.byUrl.set(item.url, item.id);
      if (key) sniff.byKey.set(key, item.id);
      while (sniff.captures.length > MAX_CAPTURES) dropCapture(sniff.captures.pop());
      episodes.claim(drama, ep, item.id);
      logLine('title', `补回 ${label}（这集没发网络请求，用之前记下的地址）${item.memoStale ? ' 地址较旧，下载失败就先拖动进度条' : ''} ${item.url}`);
      app.emit('sniff:capture', item);
      runAutoDownload();
      return { added: true, reason: 'recovered', label, id: item.id };
    }

    function scheduleRecover(state) {
      if (!state || !state.drama || !state.ep) return;
      if (recoverTimer) clearTimeout(recoverTimer);
      const want = { drama: state.drama, episode: state.episode, ep: state.ep, at: state.at };
      recoverTimer = setTimeout(() => {
        recoverTimer = null;
        const cur = windowTitles.current();
        if (!cur || cur.drama !== want.drama || cur.ep !== want.ep) return;
        const res = recoverEpisode(want);
        if (res.reason === 'no-memo' && res.label && res.label !== lastMissLabel) {
          lastMissLabel = res.label;
          if (sniff.mode === 'cache') {
            if (res.baselineCandidates > 0) {
              const tags = Array.isArray(res.baselineTags) && res.baselineTags.length ? ` [${res.baselineTags.join(', ')}]` : '';
              logLine('title', `${res.label} 没有新的网络请求（多半是播放器缓存；启动基线里另有 ${res.baselineCandidates} 条未归属有效视频${tags}）：请点「读取最近缓存」直接导入，或在微信里拖动进度条/重新打开该集`);
            } else {
              logLine('title', `${res.label} 没有新的网络请求（多半是播放器缓存）：可先点「读取最近缓存」检查，或在微信里拖动进度条让播放器重新请求`);
            }
          } else {
            logLine('title', `${res.label} 没有新的网络请求（多半是播放器缓存）：拖动进度条才会重新请求`);
          }
        }
      }, 3500);
    }

    // ---------------- 当前剧的封面 ----------------

    function coverUrlKey(url) {
      return String(url || '').split('?')[0].toLowerCase();
    }

    function pushUniqueCover(list, cover, max = 12) {
      const k = coverUrlKey(cover.url);
      const idx = list.findIndex((c) => coverUrlKey(c.url) === k);
      if (idx >= 0) {
        list[idx] = cover;
      } else {
        list.push(cover);
        while (list.length > max) list.shift();
      }
      return list;
    }

    function candidatesForDrama(drama) {
      const out = [];
      const seen = new Set();
      const add = (c) => {
        if (!c || !c.url) return;
        const k = coverUrlKey(c.url);
        if (seen.has(k)) return;
        seen.add(k);
        out.push(c);
      };
      if (drama && sniff.coverCandidates.has(drama)) {
        for (const c of sniff.coverCandidates.get(drama)) add(c);
      }
      for (const c of sniff.coverRecent) add(c);
      return out;
    }

    /**
     * 封面图单独记一份（默认不记图片时也能记），并按剧名归好：
     * 1) 窗口不在具体某部剧（首页/推荐瀑布流，cur.drama 为空）时，绝不回退写进上一部剧，避免串封面（反馈 #245）；
     * 2) 历史缓存扫描（fromCacheScan）不覆盖已经实时抓到的本剧封面，只收进候选池；
     * 3) 用户通过「换一张」手动选定封面后锁定，防止后台推荐卡片刷新覆盖。
     */
    function rememberCover(r, url, now, appid) {
      const view = media.viewOf(url, r.contentType, r.contentLength);
      const cur = windowTitles.current();
      const drama = lockedPrefix() || cleanDramaTitle((cur && cur.drama) || '');
      const src = r.headers || {};
      const cover = {
        url,
        drama,
        host: view.host,
        tail: view.tail,
        size: view.size,
        contentType: String(r.contentType || ''),
        at: now,
        appid: String(appid || ''),
        fromCacheScan: !!r.fromCacheScan,
        referer: String(src.referer || ''),
        headers: {
          referer: String(src.referer || ''),
          'user-agent': String(src['user-agent'] || ''),
          cookie: String(src.cookie || ''),
          origin: String(src.origin || '')
        }
      };

      pushUniqueCover(sniff.coverRecent, cover, 12);
      let keptPrevious = false;

      if (drama) {
        let cand = sniff.coverCandidates.get(drama);
        if (!cand) {
          cand = [];
          sniff.coverCandidates.set(drama, cand);
          while (sniff.coverCandidates.size > 30) {
            const first = sniff.coverCandidates.keys().next();
            if (first.done) break;
            sniff.coverCandidates.delete(first.value);
          }
        }
        pushUniqueCover(cand, cover, 12);

        const existing = sniff.coverByDrama.get(drama);
        const locked = sniff.coverLocked.get(drama) === true;
        const skipHistoricalOverwrite = !!r.fromCacheScan && !!existing && !existing.fromCacheScan;
        if (locked || skipHistoricalOverwrite) {
          keptPrevious = true;
        } else {
          sniff.coverByDrama.delete(drama);
          sniff.coverByDrama.set(drama, cover);
          while (sniff.coverByDrama.size > 30) {
            const first = sniff.coverByDrama.keys().next();
            if (first.done) break;
            sniff.coverByDrama.delete(first.value);
          }
          sniff.coverLatest = cover;
        }
      } else if (!sniff.coverLatest || !sniff.coverLatest.drama) {
        sniff.coverLatest = cover;
      }

      cover.keptPrevious = keptPrevious;
      logLine('cover', `封面 ${view.tail} 剧=${drama || '-'}${keptPrevious ? '（收进候选，保留原选定）' : ''}`);
      app.emit('sniff:cover', coverInfo());
      return cover;
    }

    function currentCover() {
      const cur = windowTitles.current();
      const drama = String((cur && cur.drama) || '').trim();
      if (drama && sniff.coverByDrama.has(drama)) return sniff.coverByDrama.get(drama);
      if (sniff.coverLatest && Date.now() - sniff.coverLatest.at <= COVER_KEEP_MS) return sniff.coverLatest;
      return null;
    }

    function coverInfo() {
      const cover = currentCover();
      const cur = windowTitles.current();
      const windowDrama = String((cur && cur.drama) || '').trim();
      if (!cover) {
        return {
          available: false, drama: '', url: '', tail: '', at: 0, size: 0, stale: false,
          windowDrama, candidateIndex: 0, candidateCount: 0, locked: false
        };
      }
      const keyDrama = cover.drama || windowDrama;
      const pool = candidatesForDrama(keyDrama);
      const curKey = coverUrlKey(cover.url);
      const foundIdx = pool.findIndex((c) => coverUrlKey(c.url) === curKey);
      return {
        available: true,
        drama: keyDrama,
        url: cover.url,
        tail: cover.tail,
        at: cover.at,
        size: cover.size,
        stale: Date.now() - cover.at > COVER_KEEP_MS,
        windowDrama,
        candidateIndex: foundIdx >= 0 ? foundIdx + 1 : 1,
        candidateCount: Math.max(1, pool.length),
        locked: !!(keyDrama && sniff.coverLocked.get(keyDrama))
      };
    }

    function lanAddresses() {
      const out = [];
      const nets = os.networkInterfaces();
      for (const name of Object.keys(nets)) {
        for (const net of nets[name] || []) {
          if (net.family === 'IPv4' && !net.internal) out.push(net.address);
        }
      }
      return out;
    }

    function certThumbprint() {
      if (!cert.ready) return '';
      try {
        return sysProxy.thumbprintOf(cert.ca.der);
      } catch (e) {
        return '';
      }
    }

    async function certStatus() {
      if (!cert.ready) cert.load();
      const thumb = certThumbprint();
      let installed = false;
      if (thumb && sysProxy.supported) installed = await sysProxy.certInstalled(thumb);
      return {
        ready: cert.ready,
        fingerprint: cert.fingerprint,
        thumbprint: thumb,
        validTo: cert.validTo,
        installed,
        canInstall: sysProxy.supported,
        path: cert.certPath,
        platform: process.platform
      };
    }

    function bindInfo() {
      // 用户明确点过「解除绑定」才留空，否则默认绑定绿泡泡短剧
      const cleared = app.settings.get('bindCleared') === true;
      const appid = String(app.settings.get('bindAppid') || (cleared ? '' : DEFAULT_BIND.appid)).toLowerCase();
      const name = String(app.settings.get('bindName') || (cleared ? '' : DEFAULT_BIND.name)) || media.appNameOf(appid);
      return {
        appid,
        name,
        only: app.settings.get('bindOnly') === true,
        hosts: (media.presetOf(appid) || {}).hosts || []
      };
    }

    function effectiveSniffMode(override) {
      const m = String(override || app.settings.get('sniffMode') || 'cache').toLowerCase();
      return m === 'proxy' ? 'proxy' : 'cache';
    }

    const cacheWatcher = new WeChatCacheWatcher({
      customDir: String(app.settings.get('cacheDir') || ''),
      onCapture: (rec) => pushCapture(rec),
      log: (text) => logLine('cache', text)
    });

    const autopilot = new AutoPilot({
      getWindow: () => windowTitles.current(),
      hasEpisode: (drama, ep) => !!capturedEpisode(drama, ep),
      tryRecover: (cur) => recoverEpisode(cur),
      onChange: (st) => app.emit('sniff:autopilot', st),
      log: (text) => logLine('autopilot', text)
    });

    async function state() {
      const mode = sniff.running ? sniff.mode : effectiveSniffMode();
      const proxyState = sysProxy.supported
        ? await sysProxy.snapshot().catch(() => ({ enabled: false, server: '' }))
        : { enabled: false, server: '' };
      return {
        running: sniff.running,
        mode,
        port: sniff.port,
        lan: sniff.lan,
        lanIps: sniff.lan ? lanAddresses() : [],
        startedAt: sniff.startedAt,
        lastError: sniff.lastError,
        captures: sniff.captures.length,
        bind: bindInfo(),
        cache: cacheWatcher.status(),
        autopilot: autopilot.status(),
        window: windowTitles.current() && cleanDramaTitle(windowTitles.current().drama)
          ? {
            drama: lockedPrefix() || cleanDramaTitle(windowTitles.current().drama),
            episode: decodeUnicodeEscapes(windowTitles.current().episode || ''),
            ep: windowTitles.current().ep,
            totalEps: windowTitles.current().totalEps || memo.dramaTotal(cleanDramaTitle(windowTitles.current().drama))
          }
          : null,
        proxy: {
          supported: sysProxy.supported,
          enabled: !!proxyState.enabled,
          server: proxyState.server || '',
          pointingHere: !!proxyState.server && sniff.running && sniff.mode === 'proxy' && proxyState.server.includes(`:${sniff.port}`)
        },
        cert: await certStatus()
      };
    }

    let emitStateInFlight = false;
    let emitStateQueued = false;
    function emitState() {
      if (emitStateInFlight) {
        emitStateQueued = true;
        return;
      }
      emitStateInFlight = true;
      state()
        .then((s) => app.emit('sniff:state', s), () => {})
        .finally(() => {
          emitStateInFlight = false;
          if (emitStateQueued) {
            emitStateQueued = false;
            emitState();
          }
        });
    }

    /** 同一个文件会带着不同的签名反复来请求，地址映射表别无限长 */
    function pruneUrlMaps() {
      const limit = MAX_CAPTURES * 4;
      while (sniff.byUrl.size > limit) {
        const first = sniff.byUrl.keys().next();
        if (first.done) break;
        sniff.byUrl.delete(first.value);
      }
    }

    /** 从已持久化记住的剧集映射里按 mediaKey 反向找真实剧名集号（重开后读取最近缓存也能还原） */
    function findMemoByMediaKey(mKey) {
      if (!mKey || !memo) return null;
      return memo.findByMediaKey(mKey, media.mediaKey);
    }

    /** 缓存模式下视频没有 Content-Length：后台并发 HEAD 轻探一次，自动补出真实大小与过期状态 */
    const sizeProbeQueue = [];
    let sizeProbeActive = 0;
    const sizeProbeSeen = new Set();

    function pumpSizeProbe() {
      while (sizeProbeActive < 6 && sizeProbeQueue.length > 0) {
        const item = sizeProbeQueue.shift();
        if (!item || !item.url || !sniff.byId.has(item.id)) continue;
        sizeProbeActive += 1;
        probeOneSize(item).finally(() => {
          sizeProbeActive -= 1;
          pumpSizeProbe();
        });
      }
    }

    function enqueueSizeProbe(item) {
      if (!item || !item.url || item.size > 0) return;
      if (item.kind !== 'video' && item.kind !== 'hls') return;
      if (sizeProbeSeen.has(item.url)) return;
      sizeProbeSeen.add(item.url);
      if (sizeProbeSeen.size > 2000) sizeProbeSeen.clear();
      sizeProbeQueue.push(item);
      pumpSizeProbe();
    }

    function headUrlSize(url, headers) {
      return new Promise((resolve) => {
        let parsed;
        try { parsed = new URL(url); } catch { return resolve({ ok: false, size: 0, expired: false }); }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return resolve({ ok: false, size: 0, expired: false });
        const mod = parsed.protocol === 'https:' ? https : http;
        const req = mod.request(parsed, {
          method: 'HEAD',
          timeout: 6000,
          headers: headers || {}
        }, (res) => {
          res.resume();
          const st = res.statusCode || 0;
          if (st >= 200 && st < 300) {
            resolve({ ok: true, size: Number(res.headers['content-length']) || 0, expired: false });
          } else if (st === 403 || st === 404 || st === 410) {
            resolve({ ok: false, size: 0, expired: true });
          } else {
            resolve({ ok: false, size: 0, expired: false });
          }
        });
        req.on('timeout', () => { req.destroy(); resolve({ ok: false, size: 0, expired: false }); });
        req.on('error', () => resolve({ ok: false, size: 0, expired: false }));
        req.end();
      });
    }

    function probeOneSize(item) {
      return headUrlSize(item.url, sniffHeaders(item)).then((res) => {
        if (!sniff.byId.has(item.id)) return;
        if (res.ok && res.size > 0) {
          item.size = res.size;
          item.cacheExpired = false;
          app.emit('sniff:capture', item);
        } else if (res.expired) {
          item.cacheExpired = true;
          app.emit('sniff:capture', item);
        }
      });
    }

    function applyVodUpgrade(item, r, assetInfo, mediaKey, knownSize, now) {
      const oldTag = item.qualityTag || (media.vodAssetInfo(item.url) || {}).qualityLabel || item.tail;
      const nextView = media.viewOf(r.url, r.contentType, knownSize || r.contentLength);
      const referer = (r.headers && r.headers.referer) || '';
      const wasDone = !!item.done;
      item.url = String(r.url);
      item.mediaKey = mediaKey || item.mediaKey;
      item.host = nextView.host || item.host;
      item.hostname = nextView.hostname || item.hostname;
      item.tail = nextView.tail || item.tail;
      item.size = Number(knownSize) || nextView.size || 0;
      item.qualityTag = assetInfo ? assetInfo.qualityLabel : item.qualityTag;
      item.lastAt = now;
      item.hits += 1;
      item.cacheExpired = false;
      if (r.issuedAtMs) item.issuedAtMs = Number(r.issuedAtMs) || item.issuedAtMs;
      if (r.expiresAtMs) item.expiresAtMs = Number(r.expiresAtMs) || item.expiresAtMs;
      if (referer) item.referer = referer;
      item.headers = {
        referer: referer || item.headers.referer,
        'user-agent': (r.headers && r.headers['user-agent']) || item.headers['user-agent'],
        cookie: (r.headers && r.headers.cookie) || item.headers.cookie,
        origin: (r.headers && r.headers.origin) || item.headers.origin
      };
      if (wasDone) {
        item.done = false;
        item.autoDl = false;
      }
      sniff.byUrl.set(item.url, item.id);
      if (mediaKey) sniff.byKey.set(mediaKey, item.id);
      if (assetInfo && assetInfo.assetKey) sniff.byAssetKey.set(assetInfo.assetKey, item.id);
      pruneUrlMaps();
      logLine('quality', `同集画质升级 ${item.title || item.tail}：${oldTag} → ${item.qualityTag}${item.size ? ` (${item.size} 字节)` : ''}`);
      if (item.title && item.titleState === 'matched') memo.remember(item, now);
      if (r.fromCache && !item.size) enqueueSizeProbe(item);
      app.emit('sniff:capture', item);
    }

    async function probeAndMaybeUpgrade(item, r, assetInfo, mediaKey) {
      if (!item || !r || !r.url || !sniff.byId.has(item.id)) return;
      const candHeaders = {
        Referer: (r.headers && r.headers.referer) || (item.headers && item.headers.referer) || '',
        'User-Agent': (r.headers && r.headers['user-agent']) || (item.headers && item.headers['user-agent']) || ''
      };
      const [curProbe, candProbe] = await Promise.all([
        item.size > 0
          ? Promise.resolve({ ok: !item.cacheExpired, size: item.size, expired: !!item.cacheExpired })
          : headUrlSize(item.url, sniffHeaders(item)),
        headUrlSize(r.url, candHeaders)
      ]);
      if (!sniff.byId.has(item.id)) return;
      if (curProbe.ok && curProbe.size > 0 && !item.size) {
        item.size = curProbe.size;
        item.cacheExpired = false;
        app.emit('sniff:capture', item);
      }
      const curAsset = media.vodAssetInfo(item.url);
      const verdict = media.preferVodCandidate(
        Object.assign({}, assetInfo, { size: candProbe.size, expired: candProbe.expired }),
        Object.assign({}, curAsset || {}, { size: item.size || curProbe.size, expired: item.cacheExpired || curProbe.expired })
      );
      if (verdict === 'upgrade' && !candProbe.expired) {
        applyVodUpgrade(item, r, assetInfo, mediaKey, candProbe.size, Date.now());
      }
    }

    /** 一条记录从列表里丢掉时，顺手把地址映射里指到它的那份也删掉（封面按剧认，键不是地址算出来的） */
    function dropCapture(item) {
      if (!item) return;
      sniff.byUrl.delete(item.url);
      const key = item.mediaKey || media.mediaKey(item.url);
      if (key && sniff.byKey.get(key) === item.id) sniff.byKey.delete(key);
      if (item.assetKey && sniff.byAssetKey.get(item.assetKey) === item.id) {
        sniff.byAssetKey.delete(item.assetKey);
      }
      sniff.byId.delete(item.id);
    }

    function pushCapture(record) {
      const r = record || {};
      const referer = (r.headers && r.headers.referer) || '';
      const appid = media.appidFromReferer(referer);
      // 诊断用：绑定的小程序发了哪些请求（含接口），只在日志里记主机和路径；历史缓存导入不刷屏，免得冲掉实时日志（#348）
      const bind = bindInfo();
      if (!r.fromCacheScan && appid && bind.appid && appid === bind.appid && sniff.netDebug < 200) {
        sniff.netDebug += 1;
        try {
          const u = new URL(r.url);
          logLine('net', `${r.method || 'GET'} ${u.host}${u.pathname} ${r.status || ''}`);
        } catch (e) { /* 地址不合法就算了 */ }
      }

      const hit = media.classify(r);
      if (!hit) return;
      const url = String(r.url || '');
      if (!url) return;
      const now = Date.now();

      // 封面图不管「也记图片」开没开都单独记一份：用户要下的是这部剧的封面，
      // 不能为了它去打开图片记录、让列表被剧集缩略图刷满。
      const cover = hit.kind === 'image' && media.isCoverImage(url)
        ? rememberCover(r, url, now, appid)
        : null;
      if (hit.kind === 'image' && app.settings.get('captureImages') !== true) return;

      // 每集播放页都会请求一张封面，地址里的 hash 还不一样（反馈 #245：勾上「也记图片」后，
      // 每嗅探一集就多一条封面）。封面不按文件认、按「剧」认：同一部剧再抓到封面，
      // 只把列表里那条更新成最新的，一部剧最多一条封面。
      const mediaKey = cover ? media.coverKeyOf(cover.drama) : media.mediaKey(url);
      const assetInfo = !cover && (hit.kind === 'video' || hit.kind === 'hls') ? media.vodAssetInfo(url) : null;

      // 同一个文件反复请求（拖动进度条、分段重试、换了时效签名），或同一片源切换了不同清晰度（v.f* vs f0）只保留一条并优先高画质。
      let existingId = sniff.byUrl.get(url)
        || (mediaKey ? sniff.byKey.get(mediaKey) : '')
        || (assetInfo ? sniff.byAssetKey.get(assetInfo.assetKey) : '');
      if (existingId) {
        const item = sniff.byId.get(existingId);
        if (item) {
          const curAsset = !cover && (item.kind === 'video' || item.kind === 'hls') ? media.vodAssetInfo(item.url) : null;
          const isDifferentVariant = !!(assetInfo && curAsset && assetInfo.assetKey === curAsset.assetKey && assetInfo.variant !== curAsset.variant);
          if (isDifferentVariant) {
            const candExpired = !!(r.expiresAtMs && Number(r.expiresAtMs) <= now);
            const curExpired = !!item.cacheExpired || !!(item.expiresAtMs && Number(item.expiresAtMs) <= now);
            const incomingSize = Number(r.contentLength) || 0;
            const verdict = media.preferVodCandidate(
              Object.assign({}, assetInfo, { size: incomingSize, expired: candExpired }),
              Object.assign({}, curAsset, { size: item.size || 0, expired: curExpired })
            );
            // 无论保留还是升级，都把旧/新 URL 与 mediaKey 归到同一条，避免产生重复项或误进待定预载队列导致后续集错位
            sniff.byUrl.set(url, item.id);
            if (mediaKey) sniff.byKey.set(mediaKey, item.id);
            pruneUrlMaps();
            if (verdict === 'upgrade') {
              applyVodUpgrade(item, r, assetInfo, mediaKey, incomingSize, now);
            } else if (verdict === 'unknown') {
              probeAndMaybeUpgrade(item, r, assetInfo, mediaKey).catch(() => {});
            } else {
              item.lastAt = now;
              item.hits += 1;
            }
            if ((item.kind === 'video' || item.kind === 'hls') && !r.fromCacheScan) {
              handleExistingVideo(item, now);
            }
            return;
          }

          // 用最新一次请求的地址和请求头：旧签名可能已经过期，Cookie 也可能刷新过
          item.url = url;
          item.lastAt = now;
          item.hits += 1;
          item.size = Number(r.contentLength) || item.size || 0;
          if (assetInfo && !item.qualityTag) item.qualityTag = assetInfo.qualityLabel;
          if (referer) item.referer = referer;
          item.headers = {
            referer: referer || item.headers.referer,
            'user-agent': (r.headers && r.headers['user-agent']) || item.headers['user-agent'],
            cookie: (r.headers && r.headers.cookie) || item.headers.cookie,
            origin: (r.headers && r.headers.origin) || item.headers.origin
          };
          if (appid) item.appid = appid;
          // 封面换了一张（每集的封面地址不一样）：显示的域名/文件名尾巴也跟着换；
          // 但如果已经手动锁定或属于历史扫描不覆盖实时封面，则保留原选定封面不覆盖
          if (cover) {
            if (!cover.keptPrevious) {
              const nextView = media.viewOf(url, r.contentType, r.contentLength);
              item.host = nextView.host;
              item.hostname = nextView.hostname;
              item.tail = nextView.tail;
              item.contentType = String(r.contentType || '') || item.contentType;
              item.drama = String(cover.drama || '').trim() || item.drama;
            } else {
              const kept = sniff.coverByDrama.get(cover.drama);
              if (kept) item.url = kept.url;
            }
          }
          sniff.byUrl.set(url, item.id);
          if (mediaKey) sniff.byKey.set(mediaKey, item.id);
          if (assetInfo) sniff.byAssetKey.set(assetInfo.assetKey, item.id);
          pruneUrlMaps();
          // 这个地址又被请求了：可能窗口刚切到它这一集（含预载误占上一集后的更正）
          let handledVideo = false;
          if ((item.kind === 'video' || item.kind === 'hls') && !r.fromCacheScan) {
            handledVideo = handleExistingVideo(item, now);
          }
          if (r.fromCache && !item.size) enqueueSizeProbe(item);
          // 这一集又发了请求（多半是换了一套签名）：把新地址记下来，下次补回时不会用到旧签名
          if (!handledVideo && item.title && item.titleState === 'matched') memo.remember(item, now);
          app.emit('sniff:capture', item);
        }
        return;
      }

      const view = media.viewOf(url, r.contentType, r.contentLength);
      const curTitle = windowTitles.current();
      const curCleanDrama = curTitle ? cleanDramaTitle(curTitle.drama) : '';
      const rawMemoHit = !cover && mediaKey ? findMemoByMediaKey(mediaKey) : null;
      const memoDrama = rawMemoHit ? cleanDramaTitle(rawMemoHit.drama) : '';
      const memoConflicting = !r.fromCacheScan && curCleanDrama && memoDrama && memoDrama !== curCleanDrama;
      const memoHit = (rawMemoHit && memoDrama && !isNoiseDramaTitle(memoDrama) && !memoConflicting)
        ? Object.assign({}, rawMemoHit, { drama: memoDrama })
        : null;
      const manualDrama = lockedPrefix();
      const knownTitle = sniff.titles.get(url) || (memoHit && memoHit.title) || '';
      const item = {
        id: crypto.createHash('sha1').update(mediaKey || url).digest('hex').slice(0, 12),
        mediaKey,
        assetKey: assetInfo ? assetInfo.assetKey : '',
        qualityTag: assetInfo ? assetInfo.qualityLabel : '',
        kind: hit.kind,
        isCover: !!cover,
        label: hit.label,
        url,
        host: view.host,
        hostname: view.hostname,
        tail: view.tail,
        title: knownTitle,
        titleState: knownTitle ? 'matched' : '',
        ep: 0,
        drama: manualDrama || (memoHit && memoHit.drama) || curCleanDrama || '',
        prefixLocked: !!manualDrama,
        contentType: String(r.contentType || ''),
        size: view.size,
        at: r.issuedAtMs || now,
        lastAt: now,
        hits: 1,
        done: false,
        saved: '',
        appid,
        appName: media.appNameOf(appid),
        referer: (r.headers && r.headers.referer) || '',
        fromCache: !!r.fromCache,
        fromCacheScan: !!r.fromCacheScan,
        issuedAtMs: Number(r.issuedAtMs) || 0,
        expiresAtMs: Number(r.expiresAtMs) || 0,
        cacheOrder: Number(r.cacheOrder) || 0,
        shortTag: String(r.shortTag || ''),
        cacheExpired: false,
        headers: {
          referer: (r.headers && r.headers.referer) || '',
          'user-agent': (r.headers && r.headers['user-agent']) || '',
          cookie: (r.headers && r.headers.cookie) || '',
          origin: (r.headers && r.headers.origin) || ''
        }
      };
      sniff.captures.unshift(item);
      sniff.byId.set(item.id, item);
      sniff.byUrl.set(url, item.id);
      if (mediaKey) sniff.byKey.set(mediaKey, item.id);
      if (item.assetKey) sniff.byAssetKey.set(item.assetKey, item.id);
      while (sniff.captures.length > MAX_CAPTURES) dropCapture(sniff.captures.pop());
      // 先对号再 emit / 自动下载：
      // 历史缓存扫描条目（fromCacheScan）是之前播过的，不该挂成「等播到这一集…」预载态，直接按播放时间给可读名
      if (item.title) {
        const parsedKnown = parseEpisodeLabel(item.title);
        if (parsedKnown.isNoise && !manualDrama) {
          item.title = '';
          item.titleState = '';
        } else {
          item.ep = parsedKnown.ep || episodeOfLabel(item.title);
          item.drama = manualDrama || parsedKnown.drama || item.drama;
          item.prefixLocked = !!manualDrama;
          if (manualDrama || parsedKnown.hadProgress) {
            item.title = item.ep ? `${item.drama} 第${item.ep}集` : item.drama;
          }
          episodes.claim(parsedKnown.drama || item.drama, item.ep, item.id);
          item.titleAt = now;
          memo.remember(item, now);
        }
      }
      if (!item.title && (item.kind === 'video' || item.kind === 'hls')) {
        if (item.fromCacheScan) {
          const seq = item.cacheOrder ? `#${String(item.cacheOrder).padStart(2, '0')} ` : '';
          const clk = formatClock(item.issuedAtMs || now);
          const tag = item.shortTag ? ` · ${item.shortTag}` : '';
          item.title = `缓存视频 ${seq}（${clk}）`.replace(/\s+（/, '（');
          item.titleState = 'cache';
          if (tag && !item.tail) item.tail = item.shortTag;
        } else {
          assignTitle(item);
        }
      }
      if (item.fromCache && !item.size) enqueueSizeProbe(item);
      logLine('capture', `${hit.kind} ${view.host} appid=${appid || '-'} size=${view.size || '-'} title=${item.title || '-'} ${url}`);
      app.emit('sniff:capture', item);
      if (!item.fromCacheScan) runAutoDownload();
    }

    function sniffHeaders(item) {
      const headers = {};
      const src = (item && item.headers) || {};
      if (src.referer) headers.Referer = src.referer;
      if (src['user-agent']) headers['User-Agent'] = src['user-agent'];
      if (src.origin) headers.Origin = src.origin;
      if (src.cookie) headers.Cookie = src.cookie;
      return headers;
    }

    /** 接口 JSON 里的「地址 → 标题」：已有的记录立刻换成标题，之后抓到的也带上 */
    function applyTitles(pairs) {
      const list = Array.isArray(pairs) ? pairs : [];
      for (const pair of list) {
        const url = String((pair && pair.url) || '');
        const title = String((pair && pair.title) || '').trim();
        if (!url || !title) continue;
        if (sniff.titles.get(url) === title) continue;
        sniff.titles.set(url, title);
        if (sniff.titles.size > 5000) {
          const keys = Array.from(sniff.titles.keys()).slice(0, 1000);
          for (const key of keys) sniff.titles.delete(key);
        }
        const key = media.mediaKey(url);
        const id = sniff.byUrl.get(url) || (key ? sniff.byKey.get(key) : '');
        if (!id) continue;
        const item = sniff.byId.get(id);
        if (item && !item.done) {
          setTitle(item, title);
          episodes.claim(item.drama, item.ep, item.id);
        }
      }
      runAutoDownload();
    }

    function viewOfItem(item, index, prefix) {
      return naming.fileName(item, index, prefix, { lockPrefix: !!lockedPrefix() });
    }

    app.handle('init', () => {
      const wxDir = String(app.settings.get('wxDir') || '');
      return {
        wxDir,
        exportDir: String(app.settings.get('exportDir') || '') || app.downloadDir(),
        keepFolder: app.settings.get('keepFolder') !== false,
        layout: wechat.detectLayout(wxDir),
        scan: scan.root ? { root: scan.root, at: scan.at, total: scan.items.length, truncated: scan.truncated } : null,
        sniff: {
          mode: effectiveSniffMode(),
          cacheDir: String(app.settings.get('cacheDir') || ''),
          autopilotMax: Number(app.settings.get('autopilotMax')) || 100,
          port: Number(app.settings.get('sniffPort')) || 8899,
          lan: app.settings.get('sniffLan') === true,
          captureImages: app.settings.get('captureImages') === true,
          prefix: String(app.settings.get('sniffPrefix') || ''),
          prefixLocked: app.settings.get('sniffPrefixLocked') === true,
          autoDownload: app.settings.get('autoDownload') === true,
          autoDownloadQ: String(app.settings.get('autoDownloadQ') || '')
        }
      };
    });

    /** 选择目录（微信数据目录 / 导出目录），选完就存进设置 */
    app.handle('pick.dir', async (payload) => {
      const kind = payload && payload.kind === 'export' ? 'export' : 'wx';
      const current = String(
        app.settings.get(kind === 'export' ? 'exportDir' : 'wxDir') || ''
      ).trim();
      const dir = await app.pickDir({
        title: kind === 'export' ? '选择导出到哪个文件夹' : '选择微信数据目录（WeChat Files 或 xwechat_files）',
        defaultPath: current || (kind === 'export' ? app.downloadDir() : '')
      });
      if (!dir) return { canceled: true };
      await app.applySettings({ [kind === 'export' ? 'exportDir' : 'wxDir']: dir });
      return {
        dir,
        layout: kind === 'wx' ? wechat.detectLayout(dir) : null,
        exportDir: String(app.settings.get('exportDir') || '') || app.downloadDir()
      };
    });

    app.handle('set.keepFolder', async (payload) => {
      await app.applySettings({ keepFolder: !!(payload && payload.keepFolder) });
      return { keepFolder: app.settings.get('keepFolder') !== false };
    });

    /** 开始扫描：走任务队列，进度和取消都复用底座 */
    app.handle('scan', (payload) => {
      const dir = wechat.normalizeDir((payload && payload.dir) || app.settings.get('wxDir'));
      if (!dir) {
        const err = new Error('请先选择微信数据目录');
        err.code = 'NO_DIR';
        throw err;
      }
      const job = app.jobs.start(
        { title: '扫描微信聊天文件', kind: 'scan', history: false },
        async (j) => {
          j.update({ percent: 0, text: '正在读取目录…' });
          const result = await wechat.scanDir({
            root: dir,
            signal: j.signal,
            onProgress: (p) => {
              j.update({
                text: `已扫 ${p.files} 个文件`,
                received: p.files,
                percent: Math.min(90, 5 + p.files / 50)
              });
            }
          });
          scan = {
            root: result.root,
            at: Date.now(),
            items: result.items,
            truncated: result.truncated,
            error: ''
          };
          const sum = wechat.summarize(result.items);
          j.update({ percent: 100, text: `共 ${sum.total} 个文件` });
          return { root: result.root, total: sum.total, bytes: sum.bytes, months: sum.months, truncated: result.truncated };
        }
      );
      return { jobId: job.id };
    });

    app.handle('scan:summary', () => {
      if (!scan.root) return null;
      return Object.assign({ root: scan.root, at: scan.at, truncated: scan.truncated }, wechat.summarize(scan.items));
    });

    app.handle('scan:page', (payload) => {
      const p = payload || {};
      const all = wechat.filterItems(scan.items, p);
      const limit = Math.max(1, Math.min(500, Number(p.limit) || 200));
      const offset = Math.max(0, Number(p.offset) || 0);
      const page = all.slice(offset, offset + limit).map((it) => ({
        id: it.id,
        name: it.name,
        rel: it.rel,
        type: it.type,
        typeLabel: wechat.TYPE_LABEL[it.type] || '文件',
        size: it.size,
        mtime: it.mtime,
        month: it.month,
        chat: it.chat
      }));
      return {
        total: all.length,
        offset,
        items: page,
        bytes: all.reduce((n, it) => n + it.size, 0)
      };
    });

    app.handle('scan:ids', (payload) => wechat.filterItems(scan.items, payload || {}).map((it) => it.id));

    app.handle('scan:months', () => {
      const months = new Set();
      for (const it of scan.items) if (it.month) months.add(it.month);
      return Array.from(months).sort().reverse();
    });

    /** 导出选中项 */
    app.handle('export', (payload) => {
      const p = payload || {};
      const ids = new Set((Array.isArray(p.ids) ? p.ids : []).map(String));
      if (!ids.size) {
        const err = new Error('请先勾选要导出的文件');
        err.code = 'NO_SELECTION';
        throw err;
      }
      const items = scan.items.filter((it) => ids.has(it.id));
      if (!items.length) {
        const err = new Error('选中的文件已经不在扫描结果里了，请重新扫描');
        err.code = 'STALE_SELECTION';
        throw err;
      }
      const destDir = wechat.normalizeDir(p.destDir || app.settings.get('exportDir') || '') || app.downloadDir();
      const keepFolder = p.keepFolder === undefined
        ? app.settings.get('keepFolder') !== false
        : !!p.keepFolder;

      const job = app.jobs.start(
        { title: `导出 ${items.length} 个文件`, kind: 'export', source: destDir },
        async (j) => {
          j.update({ percent: 0, text: '开始导出…' });
          const result = await wechat.exportItems({
            items,
            destDir,
            keepFolder,
            signal: j.signal,
            onProgress: (prog) => {
              j.update({
                percent: prog.total ? Math.round((prog.done / prog.total) * 100) : 0,
                text: prog.current ? `正在导出 ${prog.current}` : '收尾…',
                received: prog.done,
                total: prog.total
              });
            }
          });
          const text = `导出 ${result.copied} 个${result.skipped ? `，跳过重复/失败 ${result.skipped} 个` : ''}`;
          j.update({ percent: 100, text });
          return {
            destDir: result.destDir,
            dir: result.destDir,
            copied: result.copied,
            skipped: result.skipped,
            size: result.bytes,
            bytes: result.bytes,
            text
          };
        }
      );
      return { jobId: job.id };
    });

    // ---------------- 嗅探相关处理 ----------------

    app.handle('sniff.state', () => state());

    app.handle('sniff.set', async (payload) => {
      const p = payload || {};
      const patch = {};
      if (p.mode !== undefined) patch.sniffMode = effectiveSniffMode(p.mode);
      if (p.cacheDir !== undefined) {
        patch.cacheDir = String(p.cacheDir || '').trim();
        cacheWatcher.customDir = patch.cacheDir;
      }
      if (p.autopilotMax !== undefined) patch.autopilotMax = Math.max(2, Math.min(500, Number(p.autopilotMax) || 100));
      if (p.captureImages !== undefined) patch.captureImages = !!p.captureImages;
      if (p.prefix !== undefined) {
        const nextPrefix = String(p.prefix || '').trim().slice(0, 40);
        const curPrefix = String(app.settings.get('sniffPrefix') || '').trim();
        const isLocked = app.settings.get('sniffPrefixLocked') === true;
        if (p.auto === true) {
          // 自动填剧名：绝不覆盖用户手动填写/锁定的剧名，也不填入进度噪声文案（#300/#302）
          const safeAuto = cleanDramaTitle(nextPrefix);
          if (!isLocked && !curPrefix && safeAuto && !isNoiseDramaTitle(safeAuto)) {
            patch.sniffPrefix = safeAuto;
            patch.sniffPrefixLocked = false;
          }
        } else {
          patch.sniffPrefix = nextPrefix;
          patch.sniffPrefixLocked = p.locked !== undefined ? !!p.locked : !!nextPrefix;
        }
      }
      if (p.lan !== undefined) patch.sniffLan = !!p.lan;
      if (p.port !== undefined) patch.sniffPort = Math.max(1024, Math.min(65535, Number(p.port) || 8899));
      if (p.bindOnly !== undefined) patch.bindOnly = !!p.bindOnly;
      if (p.autoDownload !== undefined) patch.autoDownload = !!p.autoDownload;
      if (p.autoDownloadQ !== undefined) patch.autoDownloadQ = String(p.autoDownloadQ || '').slice(0, 40);
      if (Object.keys(patch).length) await app.applySettings(patch);
      // 刚勾上自动下载 / 刚改剧名：已经在列表里的也补下，不用等下一集
      if (p.autoDownload === false) cancelAutoDownload();
      else if (p.autoDownload !== undefined || p.autoDownloadQ !== undefined) runAutoDownload();
      if (p.mode !== undefined || p.cacheDir !== undefined) emitState();
      return {
        mode: effectiveSniffMode(),
        cacheDir: String(app.settings.get('cacheDir') || ''),
        autopilotMax: Number(app.settings.get('autopilotMax')) || 100,
        captureImages: app.settings.get('captureImages') === true,
        prefix: String(app.settings.get('sniffPrefix') || ''),
        prefixLocked: app.settings.get('sniffPrefixLocked') === true,
        autoDownload: app.settings.get('autoDownload') === true,
        autoDownloadQ: String(app.settings.get('autoDownloadQ') || ''),
        lan: app.settings.get('sniffLan') === true,
        port: Number(app.settings.get('sniffPort')) || 8899,
        bind: bindInfo()
      };
    });

    app.handle('sniff.cert', () => certStatus());

    /**
     * 绑定一个小程序：支持分享文字（#小程序://名字/短链）、AppID、servicewechat 页面地址。
     * 绑完之后列表默认只显示这个小程序的请求。
     */
    app.handle('sniff.bind', async (payload) => {
      const text = String((payload && (payload.text || payload.appid)) || '');
      const parsed = media.parseBinding(text);
      if (!parsed) {
        const err = new Error('认不出这个小程序。可以直接粘 AppID（wx 开头 18 位），或者微信里的「#小程序://名字/短链」分享文字');
        err.code = 'BAD_BINDING';
        throw err;
      }
      const only = payload && payload.only === false ? false : true;
      await app.applySettings({
        bindAppid: parsed.appid || '',
        bindName: parsed.name || '',
        bindOnly: !!parsed.appid && only,
        bindCleared: false
      });
      // 短链 ID 只有微信自己能解析，这里只留个记录，方便告诉用户「分享的那一条要自己点开」
      logLine('bind', `绑定 ${parsed.name || '-'} appid=${parsed.appid || '-'} token=${parsed.token || '-'}`);
      emitState();
      return {
        bind: bindInfo(),
        token: parsed.token,
        resolved: !!parsed.appid,
        hint: parsed.appid
          ? '已绑定，之后列表只显示这个小程序的请求'
          : '认出了名字但不知道 AppID：在微信里播放一次，列表里会出现对应记录，再点那条记录上的「绑定」即可'
      };
    });

    app.handle('sniff.unbind', async () => {
      await app.applySettings({ bindAppid: '', bindName: '', bindOnly: false, bindCleared: true });
      emitState();
      return { bind: bindInfo() };
    });

    /** 从一条已捕获的记录里认小程序并绑定（Referer 里带着 appid） */
    app.handle('sniff.bind.item', async (payload) => {
      const item = sniff.byId.get(String((payload && payload.id) || ''));
      if (!item) throw new Error('这条记录已经不在列表里了');
      if (!item.appid) {
        const err = new Error('这条请求没带小程序标识，换一条再试');
        err.code = 'NO_APPID';
        throw err;
      }
      await app.applySettings({
        bindAppid: item.appid,
        bindName: item.appName || item.appid,
        bindOnly: true,
        bindCleared: false
      });
      emitState();
      return { bind: bindInfo(), appid: item.appid };
    });

    /** 安装本地根证书到「当前用户 → 受信任的根证书颁发机构」 */
    app.handle('sniff.cert.install', async () => {
      if (!sysProxy.supported) {
        const err = new Error('证书安装目前只支持 Windows 客户端');
        err.code = 'UNSUPPORTED';
        throw err;
      }
      cert.load();
      await sysProxy.installCert(cert.certPath);
      const st = await certStatus();
      if (!st.installed) {
        const err = new Error('证书没有装进系统，可能被系统确认框拦下了，请在弹窗里点「是」再试一次');
        err.code = 'CERT_NOT_TRUSTED';
        throw err;
      }
      return st;
    });

    app.handle('sniff.cert.remove', async () => {
      if (!sysProxy.supported) {
        const err = new Error('只有 Windows 需要手动删除证书');
        err.code = 'UNSUPPORTED';
        throw err;
      }
      const thumb = certThumbprint();
      if (thumb) await sysProxy.removeCert(thumb);
      return certStatus();
    });

    app.handle('sniff.cert.open', () => {
      if (!sysProxy.supported) return { opened: false };
      return sysProxy.openCertManager().then(() => ({ opened: true }));
    });

    /** 开嗅探：默认走免代理磁盘缓存实时监听（零证书不改系统代理）；proxy 模式走原本地抓包代理 */
    async function startSniffInternal(payload) {
      const p = payload || {};
      if (sniff.running) return state();
      const mode = effectiveSniffMode(p.mode);
      await app.applySettings({ sniffMode: mode });

      if (mode === 'cache') {
        sniff.lastError = '';
        cacheWatcher.start({ customDir: p.cacheDir || String(app.settings.get('cacheDir') || '') });
        sniff.mode = 'cache';
        sniff.proxy = null;
        sniff.port = 0;
        sniff.lan = false;
        sniff.running = true;
        sniff.startedAt = Date.now();
        lastWindowLabel = '';
        lastMissLabel = '';
        windowChanges = 0;
        windowChangedAt = 0;
        lastWindowKey = '';
        clearSettle();
        windowTitles.start();
        emitState();
        if (p.importRecent === true) {
          cacheWatcher.scanRecent({ onlyValid: true });
        }
        return state();
      }

      cert.load();
      // 代理模式：没装证书先自动装一次
      if (sysProxy.supported) {
        const before = await certStatus();
        if (!before.installed) {
          try {
            await sysProxy.installCert(cert.certPath);
          } catch (e) {
            const err = new Error('本地证书没装进系统，可能是 Windows 弹窗里点了「否」。再点一次「开始嗅探」，弹窗里点「是」。');
            err.code = 'CERT_NOT_TRUSTED';
            throw err;
          }
          const after = await certStatus();
          if (!after.installed) {
            const err = new Error('本地证书没装进系统，可能是 Windows 弹窗里点了「否」。再点一次「开始嗅探」，弹窗里点「是」。');
            err.code = 'CERT_NOT_TRUSTED';
            throw err;
          }
          logLine('proxy', '已自动装好本地证书');
        }
      }
      const wantPort = Math.max(1024, Math.min(65535, Number(p.port || app.settings.get('sniffPort')) || 8899));
      const lan = p.lan === undefined ? app.settings.get('sniffLan') === true : !!p.lan;
      sniff.broken.clear();
      sniff.lastError = '';

      const proxy = new SniffProxy({
        cert,
        shouldMitm: (host) => !sniff.broken.has(String(host || '').toLowerCase()),
        onCapture: pushCapture,
        onJson: (msg) => {
          const url = String((msg && msg.url) || '').split('?')[0];
          const body = String((msg && msg.body) || '');
          const pairs = titles.extractTitles(body);
          if (pairs.length) {
            logLine('title', `从接口 ${url} 认出 ${pairs.length} 个标题：`
              + pairs.slice(0, 3).map((x) => x.title).join(' / '));
            applyTitles(pairs);
            return;
          }
          const referer = String((msg && msg.referer) || '');
          const bind = bindInfo();
          const mine = !!bind.appid && referer.toLowerCase().includes(bind.appid);
          const at = body.search(/\.(mp4|m3u8)/i);
          if (!mine && at < 0) return;
          if (sniff.jsonDebug >= 30) return;
          sniff.jsonDebug += 1;
          const keys = titles.topKeys(body);
          if (at >= 0) {
            const snippet = body.slice(Math.max(0, at - 160), Math.min(body.length, at + 120)).replace(/\s+/g, ' ');
            logLine('title', `没认出标题 ${url} 键=${keys} 片段=${snippet}`);
          } else {
            const snippet = body.slice(0, 200).replace(/\s+/g, ' ');
            logLine('title', `接口没有播放地址 ${url} 键=${keys} 开头=${snippet}`);
          }
        },
        onTlsError: (host) => {
          const key = String(host || '').toLowerCase();
          if (!key) return;
          sniff.broken.add(key);
          logLine('proxy', `域名 ${key} 拒绝本地证书，改成只透传`);
        },
        onError: (err) => {
          sniff.lastError = String((err && err.message) || err || '');
        }
      });

      let info;
      try {
        info = await proxy.start({ host: lan ? '0.0.0.0' : '127.0.0.1', port: wantPort });
      } catch (err) {
        if (err && err.code === 'EADDRINUSE') {
          info = await proxy.start({ host: lan ? '0.0.0.0' : '127.0.0.1', port: 0 });
        } else {
          throw err;
        }
      }

      sniff.mode = 'proxy';
      sniff.proxy = proxy;
      sniff.running = true;
      sniff.port = info.port;
      sniff.lan = lan;
      sniff.startedAt = Date.now();
      lastWindowLabel = '';
      lastMissLabel = '';
      windowChanges = 0;
      windowChangedAt = 0;
      lastWindowKey = '';
      clearSettle();
      windowTitles.start();
      emitState();
      await app.applySettings({ sniffPort: info.port, sniffLan: lan });

      if (sysProxy.supported) {
        try {
          await sysProxy.enable({ host: '127.0.0.1', port: info.port });
        } catch (err) {
          sniff.lastError = `系统代理没设置成功：${(err && err.message) || err}`;
        }
      }
      const proxyState = await sysProxy.snapshot().catch(() => ({ enabled: false, server: '' }));
      logLine('proxy', `嗅探启动 端口=${info.port} 局域网=${lan ? '是' : '否'} 系统代理=${proxyState.enabled ? proxyState.server : '未开启'}`
        + (sniff.lastError ? ` 错误=${sniff.lastError}` : ''));
      emitState();
      return state();
    }

    app.handle('sniff.start', (payload) => startSniffInternal(payload));

    app.handle('sniff.stop', async () => {
      const prevMode = sniff.mode;
      logLine(prevMode === 'cache' ? 'cache' : 'proxy', '嗅探停止');
      autopilot.stop();
      clearSettle();
      if (recoverTimer) {
        clearTimeout(recoverTimer);
        recoverTimer = null;
      }
      lastMissLabel = '';
      if (cacheWatcher.running) {
        try { cacheWatcher.stop(); } catch (e) { /* ignore */ }
      }
      if (sniff.proxy) {
        try { sniff.proxy.stop(); } catch (e) { /* ignore */ }
      }
      sniff.proxy = null;
      sniff.running = false;
      windowTitles.stop();
      episodes.clear();
      windowChanges = 0;
      windowChangedAt = 0;
      lastWindowKey = '';
      lastWindowLabel = '';
      if (prevMode === 'proxy' && sysProxy.supported) {
        try { await sysProxy.restore(); } catch (e) { /* ignore */ }
      }
      emitState();
      return state();
    });

    /** 一键读取微信磁盘缓存里最近 2 小时仍有效的短剧视频与封面 */
    app.handle('sniff.cache.scan', (payload) => {
      const p = payload || {};
      const res = cacheWatcher.scanRecent({
        onlyValid: p.onlyValid !== false,
        limit: Number(p.limit) || 200
      });
      emitState();
      return res;
    });

    /** 手动指定微信 Cache_Data 目录 */
    app.handle('sniff.cache.pick', async () => {
      const dir = await app.pickDir({
        title: '选择微信小程序缓存目录（Cache_Data）',
        defaultPath: String(app.settings.get('cacheDir') || '') || cacheWatcher.detect().activeDir || undefined
      });
      if (!dir) return { canceled: true };
      cacheWatcher.customDir = dir;
      await app.applySettings({ cacheDir: dir });
      emitState();
      return { canceled: false, dir, cache: cacheWatcher.status() };
    });

    /** 一键托管自动翻集（自动确保缓存监听已启动 + 轮询等待 UIA 识别窗口 + 可自动开启同剧自动下载） */
    app.handle('sniff.autopilot.start', async (payload) => {
      const p = payload || {};
      if (!sniff.running) {
        await startSniffInternal({ mode: effectiveSniffMode() });
      }
      // windowtitle.ps1 冷启动编译 C# + 首次 UIA 扫描需约 1.5~2.5 秒；轮询最多等 4.8 秒，读到立刻启动
      const deadline = Date.now() + 4800;
      while (Date.now() < deadline) {
        const cur = windowTitles.current();
        if (cur && cur.drama && cur.ep) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      const maxEpisodes = Math.max(2, Math.min(500, Number(p.maxEpisodes || app.settings.get('autopilotMax')) || 100));
      const st = autopilot.start({ maxEpisodes });
      const curPrefix = String(app.settings.get('sniffPrefix') || '').trim();
      const prefixLocked = app.settings.get('sniffPrefixLocked') === true;
      const curAutoQ = String(app.settings.get('autoDownloadQ') || '').trim();
      const safeDrama = cleanDramaTitle(st.drama);
      const effectiveDrama = (prefixLocked && curPrefix) ? curPrefix : (safeDrama || curPrefix);
      let targetAutoQ = curAutoQ;
      if (p.autoDownload !== false && effectiveDrama) {
        const autoPatch = { autoDownload: true };
        const lowCur = curAutoQ.toLowerCase();
        const lowEff = effectiveDrama.toLowerCase();
        const staleAutoQ = !!curAutoQ && !lowEff.includes(lowCur) && !lowCur.includes(lowEff);
        // 绝不把进度文案写进设置（#300/#302）；若上次残留了别的剧名，自动切到当前剧避免零下载（#348）
        if ((!curAutoQ || staleAutoQ) && !isNoiseDramaTitle(effectiveDrama)) {
          autoPatch.autoDownloadQ = effectiveDrama;
          targetAutoQ = effectiveDrama;
        }
        if (!prefixLocked && !curPrefix && safeDrama && !isNoiseDramaTitle(safeDrama)) {
          autoPatch.sniffPrefix = safeDrama;
          autoPatch.sniffPrefixLocked = false;
        }
        await app.applySettings(autoPatch);
        logLine('download', `自动翻集已开启自动下载：目标词=「${targetAutoQ || '-'}」（原=「${curAutoQ || '-'}」）`);
        runAutoDownload();
      }
      emitState();
      return Object.assign({}, st, { effectiveDrama, autoDownloadQ: targetAutoQ });
    });

    app.handle('sniff.autopilot.stop', () => {
      const st = autopilot.stop();
      emitState();
      return st;
    });

    /** 当前从小程序窗口读到的剧名/集数（读不到就没有），界面上用来自动填剧名 */
    app.handle('title.window', () => {
      const cur = windowTitles.current();
      const cleanDrama = cur ? cleanDramaTitle(cur.drama) : '';
      const cleanEp = cleanDrama && cur ? decodeUnicodeEscapes(cur.episode || '') : '';
      return {
        ...windowTitles.status(),
        drama: cleanDrama,
        episode: cleanEp,
        ep: cleanDrama && cur ? cur.ep : 0,
        totalEps: cleanDrama && cur ? (cur.totalEps || memo.dramaTotal(cleanDrama)) : 0,
        label: cleanDrama && cur ? (cleanEp ? `${cleanDrama} ${cleanEp}` : cleanDrama) : ''
      };
    });

    function clearCaptureList({ keepCurrentWindowKey = true } = {}) {
      cancelAutoDownload();
      clearSettle();
      if (recoverTimer) {
        clearTimeout(recoverTimer);
        recoverTimer = null;
      }
      lastMissLabel = '';
      sniff.captures = [];
      sniff.byId.clear();
      sniff.byUrl.clear();
      sniff.byKey.clear();
      sniff.byAssetKey.clear();
      episodes.clear();
      const cur = windowTitles.current();
      const curDrama = cur ? cleanDramaTitle(cur.drama) : '';
      const curEp = cur ? (Number(cur.ep) || 0) : 0;
      windowChanges = cur ? 1 : 0;
      // 停留在同一集时保留当前窗口键，避免刚点「清空列表」2 秒后就被旧记忆立刻重新补回并自动重复下载（#472）
      lastWindowKey = (keepCurrentWindowKey && curDrama && !isNoiseDramaTitle(curDrama))
        ? `${curDrama}|${curEp}`
        : '';
    }

    app.handle('sniff.clear', (payload) => {
      const p = payload || {};
      clearCaptureList({ keepCurrentWindowKey: true });
      if (p.clearMemo === true) {
        const targetDrama = cleanDramaTitle(p.drama || '');
        if (!p.all && targetDrama) {
          const r = memo.forgetDrama(targetDrama);
          logLine('capture', `清空列表并忘记《${targetDrama}》记忆（清除 ${r.entriesRemoved} 集地址 / ${r.titlesRemoved} 条映射，剩余 ${memo.size()} 集）`);
          return { captures: 0, memoCleared: true, drama: targetDrama, ...r, memoRemaining: memo.size() };
        }
        const r = memo.clearAll();
        logLine('capture', `清空列表并清除全部集号记忆（清除 ${r.entriesRemoved} 集地址 / ${r.titlesRemoved} 条映射）`);
        return { captures: 0, memoCleared: true, drama: '', ...r, memoRemaining: 0 };
      }
      // 记住的每集地址保留（如需重置错绑记忆请点「重置集号记忆」）；但不再立刻自动把当前集重新弹回列表
      logLine('capture', `清空列表（记住的 ${memo.size()} 集地址保留）`);
      return { captures: 0, memoRemaining: memo.size() };
    });

    /** 忘记当前剧（或全部）的集号/地址记忆并清空列表，彻底解除错绑死循环（#472） */
    app.handle('sniff.memo.clear', (payload) => {
      const p = payload || {};
      const cur = windowTitles.current();
      const inferredDrama = cleanDramaTitle(p.drama || lockedPrefix() || (cur && cur.drama) || '');
      const clearAll = p.all === true || !inferredDrama || isNoiseDramaTitle(inferredDrama);
      clearCaptureList({ keepCurrentWindowKey: true });
      if (clearAll) {
        const r = memo.clearAll();
        logLine('capture', `已重置全部集号记忆并清空列表（清除 ${r.entriesRemoved} 集地址 / ${r.titlesRemoved} 条映射）`);
        return {
          scope: 'all',
          drama: '',
          captures: 0,
          entriesRemoved: r.entriesRemoved,
          titlesRemoved: r.titlesRemoved,
          memoRemaining: 0
        };
      }
      const r = memo.forgetDrama(inferredDrama);
      logLine('capture', `已重置《${inferredDrama}》集号记忆并清空列表（清除 ${r.entriesRemoved} 集地址 / ${r.titlesRemoved} 条映射，剩余 ${memo.size()} 集）`);
      return {
        scope: 'drama',
        drama: inferredDrama,
        captures: 0,
        entriesRemoved: r.entriesRemoved,
        titlesRemoved: r.titlesRemoved,
        memoRemaining: memo.size()
      };
    });

    /** 手动补抓：窗口现在停在哪一集，就用记住的地址把这一集补回列表 */
    app.handle('sniff.recover', () => {
      const cur = windowTitles.current();
      if (!cur || !cur.drama || !cur.ep) {
        const err = new Error('读不到微信窗口上的剧名和「第N集」：把绿泡泡短剧的播放窗口露出来，等这一集播出来再点');
        err.code = 'NO_WINDOW';
        throw err;
      }
      const res = recoverEpisode(cur);
      if (res.reason === 'no-memo') {
        const msg = sniff.mode === 'cache'
          ? (res.baselineCandidates > 0
            ? `「${res.label}」未检测到新的网络请求（缓存基线里另有 ${res.baselineCandidates} 条未归属有效视频）。请直接点「读取最近缓存」导入（不受基线过滤），或在微信里拖动进度条/从选集重新进入该集。`
            : `「${res.label}」还没抓过地址，且这一集没有新的网络请求（多半是播放器缓存）。可先点「读取最近缓存」检查，或在微信里拖动一下进度条让它重新请求。`)
          : `「${res.label}」还没抓过地址，而且这一集用的是本地缓存，播放器没向网络发请求。先在这一集拖动一下进度条（或切到别的集再切回来、拖动一下），让它重新请求，再点一次「补抓当前集」。`;
        const err = new Error(msg);
        err.code = 'NO_MEMO';
        throw err;
      }
      return res;
    });

    /** 当前这部剧的封面信息（窗口读不到剧名时，取最近一张） */
    app.handle('sniff.cover', () => coverInfo());

    /** 在候选封面池中切换下一张/上一张并锁定当前剧封面，解决推荐流串封面问题 */
    app.handle('sniff.cover.cycle', (payload) => {
      const step = (payload && Number(payload.step) < 0) ? -1 : 1;
      const cur = windowTitles.current();
      const active = currentCover();
      const drama = String((cur && cur.drama) || (active && active.drama) || '').trim();
      const pool = candidatesForDrama(drama);
      if (!pool.length) return coverInfo();
      const curKey = active ? coverUrlKey(active.url) : '';
      const curIdx = pool.findIndex((c) => coverUrlKey(c.url) === curKey);
      const nextIdx = curIdx < 0
        ? 0
        : (curIdx + step + pool.length) % pool.length;
      const picked = Object.assign({}, pool[nextIdx], { drama: drama || pool[nextIdx].drama, at: Date.now() });
      if (drama) {
        sniff.coverByDrama.set(drama, picked);
        sniff.coverLocked.set(drama, true);
        const key = media.coverKeyOf(drama);
        const itemId = sniff.byKey.get(key);
        if (itemId && sniff.byId.has(itemId)) {
          const item = sniff.byId.get(itemId);
          item.url = picked.url;
          item.host = picked.host;
          item.tail = picked.tail;
          item.size = picked.size || item.size;
          sniff.byUrl.set(picked.url, item.id);
          app.emit('sniff:capture', item);
        }
      }
      sniff.coverLatest = picked;
      const info = coverInfo();
      logLine('cover', `手动切换封面 ${info.candidateIndex}/${info.candidateCount} ${picked.tail} 剧=${drama || '-'}`);
      app.emit('sniff:cover', info);
      return info;
    });

    /** 下载当前剧的封面：文件名「剧名 封面.jpg」，和剧集一起放在导出目录 */
    app.handle('sniff.cover.download', async (payload) => {
      const cover = currentCover();
      if (!cover) {
        const err = new Error('还没抓到这部剧的封面：先在微信里打开这部剧，等播放页上的封面出现过，再回来点「下载封面」');
        err.code = 'NO_COVER';
        throw err;
      }
      const dir = wechat.normalizeDir((payload && payload.dir) || app.settings.get('exportDir') || '') || app.downloadDir();
      const cur = windowTitles.current();
      const drama = String(cover.drama || (cur && cur.drama) || '').trim();
      let ext = '.jpg';
      try {
        const m = /\.(jpe?g|png|webp|heic|gif)$/i.exec(new URL(cover.url).pathname);
        if (m) ext = m[0].toLowerCase();
      } catch (e) { /* 地址不合法就按 jpg 存 */ }
      const filename = `${naming.sanitize(`${drama || '短剧'} 封面`)}${ext}`;
      logLine('cover', `下载封面 ${cover.url}`);
      const res = await fetchFile.downloadFile({
        url: cover.url,
        headers: sniffHeaders(cover),
        dir,
        filename,
        timeout: 30000
      });
      const text = `封面已保存：${res.path}`;
      logLine('cover', text);
      return { path: res.path, bytes: res.bytes, filename, text };
    });


    /** 按剧聚合统计：展示每部剧已抓集数、总集数、已下集数与缺失集号 */
    function summarizeDramas() {
      const byDrama = new Map();
      const ensure = (name) => {
        if (!byDrama.has(name)) {
          byDrama.set(name, {
            drama: name,
            eps: new Set(),
            doneEps: new Set(),
            totalEps: memo.dramaTotal(name) || 0,
            lastAt: 0
          });
        }
        return byDrama.get(name);
      };
      for (const it of sniff.captures) {
        if (it.kind !== 'video' && it.kind !== 'hls') continue;
        if (!it.drama || !it.ep || isNoiseDramaTitle(it.drama)) continue;
        const g = ensure(it.drama);
        g.eps.add(it.ep);
        if (it.done) g.doneEps.add(it.ep);
        if ((it.lastAt || it.at || 0) > g.lastAt) g.lastAt = it.lastAt || it.at || 0;
      }
      const cur = windowTitles.current();
      const curDrama = cur ? (lockedPrefix() || cleanDramaTitle(cur.drama)) : '';
      if (curDrama && !isNoiseDramaTitle(curDrama)) {
        const g = ensure(curDrama);
        if (cur.totalEps > g.totalEps) g.totalEps = cur.totalEps;
        if (!g.lastAt) g.lastAt = Date.now();
      }
      const res = [];
      for (const g of byDrama.values()) {
        const sorted = Array.from(g.eps).sort((a, b) => a - b);
        const maxEp = sorted.length ? sorted[sorted.length - 1] : 0;
        const cap = Math.max(g.totalEps, maxEp);
        const missing = [];
        if (cap > 0 && sorted.length > 0) {
          for (let i = 1; i <= cap; i += 1) {
            if (!g.eps.has(i)) missing.push(i);
          }
        }
        res.push({
          drama: g.drama,
          capturedCount: sorted.length,
          doneCount: g.doneEps.size,
          maxEp,
          totalEps: g.totalEps,
          missingCount: missing.length,
          missingEps: missing.slice(0, 10),
          lastAt: g.lastAt
        });
      }
      return res.sort((a, b) => b.lastAt - a.lastAt);
    }

    /** 捕获列表：默认最新的在前，可按类型、剧名和关键词过滤 */
    app.handle('sniff.list', (payload) => {
      const p = payload || {};
      const kind = p.kind && p.kind !== 'all' ? String(p.kind) : '';
      const q = String(p.q || '').trim().toLowerCase();
      const drama = String(p.drama || '').trim().toLowerCase();
      const limit = Math.max(1, Math.min(500, Number(p.limit) || 300));
      const bind = bindInfo();
      let list = sniff.captures;
      let hidden = 0;
      let noTitle = 0;
      // 绑定了小程序就只留它的请求；认不出归属的（没带 Referer）留着，免得把真正的视频藏起来
      if (bind.appid && bind.only) {
        list = list.filter((it) => {
          const mine = it.appid ? it.appid === bind.appid : true;
          if (!mine) hidden += 1;
          return mine;
        });
      }
      if (kind) list = list.filter((it) => it.kind === kind);
      // 剧名筛选：只看标题里带这几个字的。还没认出剧名的单列出来报数，
      // 免得用户以为「什么都没抓到」——那多半是滑太快，窗口还没显示剧名
      if (drama) {
        list = list.filter((it) => {
          // 还没定集号的记录也带着剧名（抓到时窗口上显示的），按剧名筛得出来
          const text = String(it.title || it.drama || '').toLowerCase();
          if (!text) { noTitle += 1; return false; }
          return text.includes(drama);
        });
      }
      if (q) {
        list = list.filter((it) => `${it.title || ''} ${it.url} ${it.host} ${it.tail}`.toLowerCase().includes(q));
      }
      return {
        total: list.length,
        hidden,
        noTitle,
        bind,
        dramas: summarizeDramas(),
        activeWindow: windowTitles.current() && cleanDramaTitle(windowTitles.current().drama)
          ? {
            drama: lockedPrefix() || cleanDramaTitle(windowTitles.current().drama),
            episode: decodeUnicodeEscapes(windowTitles.current().episode || ''),
            ep: windowTitles.current().ep,
            totalEps: windowTitles.current().totalEps || memo.dramaTotal(cleanDramaTitle(windowTitles.current().drama))
          }
          : null,
        totalBytes: list.reduce((n, it) => n + (it.size || 0), 0),
        items: list.slice(0, limit).map((it) => ({
          id: it.id,
          kind: it.kind,
          label: it.label,
          title: it.title || '',
          titleState: it.titleState || '',
          drama: it.drama || '',
          ep: it.ep || 0,
          url: it.url,
          host: it.host,
          tail: it.tail,
          qualityTag: it.qualityTag || '',
          size: it.size,
          at: it.at,
          hits: it.hits,
          done: it.done,
          saved: it.saved,
          appid: it.appid,
          appName: it.appName,
          isCover: !!it.isCover,
          fromMemo: !!it.fromMemo,
          fromCache: !!it.fromCache,
          fromCacheScan: !!it.fromCacheScan,
          issuedAtMs: it.issuedAtMs || 0,
          expiresAtMs: it.expiresAtMs || 0,
          cacheExpired: !!it.cacheExpired
        }))
      };
    });

    /**
     * 自动下载：勾上「自动下载」并在搜索框里填了剧名以后，
     * 抓到标题里含这个剧名的视频 / 播放列表就直接下，不用再去列表里勾。
     * 只认标题（剧名），不按地址匹配，免得把同一域名下的别的东西也拖下来。
     */
    function autoDownloadKeyword() {
      if (app.settings.get('autoDownload') !== true) return '';
      return String(app.settings.get('autoDownloadQ') || '').trim().toLowerCase();
    }

    // 连着抓到的几条（一集常有好几个请求）先攒一会儿再一起下：
    // 免得每抓到一条就开一个任务、弹一次提示；等一下也给窗口读剧名留出时间，
    // 文件名尽量带上「第N集」，编号也按整批排更顺。
    let autoTimer = null;
    let autoPending = [];

    function cancelAutoDownload() {
      if (autoTimer) clearTimeout(autoTimer);
      autoTimer = null;
      for (const it of autoPending) it.autoDl = false;
      autoPending = [];
    }

    function runAutoDownload() {
      const q = autoDownloadKeyword();
      if (!q) return 0;
      const items = sniff.captures
        .filter((it) => {
          if (it.done || it.autoDl) return false;
          if (it.kind !== 'video' && it.kind !== 'hls') return false;
          // 还在等集号：等定了名再下，免得文件名先写错、后面改不回来
          if (it.titleState === 'pending') return false;
          const title = String(it.title || it.drama || '').toLowerCase();
          return !!title && title.includes(q);
        })
        .sort((a, b) => (a.at || 0) - (b.at || 0));
      if (!items.length) return 0;
      for (const it of items) it.autoDl = true;
      autoPending.push(...items);
      if (!autoTimer) {
        autoTimer = setTimeout(() => {
          autoTimer = null;
          const batch = autoPending.filter((it) => !it.done);
          autoPending = [];
          if (!batch.length) return;
          logLine('download', `自动下载 ${batch.length} 个（剧名含「${q}」）`);
          try {
            startDownload(batch, { prefix: String(app.settings.get('sniffPrefix') || '') });
          } catch (e) {
            for (const it of batch) it.autoDl = false;
            logLine('download', `自动下载没起来：${(e && e.message) || e}`);
          }
        }, 2000);
      }
      return items.length;
    }

    /** 下载一组捕获项：整文件走插件自己的请求，m3u8 自己拼 */
    function startDownload(items, payload) {
      const p = payload || {};
      const dir = wechat.normalizeDir(p.dir || app.settings.get('exportDir') || '') || app.downloadDir();
      const prefix = String(p.prefix === undefined ? app.settings.get('sniffPrefix') : p.prefix || '').trim();

      // 集号在抓包时就已经按「窗口切到这一集」对过号了，这里不再猜、也不再重排：
      // 预载的下一集一直没播到的，按「集号不明」存，宁可让用户看出来，也不写一个错号。
      const named = items;

      // 抓到时窗口还没认出剧名的条目，下载时按播放顺序补号；
      // 补的号要避开标题里已经用掉的集数，免得两个文件同名
      const usedEps = new Set();
      for (const it of named) {
        const m = /第\s*(\d+)\s*集/.exec(it.title || '');
        if (m) usedEps.add(Number(m[1]));
      }
      // 集号不明的不按「第N集」编号：只给个括号序号防重名，一眼能看出不是集数
      const unknown = named.filter((it) => !it.title && (it.titleState === 'unknown' || it.titleState === 'pending'));
      const unknownIndex = new Map();
      if (unknown.length > 1) unknown.forEach((it, i) => unknownIndex.set(it.id, i + 1));
      const seqIndex = new Map();
      let seq = 0;
      for (const it of named) {
        if (/第\s*\d+\s*集/.test(it.title || '')) continue;
        if (unknown.includes(it)) continue;
        do { seq += 1; } while (usedEps.has(seq));
        seqIndex.set(it.id, seq);
      }

      const job = app.jobs.start(
        { title: `下载 ${items.length} 个短剧文件`, kind: 'sniff-export', source: dir },
        async (j) => {
          const files = [];
          let bytes = 0;
          let failed = 0;
          j.update({ percent: 0, text: '准备下载…', total: items.length });
          for (let i = 0; i < items.length; i += 1) {
            j.throwIfCanceled();
            const item = items[i];
            const base = (i + 1) / items.length;
            const unknownEp = item.titleState === 'unknown' || item.titleState === 'pending';
            const index = unknownEp
              ? (unknownIndex.get(item.id) || 0)
              : (items.length > 1 ? (seqIndex.get(item.id) || i + 1) : 0);
            const filename = viewOfItem(named[i], index, prefix);
            logLine('download', `开始 ${i + 1}/${items.length} ${item.kind} ${item.url}`);
            try {
              let savedPath = '';
              if (item.kind === 'hls') {
                const res = await hls.downloadHls({
                  url: item.url,
                  headers: sniffHeaders(item),
                  dir,
                  filename,
                  signal: j.signal,
                  onProgress: (prog) => {
                    j.update({
                      percent: Math.round(((i + (prog.percent || 0) / 100) / items.length) * 100),
                      text: `第 ${i + 1}/${items.length} 个：${prog.text}`,
                      received: bytes + (prog.bytes || 0)
                    });
                  }
                });
                savedPath = res.path;
                bytes += res.bytes || 0;
              } else {
                // 整文件走插件自己的请求：能记下状态码和响应头，出问题有据可查
                const res = await fetchFile.downloadFile({
                  url: item.url,
                  filename,
                  dir,
                  headers: sniffHeaders(item),
                  signal: j.signal,
                  onStart: (info) => {
                    logLine('download', `响应 HTTP ${info.status} ${info.type || '-'} ${info.total || '-'} 字节`);
                    j.update({ text: `第 ${i + 1}/${items.length} 个：下载中（HTTP ${info.status}）` });
                  },
                  onProgress: (prog) => {
                    const part = prog.total ? Math.min(1, (prog.received || 0) / prog.total) : 0;
                    j.update({
                      percent: Math.round(((i + part) / items.length) * 100),
                      text: `第 ${i + 1}/${items.length} 个：下载中`,
                      received: bytes + (prog.received || 0),
                      total: prog.total ? bytes + prog.total : 0
                    });
                  }
                });
                savedPath = res.path;
                bytes += res.bytes || 0;
              }
              item.done = true;
              item.error = '';
              item.saved = savedPath;
              files.push(savedPath);
              logLine('download', `完成 ${savedPath}`);
              app.emit('sniff:capture', item);
            } catch (err) {
              if (err && err.code === 'ABORTED') throw err;
              failed += 1;
              item.error = String((err && err.message) || err || '');
              const stCode = Number(err && err.status) || 0;
              const detail = stCode ? `HTTP ${stCode}` : (err && err.code) || '';
              logLine('download', `失败 ${item.error}${detail ? `（${detail}）` : ''} ${item.url}`);
              if (stCode === 403 || stCode === 404 || stCode === 410) {
                item.cacheExpired = true;
                item.autoDl = false;
                if (item.fromMemo && item.drama && item.ep) {
                  episodes.release(item.drama, item.ep, item.id);
                  memo.forget(item.drama, item.ep, item.url, item.mediaKey || media.mediaKey(item.url));
                  logLine('title', `已释放失效集号 ${item.drama} 第${item.ep}集（HTTP ${stCode}），拖动进度条可重新抓回本集`);
                }
              }
              app.emit('sniff:capture', item);
            }
            j.update({ percent: Math.min(99, Math.round(base * 100)) });
          }
          const firstError = items.find((it) => it.error);
          const text = failed
            ? `下载完成 ${files.length} 个，失败 ${failed} 个${firstError ? `：${firstError.error}` : ''}`
            : `下载完成 ${files.length} 个`;
          j.update({ percent: 100, text });
          return { dir, files, size: bytes, bytes, failed, text };
        }
      );
      return { jobId: job.id };
    }

    /** 下载选中的捕获项 */
    app.handle('sniff.download', (payload) => {
      const p = payload || {};
      const ids = new Set((Array.isArray(p.ids) ? p.ids : []).map(String));
      // 按抓到的先后排，编号才和播放顺序一致（列表本身是新的在前）
      const items = sniff.captures.filter((it) => (ids.size ? ids.has(it.id) : true))
        .slice().sort((a, b) => (a.at || 0) - (b.at || 0));
      if (!items.length) {
        const err = new Error('先勾选要下载的地址');
        err.code = 'NO_SELECTION';
        throw err;
      }
      return startDownload(items, p);
    });

    /** 嗅探日志：出问题时用户可以把这一段发过来 */
    app.handle('sniff.log', (payload) => {
      const limit = Math.max(20, Math.min(1000, Number(payload && payload.limit) || 200));
      return {
        path: logFile,
        exists: fs.existsSync(logFile),
        tail: logTail(limit)
      };
    });

    app.handle('sniff.log.open', () => app.openFile(logFile));

    app.handle('sniff.log.reveal', () => {
      fs.mkdirSync(logDir, { recursive: true });
      if (!fs.existsSync(logFile)) fs.writeFileSync(logFile, '');
      return app.reveal(logFile);
    });

    app.handle('sniff.copy', (payload) => {
      const id = String((payload && payload.id) || '');
      const item = sniff.byId.get(id);
      if (!item) throw new Error('这条记录已经不在列表里了');
      const clips = require('electron').clipboard;
      clips.writeText(item.url);
      return { url: item.url };
    });

    // 进程退出（关窗、停插件、关客户端）都要把系统代理恢复，不能把用户网络留在代理上
    app.onDispose(() => {
      autopilot.stop();
      cancelAutoDownload();
      clearSettle();
      try { if (cacheWatcher.running) cacheWatcher.stop(); } catch (e) { /* ignore */ }
      try { memo.flush(); } catch (e) { /* ignore */ }
      try { if (sniff.proxy) sniff.proxy.stop(); } catch (e) { /* ignore */ }
      sniff.proxy = null;
      sniff.running = false;
      windowTitles.stop();
      episodes.clear();
      if (sysProxy.supported && sysProxy.readBackup()) {
        sysProxy.restore().catch(() => {});
      }
    });

    // 上次被强杀留下的代理备份：启动时先恢复，避免一直在走已经没了的代理
    if (sysProxy.supported) {
      setTimeout(() => {
        if (sysProxy.readBackup() && !sniff.running) {
          sysProxy.restore()
            .then(() => app.log('已恢复上次异常退出前的系统代理设置'))
            .catch(() => {});
        }
      }, 1500);
    }

    // ---------------- 通用 ----------------

    app.handle('open.dir', (payload) => app.openDir((payload && payload.dir) || app.settings.get('exportDir') || ''));

    app.handle('reveal', (payload) => {
      const target = String((payload && payload.path) || '');
      if (!target) throw new Error('没有可打开的文件');
      return app.reveal(target);
    });

    app.handle('open.file', (payload) => {
      const target = String((payload && payload.path) || '');
      if (!target) throw new Error('没有可打开的文件');
      return app.openFile(target);
    });

    // 微信默认安装路径，界面上给一行「常见位置」提示
    app.handle('paths', () => {
      const docs = (() => {
        try { return require('electron').app.getPath('documents'); } catch (e) { return ''; }
      })();
      return {
        v3: docs ? path.join(docs, 'WeChat Files') : '',
        v4: docs ? path.join(docs, 'xwechat_files') : '',
        exportDir: String(app.settings.get('exportDir') || '') || app.downloadDir()
      };
    });
  }
});
