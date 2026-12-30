'use strict';

/**
 * 把「抓到的视频地址」和窗口上的「第N集」对上号。
 *
 * 绿泡泡短剧是竖屏翻页：窗口还停在「第N集」时，第N+1集的视频地址就已经在预载了；
 * 用户划得快时，第N集的地址甚至比窗口上的「第N集」还先到。反过来，用户往回翻、
 * 或者一下翻好几集时，之前挂着的地址属于别的集，不能顺手认成新的一集
 * （用户反馈：文件叫第39集，实际是第40集的片源）。
 *
 * 对号规则：
 * - 一条新地址到了，窗口这一集还没认过视频 → 就是它；
 * - 这一集已经有主了 → 先挂着（多半是预载的下一集），记下当时窗口停在第几集；
 * - 窗口真的切到第N集时，只认「窗口停在第N-1集期间」挂上的那一条：
 *   往前翻多少集都不会认错，往回翻也不会把别的集安过来；
 * - 一直没认上的，保存时写「集号不明」，绝不猜集数。
 */

const MAX_PENDING = 80;                    // 挂着的预载最多记这么多条
const MAX_PENDING_MS = 30 * 60 * 1000;     // 太久的预载不再认（用户可能早换了别的剧）
const SETTLE_ADOPT_MS = 1500;              // 切集前刚到的待确认请求，在这个窗口内切集就归到新的一集
const JUMP_ADOPT_MS = 1200;                // 向前跳集（如 3→39）时，刚到达且晚于旧集归属的预载归到新集
const JUMP_PRELOAD_GAP_MS = 1200;          // 区分「旧集刚播时顺带的预载」与「跳集前新发的请求」
const RECLAIM_WINDOW_MS = 2000;            // 刚被新预载抢占的集号，这个窗口内旧片源重请求可夺回
const SIBLING_PROMOTE_MS = 1000;           // 切集前紧跟着下一集一起到的预载，顺手挪到新集下面

function keyOf(drama, ep) {
  return `${String(drama || '').trim()}|${Number(ep) || 0}`;
}

class EpisodeIndex {
  constructor(options) {
    const o = options || {};
    this.maxPendingMs = Number(o.maxPendingMs) > 0 ? Number(o.maxPendingMs) : MAX_PENDING_MS;
    this.seq = 0;
    this.seqs = new Map();     // 记录 id → 请求先后
    this.owners = new Map();   // 「剧名|集号」→ 认下这一集的记录 id
    this.ownerMeta = new Map();// 「剧名|集号」→ { id, drama, ep, at, confirmed }
    this.ownerOfId = new Map();// 记录 id → { drama, ep, at, confirmed }
    this.pending = [];         // { id, drama, windowEp, at, seq } 还没定名、可能是预载的
    this.settling = [];        // { id, drama, windowEp, at, seq } 窗口停旧集无主时刚到的请求，等片刻确认是否正在切集
    this.loose = [];           // { id, at, seq } 抓到时还读不到窗口，等标题出来再认
  }

  clear() {
    this.seq = 0;
    this.seqs.clear();
    this.owners.clear();
    this.ownerMeta.clear();
    this.ownerOfId.clear();
    this.pending = [];
    this.settling = [];
    this.loose = [];
  }

  /** 记录 id 的请求先后（预载是一集一集往后排的，先到的先算） */
  seqOf(id) {
    let s = this.seqs.get(id);
    if (!s) {
      s = ++this.seq;
      this.seqs.set(id, s);
    }
    return s;
  }

  ownerOf(drama, ep) {
    return this.owners.get(keyOf(drama, ep)) || '';
  }

  isSettling(id) {
    return this.settling.some((rec) => rec.id === id);
  }

  hasSettling(drama, ep) {
    const d = String(drama || '').trim();
    const n = Number(ep) || 0;
    return this.settling.some((rec) => rec.drama === d && rec.windowEp === n);
  }

  _setOwner(drama, ep, id, at, confirmed) {
    const key = keyOf(drama, ep);
    const prevId = this.owners.get(key);
    if (prevId && prevId !== id) {
      const prevMeta = this.ownerOfId.get(prevId);
      if (prevMeta && prevMeta.drama === drama && prevMeta.ep === ep) {
        this.ownerOfId.delete(prevId);
      }
    }
    const oldLoc = this.ownerOfId.get(id);
    if (oldLoc && (oldLoc.drama !== drama || oldLoc.ep !== ep)) {
      const oldKey = keyOf(oldLoc.drama, oldLoc.ep);
      if (this.owners.get(oldKey) === id) {
        this.owners.delete(oldKey);
        this.ownerMeta.delete(oldKey);
      }
    }
    const meta = { id, drama, ep, at: Number(at) || Date.now(), confirmed: !!confirmed };
    this.owners.set(key, id);
    this.ownerMeta.set(key, meta);
    this.ownerOfId.set(id, meta);
  }

  _deleteOwner(drama, ep, expectedId) {
    const key = keyOf(drama, ep);
    const cur = this.owners.get(key);
    if (!cur || (expectedId && cur !== expectedId)) return;
    this.owners.delete(key);
    this.ownerMeta.delete(key);
    const meta = this.ownerOfId.get(cur);
    if (meta && meta.drama === drama && meta.ep === ep) {
      this.ownerOfId.delete(cur);
    }
  }

  /**
   * 窗口停在某一集很久（或刚开嗅探时它早就开着），这一集一直没主，突然来了一条新视频：
   * 很可能是用户刚点了下一集、但窗口标题还没刷新过来（UIA 延迟 100~400ms）。
   * 先放到 settling 里等几百毫秒：如果窗口马上切走了，就归给新的一集；没切走再归给当前集。
   */
  defer(item, state, now) {
    if (!item || !item.id) return 'wait';
    const at = Number(now) || Number(item.at) || Date.now();
    const seq = this.seqOf(item.id);
    const drama = String((state && state.drama) || '').trim();
    const ep = Number(state && state.ep) || 0;
    if (!drama || !ep) return this.note(item, state, at);
    if (this.owners.has(keyOf(drama, ep))) return this.note(item, state, at);
    if (!this.isSettling(item.id)) {
      this.drop(item.id);
      this.settling.push({ id: item.id, drama, windowEp: ep, at, seq });
    }
    this.prune(at);
    return 'wait';
  }

  /**
   * 等待期结束，窗口仍然停在 (drama, ep)：
   * 把第一条 settling 认给这一集，其余同批到的（多半是紧跟着的预载）转入 pending。
   * @returns {string} 认下的记录 id；没有就返回空串
   */
  flushSettling(drama, ep, now) {
    const d = String(drama || '').trim();
    const n = Number(ep) || 0;
    if (!d || !n) return '';
    const at = Number(now) || Date.now();
    const batch = this.settling
      .filter((rec) => rec.drama === d && rec.windowEp === n)
      .sort((a, b) => a.seq - b.seq);
    if (!batch.length) return '';
    this.settling = this.settling.filter((rec) => !(rec.drama === d && rec.windowEp === n));

    if (this.owners.has(keyOf(d, n))) {
      for (const rec of batch) {
        this.pending.push({ id: rec.id, drama: d, windowEp: n, at: rec.at, seq: rec.seq });
      }
      this.prune(at);
      return '';
    }

    const first = batch[0];
    this._setOwner(d, n, first.id, at, false);
    for (let i = 1; i < batch.length; i += 1) {
      const rec = batch[i];
      this.pending.push({ id: rec.id, drama: d, windowEp: n, at: rec.at, seq: rec.seq });
    }
    this.prune(at);
    return first.id;
  }

  /**
   * 一条视频（或播放列表）被请求了。
   * @param {{id:string, at:number, hits:number}} item
   * @param {{drama:string, ep:number}|null} state 窗口上此刻的读数
   * @returns {'take'|'wait'} take = 这就是窗口上这一集，可以定名；wait = 可能是预载的下一集
   */
  note(item, state, now) {
    if (!item || !item.id) return 'wait';
    const at = Number(now) || Number(item.at) || Date.now();
    const seq = this.seqOf(item.id);
    const drama = String((state && state.drama) || '').trim();
    const ep = Number(state && state.ep) || 0;

    if (!drama || !ep) {
      // 窗口上还没读出剧名/集号：先挂着，等标题出来再认
      this.drop(item.id);
      this.loose.push({ id: item.id, at, seq });
      this.prune(at);
      return 'wait';
    }

    if (this.isSettling(item.id)) {
      this.prune(at);
      return 'wait';
    }

    const key = keyOf(drama, ep);
    const owner = this.owners.get(key);
    if (!owner) {
      this._setOwner(drama, ep, item.id, at, false);
      this.drop(item.id);
      this.prune(at);
      return 'take';
    }
    if (owner === item.id) {
      // 同一集的地址又被请求（拖动进度条、换清晰度重签）：还是它，且确认归属
      const meta = this.ownerMeta.get(key);
      if (meta) meta.confirmed = true;
      this.drop(item.id);
      this.prune(at);
      return 'take';
    }
    // 这一集已经有主了：这一条是预载的后面几集，记下当时窗口停在哪一集
    this.drop(item.id);
    this.pending.push({ id: item.id, drama, windowEp: ep, at, seq });
    this.prune(at);
    return 'wait';
  }

  /**
   * 同一条已经抓到过的视频地址在「窗口停在 (drama, ep) 时」再次被播放器请求：
   * 1) 若它之前被误认成了上一集（ep - 1，常见于上一集走缓存没发请求、下一集预载顶替了它），
   *    现在窗口切到 ep 且它立刻被重新请求，说明它其实才是第 ep 集！
   *    把它更正到第 ep 集，避免下一集的预载顺势再顶替第 ep 集导致全剧整体错一位。
   * 2) 若它之前是未定名的预载，现在在 ep 被重新请求，而第 ep 集刚在几百毫秒内被一条
   *    全新的单次请求（多半是并发抢跑的 ep+1 预载）占了，把它夺回第 ep 集、把抢跑的退回 pending。
   *
   * @param {{id:string, at?:number, hits?:number}} item
   * @param {{drama:string, ep:number}|null} state
   * @param {number} [now]
   * @param {{canDemote?: (id:string) => boolean}} [opts]
   * @returns {{action: 'keep'|'none'|'reassigned'|'reclaimed', fromEp: number, toEp: number, demotedId: string}}
   */
  reconcileRehit(item, state, now, opts) {
    const none = { action: 'none', fromEp: 0, toEp: 0, demotedId: '' };
    if (!item || !item.id) return none;
    const drama = String((state && state.drama) || '').trim();
    const ep = Number(state && state.ep) || 0;
    if (!drama || !ep) return none;
    const at = Number(now) || Date.now();
    const key = keyOf(drama, ep);
    const curOwnerId = this.owners.get(key) || '';
    const curMeta = this.ownerMeta.get(key) || null;

    if (curOwnerId === item.id) {
      if (curMeta) curMeta.confirmed = true;
      return { action: 'keep', fromEp: ep, toEp: ep, demotedId: '' };
    }

    const canDemoteFn = opts && typeof opts.canDemote === 'function' ? opts.canDemote : () => true;
    const canClaimFn = opts && typeof opts.canClaim === 'function' ? opts.canClaim : () => true;
    const canStealCurrent = () => {
      if (!curOwnerId) return true;
      if (!curMeta || curMeta.confirmed) return false;
      if (at - curMeta.at > RECLAIM_WINDOW_MS) return false;
      // 只有「早先已经见过、现在再次被请求」的条目才能把「刚到不久的新预载」退回 pending
      if (this.seqOf(item.id) >= this.seqOf(curOwnerId)) return false;
      return !!canDemoteFn(curOwnerId);
    };

    const prevLoc = this.ownerOfId.get(item.id);
    // 情况 1：这条地址之前占着上一集（ep - 1），或未确认地错占了别的集（跳集），现在窗口已切到 ep 且它又发了请求
    if (prevLoc && prevLoc.drama === drama && prevLoc.ep !== ep && (prevLoc.ep === ep - 1 || !prevLoc.confirmed)) {
      if (at - prevLoc.at < 300) return none;
      if (!canStealCurrent()) return none;
      let demotedId = '';
      if (curOwnerId && curOwnerId !== item.id) {
        demotedId = curOwnerId;
        const demotedAt = (curMeta && curMeta.at) || at;
        this._deleteOwner(drama, ep, demotedId);
        this.drop(demotedId);
        this.pending.push({ id: demotedId, drama, windowEp: ep, at: demotedAt, seq: this.seqOf(demotedId) });
      }
      this._deleteOwner(drama, prevLoc.ep, item.id);
      this._setOwner(drama, ep, item.id, at, true);
      this.drop(item.id);
      this.prune(at);
      return { action: 'reassigned', fromEp: prevLoc.ep, toEp: ep, demotedId };
    }

    // 情况 2a：未定名条目在无主的 ep 上再次被请求（如停很久/跳集后重请求或拖动进度条），直接认领
    if (!prevLoc && !curOwnerId && canClaimFn(item.id)) {
      this._setOwner(drama, ep, item.id, at, true);
      this.drop(item.id);
      this.prune(at);
      return { action: 'reclaimed', fromEp: 0, toEp: ep, demotedId: '' };
    }

    // 情况 2b：这条地址之前没定名（在 pending/loose 里），在 ep 上再次被请求时，
    // 恰好有一条刚冒出来的新预载比它快了几十毫秒抢了第 ep 集
    if (!prevLoc && curOwnerId && curOwnerId !== item.id && canStealCurrent()) {
      const demotedId = curOwnerId;
      const demotedAt = (curMeta && curMeta.at) || at;
      this._deleteOwner(drama, ep, demotedId);
      this.drop(demotedId);
      this.pending.push({ id: demotedId, drama, windowEp: ep, at: demotedAt, seq: this.seqOf(demotedId) });
      this._setOwner(drama, ep, item.id, at, true);
      this.drop(item.id);
      this.prune(at);
      return { action: 'reclaimed', fromEp: 0, toEp: ep, demotedId };
    }

    return none;
  }

  /**
   * 窗口切到新的一集。
   * 1) 若刚切集前几百毫秒内有待确认请求（settling，同剧），第一条就是新的一集，
   *    紧跟着同批来的预载顺手归到新集下面；
   * 2) 否则只认「窗口停在上一集期间」挂上的那条预载，
   *    这样往回翻、连翻几集都不会把别的集的片源安过来。
   * @returns {string} 认下的记录 id；没有就返回空串
   */
  adopt(drama, ep, now) {
    const d = String(drama || '').trim();
    const n = Number(ep) || 0;
    if (!d || !n) return '';
    const key = keyOf(d, n);
    if (this.owners.has(key)) return '';

    const at = Number(now) || Date.now();

    // 1) 刚切集前（UIA 延迟期间）进 settling 的请求，直接归给新的一集
    const freshSettling = this.settling
      .filter((rec) => rec.drama === d && at - rec.at <= SETTLE_ADOPT_MS)
      .sort((a, b) => a.seq - b.seq);
    if (freshSettling.length) {
      const winner = freshSettling[0];
      const movedIds = new Set(freshSettling.map((r) => r.id));
      this.settling = this.settling.filter((r) => !movedIds.has(r.id));
      this._setOwner(d, n, winner.id, at, true);
      for (let i = 1; i < freshSettling.length; i += 1) {
        const rec = freshSettling[i];
        this.pending.push({ id: rec.id, drama: d, windowEp: n, at: rec.at, seq: rec.seq });
      }
      this.prune(at);
      return winner.id;
    }

    // 2) 窗口停在上一集期间挂上的预载
    const want = n - 1;
    let best = null;
    for (const rec of this.pending) {
      if (rec.drama !== d) continue;
      if (rec.windowEp !== want) continue;
      if (at - rec.at > this.maxPendingMs) continue;
      if (!best || rec.seq < best.seq) best = rec;
    }
    let fromPendingPrev = !!best;
    let jumpFromWindowEp = 0;
    // 2b) 向前跳集（如第3集直接点第39集，请求先于 UIA 标题到达）：
    // 只认「刚到达（<= JUMP_ADOPT_MS）」且「明显晚于原窗口集归属（避开原集的顺带预载）」的 pending 条目，
    // 绝不影响往回翻（#159）或陈旧预载。
    if (!best) {
      let jumpRec = null;
      for (const rec of this.pending) {
        if (rec.drama !== d) continue;
        if (n <= rec.windowEp + 1) continue;
        if (at - rec.at > JUMP_ADOPT_MS) continue;
        const prevMeta = this.ownerMeta.get(keyOf(d, rec.windowEp));
        if (prevMeta && rec.at - prevMeta.at < JUMP_PRELOAD_GAP_MS) continue;
        if (!jumpRec || rec.seq < jumpRec.seq) jumpRec = rec;
      }
      if (jumpRec) {
        best = jumpRec;
        jumpFromWindowEp = jumpRec.windowEp;
      }
    }
    // 3) 抓到时还读不到窗口的，也算候选（它们没有剧名，只能按先后认）
    let fromLoose = false;
    if (!best) {
      for (const rec of this.loose) {
        if (at - rec.at > this.maxPendingMs) continue;
        if (!best || rec.seq < best.seq) best = rec;
      }
      fromLoose = !!best;
    }
    // 4) 切到一部新剧的第 1 集时，若 UIA 刚从上一部剧切过来、第 1 集请求在 1.5s 内误落到旧剧 pending，抢救回来（#1984）
    let crossDramaFrom = null;
    if (!best && n === 1) {
      for (const rec of this.pending) {
        if (rec.drama === d) continue;
        if (at - rec.at > SETTLE_ADOPT_MS) continue;
        if (!best || rec.seq < best.seq) best = rec;
      }
      if (best) crossDramaFrom = { drama: best.drama, windowEp: best.windowEp };
    }
    if (!best) return '';
    this._setOwner(d, n, best.id, at, true);
    this.drop(best.id);
    // 切集前几百毫秒内紧跟着第 n 集一起到的预载（其实是第 n+1 集），顺手改标成停在第 n 集期间的
    if (fromLoose) {
      const siblings = this.loose.filter((rec) => rec.seq > best.seq && Math.abs(rec.at - best.at) <= 5000);
      if (siblings.length) {
        const moved = new Set(siblings.map((r) => r.id));
        this.loose = this.loose.filter((rec) => !moved.has(rec.id));
        for (const rec of siblings) {
          this.pending.push({ id: rec.id, drama: d, windowEp: n, at: rec.at, seq: rec.seq });
        }
      }
    } else if (crossDramaFrom) {
      for (const rec of this.pending) {
        if (rec.drama === crossDramaFrom.drama && rec.windowEp === crossDramaFrom.windowEp && at - rec.at <= SIBLING_PROMOTE_MS) {
          rec.drama = d;
          rec.windowEp = n;
        }
      }
    } else {
      const promoteFrom = fromPendingPrev ? want : jumpFromWindowEp;
      if (promoteFrom) {
        for (const rec of this.pending) {
          if (rec.drama === d && rec.windowEp === promoteFrom && at - rec.at <= SIBLING_PROMOTE_MS) {
            rec.windowEp = n;
          }
        }
      }
    }
    this.prune(at);
    return best.id;
  }

  /** 把一个已经知道集号的记录记成这一集的（接口直接给了标题时用） */
  claim(drama, ep, id) {
    const d = String(drama || '').trim();
    const n = Number(ep) || 0;
    if (!d || !n || !id) return;
    this._setOwner(d, n, id, Date.now(), true);
    this.drop(id);
  }

  /** 释放某一集的归属（例如补回的旧链接 HTTP 403 已失效，让拖动进度条后的新请求重新认领本集，避免后续全剧错一位） */
  release(drama, ep, expectedId) {
    const d = String(drama || '').trim();
    const n = Number(ep) || 0;
    if (!d || !n) return;
    this._deleteOwner(d, n, expectedId || '');
  }

  /** 显式挂入一条在 (drama, windowEp) 期间预载的下一集候选，等切到 windowEp+1 时直接对号 */
  notePreload(item, drama, windowEp, now) {
    if (!item || !item.id) return false;
    const d = String(drama || '').trim();
    const n = Number(windowEp) || 0;
    if (!d || !n) return false;
    if (this.ownerOfId.has(item.id)) return false;
    const at = Number(now) || Number(item.at) || Date.now();
    const seq = this.seqOf(item.id);
    this.drop(item.id);
    this.pending.push({ id: item.id, drama: d, windowEp: n, at, seq });
    this.prune(at);
    return true;
  }

  /** 从待定列表里拿掉一条 */
  drop(id) {
    if (!id) return;
    this.pending = this.pending.filter((rec) => rec.id !== id);
    this.settling = this.settling.filter((rec) => rec.id !== id);
    this.loose = this.loose.filter((rec) => rec.id !== id);
  }

  /** 太久以前的待定记录没用了，丢掉 */
  prune(now) {
    const at = Number(now) || Date.now();
    this.pending = this.pending.filter((rec) => at - rec.at <= this.maxPendingMs);
    this.settling = this.settling.filter((rec) => at - rec.at <= this.maxPendingMs);
    this.loose = this.loose.filter((rec) => at - rec.at <= this.maxPendingMs);
    if (this.pending.length > MAX_PENDING) this.pending.splice(0, this.pending.length - MAX_PENDING);
  }

  stats() {
    return { owners: this.owners.size, waiting: this.pending.length + this.settling.length + this.loose.length };
  }
}

module.exports = { EpisodeIndex };
