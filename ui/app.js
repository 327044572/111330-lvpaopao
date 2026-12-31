(async () => {
  const { h, clear, invoke, toast, formatBytes, handleError, busy } = Kit;

  const el = {
    sniffModeSelect: document.getElementById('sniffModeSelect'),
    statMainLabel: document.getElementById('statMainLabel'),
    statSecondLabel: document.getElementById('statSecondLabel'),
    statThirdLabel: document.getElementById('statThirdLabel'),
    sniffToggle: document.getElementById('sniffToggle'),
    sniffScanCache: document.getElementById('sniffScanCache'),
    sniffPickCache: document.getElementById('sniffPickCache'),
    autopilotToggle: document.getElementById('autopilotToggle'),
    autopilotBanner: document.getElementById('autopilotBanner'),
    autopilotText: document.getElementById('autopilotText'),
    autopilotStopBtn: document.getElementById('autopilotStopBtn'),
    dramaSummary: document.getElementById('dramaSummary'),
    sniffRecover: document.getElementById('sniffRecover'),
    coverThumb: document.getElementById('coverThumb'),
    coverInfo: document.getElementById('coverInfo'),
    coverCycle: document.getElementById('coverCycle'),
    coverDownload: document.getElementById('coverDownload'),
    lanMode: document.getElementById('lanMode'),
    lanModeWrap: document.getElementById('lanModeWrap'),
    captureImages: document.getElementById('captureImages'),
    dotProxy: document.getElementById('dotProxy'),
    dotCert: document.getElementById('dotCert'),
    proxyText: document.getElementById('proxyText'),
    certText: document.getElementById('certText'),
    portText: document.getElementById('portText'),
    captureText: document.getElementById('captureText'),
    sniffStatusText: document.getElementById('sniffStatusText'),
    sniffTip: document.getElementById('sniffTip'),
    sniffKind: document.getElementById('sniffKind'),
    sniffQ: document.getElementById('sniffQ'),
    autoDownload: document.getElementById('autoDownload'),
    sniffAuto: document.getElementById('sniffAuto'),
    prefixInput: document.getElementById('prefixInput'),
    sniffBody: document.getElementById('sniffBody'),
    sniffListCount: document.getElementById('sniffListCount'),
    sniffSelInfo: document.getElementById('sniffSelInfo'),
    bindInput: document.getElementById('bindInput'),
    bindBtn: document.getElementById('bindBtn'),
    unbindBtn: document.getElementById('unbindBtn'),
    bindOnly: document.getElementById('bindOnly'),
    bindInfo: document.getElementById('bindInfo'),
    sniffLog: document.getElementById('sniffLog'),
    jobsSniff: document.getElementById('jobsSniff')
  };

  const state = { exportDir: '' };

  const sn = {
    running: false,
    mode: 'cache',
    port: 0,
    lan: false,
    captureImages: false,
    prefix: '',
    prefixLocked: false,
    cert: null,
    cache: null,
    autopilot: { running: false, message: '' },
    items: [],
    hidden: 0,
    noTitle: 0,
    bind: { appid: '', name: '', only: false },
    cover: null,
    selected: new Set(),
    filter: { kind: 'all', q: '', drama: '' }
  };

  // ---------------- 绑定 ----------------

  function renderBind(bind) {
    sn.bind = bind || { appid: '', name: '', only: false };
    el.bindOnly.checked = !!sn.bind.only;
    if (sn.bind.appid || sn.bind.name) {
      const who = [sn.bind.name || '未命名小程序', sn.bind.appid].filter(Boolean).join(' · ');
      el.bindInfo.textContent = `已绑定：${who}`
        + (sn.bind.only ? '。列表只显示它自己发的请求。' : '。别的程序发的请求也会一起出现，勾上「只看这个」就只看它。');
      el.bindInfo.className = 'kit-secondary';
      el.unbindBtn.disabled = false;
      if (document.activeElement !== el.bindInput) el.bindInput.value = sn.bind.appid || sn.bind.name;
    } else {
      el.bindInfo.textContent = '没绑定小程序：列表显示这台电脑上所有小程序和网页的请求。';
      el.bindInfo.className = 'kit-muted';
      el.unbindBtn.disabled = true;
    }
  }

  // ---------------- 自动翻集状态 ----------------

  function renderAutopilot(ap) {
    sn.autopilot = ap || { running: false, message: '' };
    const on = !!sn.autopilot.running;
    el.autopilotBanner.hidden = !on && !sn.autopilot.message;
    el.autopilotText.textContent = sn.autopilot.message || (on ? '自动翻集运行中…' : '');
    el.autopilotStopBtn.hidden = !on;
    el.autopilotToggle.textContent = on ? '停止自动翻集' : '一键自动翻集';
    el.autopilotToggle.classList.toggle('danger', on);
  }

  // ---------------- 状态 ----------------

  function tipText() {
    if (sn.mode === 'cache') {
      if (sn.running) {
        return '免代理缓存监听运行中（零证书、不改系统代理、不冲突梯子）。在微信播放绿泡泡短剧会自动捕获带签名的 MP4 直链与封面；点「一键自动翻集」可自动托管下全集。';
      }
      return '当前为「免代理读微信缓存」模式：无需装根证书、不改系统代理、不和梯子冲突。点「开始嗅探」即可实时捕获；刚在微信看过的剧也可以直接点「读取最近缓存」一键导出来。';
    }
    if (sn.running) {
      return '本地代理运行中。在微信里一集一集往下播，每集等剧名和「第N集」显示出来再滑到下一集。看完点「停止嗅探」，系统代理会自动恢复。';
    }
    if (sn.cert && sn.cert.installed) {
      return '本地代理备用模式：证书已装好，点「开始嗅探」会把系统代理指向本机（适合手机连局域网或抓取加密 M3U8）。';
    }
    return '本地代理备用模式：第一次启动会弹一次 Windows 确认框装本地证书，点「是」后系统代理自动指向本机。普通 PC 微信用户建议直接使用「免代理读微信缓存」模式。';
  }

  function renderSniffStatus(s) {
    if (s) {
      sn.running = !!s.running;
      sn.mode = s.mode === 'proxy' ? 'proxy' : 'cache';
      sn.port = Number(s.port) || 0;
      sn.lan = !!s.lan;
      sn.cert = s.cert || null;
      sn.cache = s.cache || null;
      if (s.bind) renderBind(s.bind);
      if (s.autopilot) renderAutopilot(s.autopilot);

      el.sniffModeSelect.value = sn.mode;
      el.sniffModeSelect.disabled = sn.running;
      el.lanMode.checked = !!s.lan;
      el.lanModeWrap.hidden = sn.mode === 'cache';
      el.sniffScanCache.hidden = sn.mode !== 'cache';
      el.sniffPickCache.hidden = sn.mode !== 'cache';

      if (sn.mode === 'cache') {
        el.statMainLabel.textContent = '缓存监听';
        el.statSecondLabel.textContent = '微信缓存目录';
        el.statThirdLabel.textContent = '缓存内有效视频';

        el.dotProxy.classList.toggle('on', sn.running);
        el.proxyText.textContent = sn.running
          ? '实时监听中（免代理、免证书）'
          : '未启动（免代理、不改系统设置）';

        const c = sn.cache || {};
        el.dotCert.classList.toggle('on', !!c.found);
        el.certText.textContent = c.found
          ? `已定位（${c.activeKind || 'Cache_Data'}）`
          : '未检测到，请先在微信打开绿泡泡短剧或手动选目录';
        el.certText.title = c.activeDir || '';
        el.portText.textContent = c.found
          ? `未过期 ${c.validVideos || 0} 条 / 共 ${c.totalVideos || 0} 条`
          : '—';
      } else {
        el.statMainLabel.textContent = '代理';
        el.statSecondLabel.textContent = '本地证书';
        el.statThirdLabel.textContent = '端口';

        if (s.proxy) {
          el.dotProxy.classList.toggle('on', !!s.running && !!s.proxy.pointingHere);
          el.proxyText.textContent = s.running
            ? (s.proxy.pointingHere
              ? `运行中，系统代理已指向 127.0.0.1:${s.port}`
              : `运行中，但系统代理没指过来（${s.proxy.server || '手动设置'}）`)
            : '已停止（系统代理已恢复）';
        }
        const cert = sn.cert;
        if (!cert) {
          el.dotCert.classList.remove('on');
          el.certText.textContent = '未检查';
        } else {
          el.dotCert.classList.toggle('on', !!cert.installed);
          el.certText.textContent = cert.installed
            ? `已信任（${cert.validTo || ''} 到期）`
            : (cert.canInstall ? '未安装，点「开始嗅探」会自动装' : '当前系统不支持自动安装');
        }
        el.portText.textContent = s.running
          ? `${s.port}${s.lan && s.lanIps && s.lanIps.length ? ` · 手机用 ${s.lanIps[0]}:${s.port}` : ''}`
          : '—';
      }

      el.captureText.textContent = `${s.captures || 0} 条`;
      const winInfo = s.window && s.window.drama
        ? ` · 《${s.window.drama}》${s.window.ep ? ` 第${s.window.ep}${s.window.totalEps ? `/${s.window.totalEps}` : ''}集` : ''}`
        : '';
      el.sniffStatusText.textContent = s.running
        ? `${sn.mode === 'cache' ? '正在免代理监听' : '正在代理抓取'}${winInfo}`
        : '未开始';
      el.sniffTip.textContent = tipText();
    }
    if (!el.sniffToggle.disabled) {
      el.sniffToggle.textContent = sn.running ? '停止嗅探' : '开始嗅探';
      el.sniffToggle.classList.toggle('danger', !!sn.running);
    }
  }

  // ---------------- 当前剧封面 ----------------

  function renderCover(info) {
    sn.cover = info && info.available ? info : null;
    if (!sn.cover) {
      el.coverInfo.textContent = '当前剧封面：还没抓到。在微信里打开这部剧的播放页，封面会自动记下来。';
      el.coverInfo.className = 'kit-muted kit-grow';
      el.coverDownload.disabled = true;
      if (el.coverThumb) { el.coverThumb.hidden = true; el.coverThumb.removeAttribute('src'); }
      if (el.coverCycle) el.coverCycle.hidden = true;
      return;
    }
    const who = sn.cover.drama ? `「${sn.cover.drama}」` : '当前剧';
    const stale = sn.cover.stale ? '（有点旧了，重新打开这部剧会更准）' : '';
    const count = Number(sn.cover.candidateCount) || 1;
    const idx = Number(sn.cover.candidateIndex) || 1;
    const lockTag = sn.cover.locked ? ' · 已锁定' : '';
    el.coverInfo.textContent = `当前剧封面：${who} ${sn.cover.tail || ''} ${sn.cover.size ? `· ${formatBytes(sn.cover.size)}` : ''}${lockTag}${stale}`;
    el.coverInfo.className = 'kit-secondary kit-grow';
    el.coverDownload.disabled = false;
    if (el.coverThumb) {
      if (sn.cover.url) {
        el.coverThumb.src = sn.cover.url;
        el.coverThumb.hidden = false;
      } else {
        el.coverThumb.hidden = true;
      }
    }
    if (el.coverCycle) {
      el.coverCycle.hidden = count <= 1;
      el.coverCycle.textContent = `换一张 (${idx}/${count})`;
    }
  }

  async function refreshCover() {
    try {
      renderCover(await invoke('sniff.cover'));
    } catch (err) {
      renderCover(null);
    }
  }

  // ---------------- 自动下载 ----------------

  function autoKeyword() {
    return el.sniffQ.value.trim();
  }

  function renderAuto() {
    const on = !!el.autoDownload.checked;
    el.sniffAuto.hidden = !on;
    if (!on) return;
    const q = autoKeyword();
    el.sniffAuto.className = q ? 'kit-muted' : 'kit-secondary warn';
    el.sniffAuto.textContent = q
      ? `自动下载已开：抓到剧名含「${q}」的视频会直接 6 线程下到导出目录，不用回来勾选。`
      : '还差一步：在左边的搜索框里填剧名，抓到时才能认出是哪部剧。';
  }

  function pushAutoDownload(q) {
    invoke('sniff.set', { autoDownload: !!el.autoDownload.checked, autoDownloadQ: q }).catch(handleError);
  }

  el.autoDownload.addEventListener('change', () => {
    renderAuto();
    const on = !!el.autoDownload.checked;
    const q = autoKeyword();
    if (on && !q) toast('先在左边的搜索框里填剧名，勾上「自动下载」才有用', 'warn');
    pushAutoDownload(on ? q : '');
  });

  // ---------------- 列表 ----------------

  function sniffRow(it) {
    const checked = sn.selected.has(it.id);
    const box = h('input', {
      type: 'checkbox',
      checked: checked || undefined,
      disabled: it.done || undefined,
      onChange: (e) => {
        if (e.target.checked) sn.selected.add(it.id);
        else sn.selected.delete(it.id);
        updateSniffSel();
      }
    });
    const status = it.done
      ? h('span', { class: 'kit-badge ok' }, '已下载')
      : h('button', {
        class: 'kit-btn sm ghost',
        onClick: () => copyUrl(it.id)
      }, '复制');
    const subParts = [
      it.appName || (it.appid ? it.appid : ''),
      it.qualityTag || '',
      it.host,
      it.hits > 1 ? `抓过 ${it.hits} 次` : ''
    ].filter(Boolean);
    const canBind = !!it.appid && sn.bind.appid !== it.appid;
    const pending = !it.title && it.titleState === 'pending';
    const unknown = !it.title && it.titleState === 'unknown';
    const isCacheItem = it.titleState === 'cache';
    const remainMin = it.expiresAtMs ? Math.max(0, Math.round((it.expiresAtMs - Date.now()) / 60000)) : 0;
    const cacheHint = isCacheItem
      ? (it.cacheExpired
        ? '链接签名已失效，请在微信里重新播放该集后再试'
        : `微信最近缓存${remainMin ? ` · 签名剩余约 ${remainMin} 分钟` : ''} · 可直接勾选下载；想要自动配剧名和集号，请先点「开始嗅探」再翻集`)
      : '';
    const nameText = it.title
      || (it.isCover ? (it.drama ? `${it.drama} · 封面` : '封面') : '')
      || (pending ? '等播到这一集…' : '')
      || (unknown ? (it.drama ? `${it.drama} · 集号不明` : '集号不明') : '')
      || it.tail || it.url;
    return h('tr', null,
      h('td', null, box),
      h('td', { class: 'url-cell' },
        h('div', { class: 'cell-name', title: it.title ? `${it.title}\n${it.url}` : it.url },
          nameText),
        h('div', { class: 'cell-sub', title: it.url }, subParts.join(' · ')),
        it.title && !isCacheItem ? h('div', { class: 'cell-sub' }, it.tail || '') : null,
        cacheHint
          ? h('div', { class: it.cacheExpired ? 'cell-sub warn' : 'cell-sub' }, cacheHint)
          : null,
        pending
          ? h('div', { class: 'cell-sub' }, '提前预载的，等窗口切到这一集再起名；一直没播到就标「集号不明」')
          : null,
        unknown
          ? h('div', { class: 'cell-sub' }, '没等到窗口的「第N集」，保存时写集号不明，不猜集数')
          : null,
        it.fromMemo
          ? h('div', { class: 'cell-sub' }, '这集播放时用的是本地缓存、没发请求；地址是之前抓到的，下载失败就先拖动进度条再点「补抓当前集」')
          : null,
        it.error ? h('div', { class: 'cell-sub warn', title: it.error }, `上次失败：${it.error}`) : null,
        canBind ? h('div', { style: 'margin-top:4px' }, h('button', {
          class: 'kit-btn sm ghost',
          onClick: (e) => busy(e.currentTarget, () => bindItem(it.id))
        }, '就是这个程序，绑定它')) : null),
      h('td', null, h('span', { class: `tag ${it.kind}` }, it.label)),
      h('td', { class: 'num' }, it.size ? formatBytes(it.size) : '—'),
      h('td', null, status));
  }

  function updateSniffSel() {
    const n = sn.selected.size;
    el.sniffSelInfo.textContent = n ? `已勾选 ${n} 条地址` : '还没有勾选地址';
    el.sniffSelInfo.className = n ? 'kit-secondary' : 'kit-muted';
  }

  function emptyText() {
    if (sn.hidden) return `这个程序还没抓到东西，另有 ${sn.hidden} 条是别的程序发的（取消「只看这个」可以看到）。`;
    const filtered = sn.filter.kind !== 'all' || sn.filter.q || sn.filter.drama;
    if (sn.filter.drama) {
      return `没有剧名含「${sn.filter.drama}」的记录`
        + (sn.noTitle
          ? `。另有 ${sn.noTitle} 条还没认出剧名：等下剧名和「第N集」显示出来再往下滑。`
          : '。清空「剧名」框就能看全部。');
    }
    if (filtered) return '没有符合筛选条件的记录，换个关键词或把类型改成「全部类型」试试。';
    if (sn.running) {
      return sn.mode === 'cache'
        ? '免代理缓存监听已开启。在微信里播放短剧，或点上方「读取最近缓存」导入刚看过的集。'
        : '还没抓到东西。在微信里播放一集短剧试试。';
    }
    return '点上面的「开始嗅探」，然后去微信里播放短剧（或直接点「读取最近缓存」）。';
  }

  function renderSniffList() {
    clear(el.sniffBody);
    if (!sn.items.length) {
      el.sniffBody.append(h('tr', null, h('td', { colspan: 5 },
        h('div', { class: 'kit-muted', style: 'padding:16px 0;text-align:center' }, emptyText()))));
    } else {
      el.sniffBody.append(...sn.items.map(sniffRow));
    }
    const parts = [];
    if (sn.items.length) parts.push(`${sn.items.length} 条`);
    if (sn.hidden) parts.push(`藏了别的程序 ${sn.hidden} 条`);
    if (sn.filter.drama && sn.noTitle) parts.push(`没认出剧名 ${sn.noTitle} 条`);
    el.sniffListCount.textContent = parts.join(' · ');
    updateSniffSel();
  }

  function renderDramaSummary(dramas) {
    if (!el.dramaSummary) return;
    const list = Array.isArray(dramas) ? dramas : [];
    clear(el.dramaSummary);
    if (!list.length) {
      el.dramaSummary.hidden = true;
      return;
    }
    el.dramaSummary.hidden = false;
    for (const d of list) {
      const active = sn.filter.drama && sn.filter.drama === d.drama;
      const countText = d.totalEps
        ? `已抓 ${d.capturedCount}/${d.totalEps} 集`
        : `已抓 ${d.capturedCount} 集`;
      const doneText = d.doneCount ? ` · 已下 ${d.doneCount}` : '';
      const missText = d.missingCount > 0
        ? `缺第 ${d.missingEps.slice(0, 6).join('、')}${d.missingCount > 6 ? ` 等${d.missingCount}集` : ' 集'}`
        : (d.totalEps && d.capturedCount >= d.totalEps ? '全集齐' : '');
      const chip = h('div', {
        class: `drama-chip${active ? ' active' : ''}`,
        title: active ? '点击取消筛选，显示全部' : `点击只看《${d.drama}》`,
        onClick: () => {
          const next = active ? '' : d.drama;
          el.prefixInput.value = next;
          sn.prefix = next;
          sn.prefixLocked = !!next;
          sn.filter.drama = next;
          invoke('sniff.set', { prefix: next, locked: !!next }).catch(handleError);
          refreshSniffList();
        }
      },
        h('strong', null, d.drama),
        h('span', null, `${countText}${doneText}`),
        missText ? h('span', { class: d.missingCount > 0 ? 'd-miss' : 'kit-muted' }, missText) : null);
      el.dramaSummary.append(chip);
    }
  }

  async function refreshSniffList() {
    try {
      const res = await invoke('sniff.list', Object.assign({ limit: 400 }, sn.filter));
      sn.items = res.items || [];
      sn.hidden = res.hidden || 0;
      sn.noTitle = res.noTitle || 0;
      if (res.bind) renderBind(res.bind);
      renderDramaSummary(res.dramas);
      const alive = new Set(sn.items.map((x) => x.id));
      for (const id of Array.from(sn.selected)) if (!alive.has(id)) sn.selected.delete(id);
      renderSniffList();
      if (res.totalBytes) el.captureText.textContent = `${res.total} 条 · ${formatBytes(res.totalBytes)}`;
      else el.captureText.textContent = `${res.total || 0} 条`;
    } catch (err) {
      handleError(err);
    }
  }

  async function copyUrl(id) {
    try {
      await invoke('sniff.copy', { id });
      toast('地址已复制', 'ok');
    } catch (err) {
      handleError(err);
    }
  }

  async function refreshSniffState() {
    try {
      const s = await invoke('sniff.state');
      renderSniffStatus(s);
    } catch (err) {
      handleError(err);
    }
  }

  // ---------------- 模式切换 / 开始 / 停止 ----------------

  el.sniffModeSelect.addEventListener('change', async () => {
    const mode = el.sniffModeSelect.value === 'proxy' ? 'proxy' : 'cache';
    try {
      await invoke('sniff.set', { mode });
      await refreshSniffState();
      toast(mode === 'cache' ? '已切到「免代理读微信缓存」模式（推荐）' : '已切到「本地代理抓包」备用模式', 'ok');
    } catch (err) {
      handleError(err);
    }
  });

  el.sniffToggle.addEventListener('click', async () => {
    const btn = el.sniffToggle;
    if (btn.disabled) return;
    const stopping = sn.running;
    btn.disabled = true;
    btn.textContent = stopping ? '正在停止…' : '正在启动…';
    try {
      const s = stopping
        ? await invoke('sniff.stop')
        : await invoke('sniff.start', { mode: el.sniffModeSelect.value, lan: el.lanMode.checked });
      renderSniffStatus(s);
      if (s && s.running) {
        if (s.mode === 'cache') {
          toast('免代理缓存监听已启动（零证书、不改代理），去微信播放短剧吧', 'ok');
        } else {
          toast(`代理嗅探已开始（端口 ${s.port}），去微信里播放短剧吧`, 'ok');
          if (s.cert && !s.cert.installed && s.cert.canInstall) {
            toast('证书还没装进系统，HTTPS 地址抓不到：再点一次「开始嗅探」，在弹窗里点「是」', 'warn');
          }
        }
      } else {
        toast(sn.mode === 'cache' ? '缓存监听已停止' : '嗅探已停止，系统代理已恢复', 'ok');
      }
    } catch (err) {
      handleError(err);
    } finally {
      btn.disabled = false;
      await refreshSniffState();
    }
  });

  el.sniffScanCache.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try {
      const r = await invoke('sniff.cache.scan', { onlyValid: true });
      await refreshSniffList();
      await refreshCover();
      if (r.imported > 0) {
        if (sn.items.length === 0 && (sn.filter.q || sn.filter.drama || sn.filter.kind !== 'all')) {
          toast(`已读出 ${r.imported} 条有效视频，但当前筛选/搜索框隐藏了全部条目，请清空搜索框或剧名筛选查看`, 'warn', 5000);
        } else {
          toast(`已从微信缓存读出 ${r.imported} 条有效视频（正在自动获取文件大小，可直接勾选下载）`, 'ok', 4200);
        }
      } else {
        toast('微信缓存里目前没有 2 小时内未过期的新视频，请先在微信里播放一集再点', 'warn', 4000);
      }
    } catch (err) {
      handleError(err);
    }
  }));

  el.sniffPickCache.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try {
      const r = await invoke('sniff.cache.pick');
      if (r && !r.canceled) {
        toast(`已指定缓存目录：${r.dir}`, 'ok');
        await refreshSniffState();
      }
    } catch (err) {
      handleError(err);
    }
  }));

  el.autopilotToggle.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try {
      if (sn.autopilot && sn.autopilot.running) {
        const st = await invoke('sniff.autopilot.stop');
        renderAutopilot(st);
        toast('已停止自动翻集', 'ok');
      } else {
        const st = await invoke('sniff.autopilot.start', { autoDownload: true });
        renderAutopilot(st);
        const safeDrama = String((st && (st.effectiveDrama || st.drama)) || '').trim();
        const isNoise = isNoiseTitle(safeDrama);
        if (safeDrama && !isNoise) {
          const nextAutoQ = String((st && st.autoDownloadQ) || '').trim();
          if (nextAutoQ) {
            el.sniffQ.value = nextAutoQ;
            sn.filter.q = nextAutoQ;
          } else if (!el.sniffQ.value.trim()) {
            el.sniffQ.value = safeDrama;
            sn.filter.q = safeDrama;
          }
          if (!sn.prefixLocked && !el.prefixInput.value.trim()) {
            el.prefixInput.value = safeDrama;
            sn.prefix = safeDrama;
          }
          el.autoDownload.checked = true;
          renderAuto();
        }
        await refreshSniffState();
        toast(st.message || '已开启一键自动翻集', 'ok', 4000);
      }
    } catch (err) {
      handleError(err);
    }
  }));

  el.autopilotStopBtn.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const st = await invoke('sniff.autopilot.stop');
    renderAutopilot(st);
    toast('已停止自动翻集', 'ok');
  }));

  el.lanMode.addEventListener('change', (e) => busy(e.currentTarget, async () => {
    const lan = el.lanMode.checked;
    try {
      await invoke('sniff.set', { lan });
      if (sn.running && sn.mode === 'proxy') {
        await invoke('sniff.stop');
        const s = await invoke('sniff.start', { mode: 'proxy', lan });
        renderSniffStatus(s);
        toast(lan ? '已切到局域网模式，手机和电脑连同一个 Wi-Fi，在手机上把代理设成本机 IP' : '已切回仅本机', 'ok');
      }
    } catch (err) {
      handleError(err);
    }
  }));

  el.captureImages.addEventListener('change', () => {
    invoke('sniff.set', { captureImages: el.captureImages.checked })
      .then(() => refreshSniffList())
      .catch(handleError);
  });

  el.sniffRecover.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try {
      const r = await invoke('sniff.recover');
      if (r.reason === 'recovered' && r.added) {
        toast(`已补回「${r.label}」：这集没发网络请求，用的是之前记下的地址`, 'ok');
      } else {
        toast(`「${r.label}」已经在列表里了`, 'ok');
      }
      await refreshSniffList();
    } catch (err) {
      handleError(err);
    }
  }));

  if (el.coverCycle) {
    el.coverCycle.addEventListener('click', () => {
      invoke('sniff.cover.cycle', { step: 1 }).then(renderCover).catch(handleError);
    });
  }

  el.coverDownload.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try {
      const r = await invoke('sniff.cover.download', { dir: state.exportDir });
      toast(r.text || '封面已保存', 'ok');
    } catch (err) {
      handleError(err);
    }
  }));

  // ---------------- 绑定 ----------------

  async function bindItem(id) {
    try {
      const r = await invoke('sniff.bind.item', { id });
      renderBind(r.bind);
      await refreshSniffList();
      toast(`已绑定 ${(r.bind && (r.bind.name || r.bind.appid)) || '这个小程序'}，列表只看它`, 'ok');
    } catch (err) {
      handleError(err);
    }
  }

  el.bindBtn.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const text = el.bindInput.value.trim();
    if (!text) {
      toast('先粘贴「#小程序://名字/短链」或 AppID', 'warn');
      el.bindInput.focus();
      return;
    }
    try {
      const r = await invoke('sniff.bind', { text });
      renderBind(r.bind);
      await refreshSniffList();
      toast(r.hint || '已绑定', r.resolved ? 'ok' : 'warn');
    } catch (err) {
      handleError(err);
    }
  }));

  el.bindInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      el.bindBtn.click();
    }
  });

  el.unbindBtn.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try {
      const r = await invoke('sniff.unbind');
      renderBind(r.bind);
      el.bindInput.value = '';
      await refreshSniffList();
      toast('已解除绑定', 'ok');
    } catch (err) {
      handleError(err);
    }
  }));

  el.bindOnly.addEventListener('change', () => {
    invoke('sniff.set', { bindOnly: el.bindOnly.checked })
      .then((r) => {
        if (r && r.bind) renderBind(r.bind);
        return refreshSniffList();
      })
      .catch(handleError);
  });

  // ---------------- 剧名 / 筛选 ----------------

  function isNoiseTitle(text) {
    const s = String(text || '').trim();
    if (!s) return true;
    return /^(?:\d+|\d{1,4}\s*[-/／]\s*\d{1,4}|第\s*\d+\s*集|(?:共|全)\s*\d+\s*集|\d+\s*集全|更新至\s*第?\s*\d+\s*集|热评|选集|目录|简介|继续观看|免费观看)$/.test(s)
      || /(?:已|上次)?(?:观看|看到)(?:至|到)?\s*第?\s*\d+\s*集/.test(s);
  }

  let prefixProbeAt = 0;
  async function fillPrefixFromWindow() {
    if (sn.prefixLocked || sn.prefix || el.prefixInput.value.trim()) return;
    if (Date.now() - prefixProbeAt < 3000) return;
    prefixProbeAt = Date.now();
    try {
      const r = await invoke('title.window');
      const drama = String((r && r.drama) || '').trim();
      if (!drama || isNoiseTitle(drama) || sn.prefixLocked || sn.prefix || el.prefixInput.value.trim()) return;
      sn.prefix = drama;
      el.prefixInput.value = drama;
      invoke('sniff.set', { prefix: drama, auto: true }).catch(handleError);
    } catch (e) { /* ignore */ }
  }

  let prefixTimer = null;
  el.prefixInput.addEventListener('input', () => {
    const immediate = el.prefixInput.value.trim();
    sn.prefixLocked = !!immediate;
    if (prefixTimer) clearTimeout(prefixTimer);
    prefixTimer = setTimeout(() => {
      sn.prefix = el.prefixInput.value.trim();
      sn.prefixLocked = !!sn.prefix;
      sn.filter.drama = sn.prefix;
      invoke('sniff.set', { prefix: sn.prefix, locked: sn.prefixLocked }).catch(handleError);
      refreshSniffList();
    }, 250);
  });

  el.sniffKind.addEventListener('change', () => {
    sn.filter.kind = el.sniffKind.value;
    refreshSniffList();
  });

  let sniffQTimer = null;
  el.sniffQ.addEventListener('input', () => {
    renderAuto();
    if (sniffQTimer) clearTimeout(sniffQTimer);
    sniffQTimer = setTimeout(() => {
      sn.filter.q = el.sniffQ.value.trim();
      if (el.autoDownload.checked) pushAutoDownload(sn.filter.q);
      refreshSniffList();
    }, 250);
  });

  // ---------------- 列表操作 ----------------

  document.getElementById('sniffSelectAll').addEventListener('click', () => {
    for (const it of sn.items) if (!it.done) sn.selected.add(it.id);
    renderSniffList();
  });

  document.getElementById('sniffSelectNone').addEventListener('click', () => {
    sn.selected.clear();
    renderSniffList();
  });

  document.getElementById('sniffClearList').addEventListener('click', (e) => busy(e.currentTarget, async () => {
    await invoke('sniff.clear');
    sn.selected.clear();
    await refreshSniffList();
  }));

  const forgetMemoBtn = document.getElementById('sniffForgetMemo');
  if (forgetMemoBtn) {
    forgetMemoBtn.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      try {
        const r = await invoke('sniff.memo.clear', { drama: sn.prefix || sn.filter.drama || '' });
        sn.selected.clear();
        await refreshSniffList();
        const count = Math.max(Number(r && r.entriesRemoved) || 0, Number(r && r.titlesRemoved) || 0);
        if (r && r.scope === 'drama' && r.drama) {
          toast(`已清空列表并重置《${r.drama}》集号记忆（清除 ${count} 条），请在微信重新拖动进度条或切集抓取`, 'ok', 4500);
        } else {
          toast(`已清空列表并重置全部集号记忆（清除 ${count} 条），请在微信重新拖动进度条或切集抓取`, 'ok', 4500);
        }
      } catch (err) {
        handleError(err);
      }
    }));
  }

  el.sniffLog.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try {
      const log = await invoke('sniff.log', { limit: 200 });
      if (!log.exists || !log.tail.trim()) {
        toast('还没有日志，先抓一次再点', 'warn');
        return;
      }
      await invoke('sniff.log.reveal');
      toast('日志已打开，最后几条：' + log.tail.trim().split('\n').slice(-3).join(' | '), 'ok');
    } catch (err) {
      handleError(err);
    }
  }));

  document.getElementById('sniffDownload').addEventListener('click', (e) => busy(e.currentTarget, async () => {
    if (!sn.selected.size) {
      toast('先勾选要下载的地址', 'warn');
      return;
    }
    try {
      await invoke('sniff.download', {
        ids: Array.from(sn.selected),
        prefix: sn.prefix
      });
    } catch (err) {
      handleError(err);
    }
  }));

  document.getElementById('openExportDir').addEventListener('click', (e) => busy(e.currentTarget, () => invoke('open.dir', { dir: state.exportDir })));

  // ---------------- 事件 ----------------

  Kit.on('job', (job) => {
    if (!job || job.state !== 'done') return;
    if (job.kind === 'sniff-export') {
      const r = job.result || {};
      if (r.text) toast(r.text, r.failed ? 'warn' : 'ok');
      if (r.files && r.files.length) sn.selected.clear();
      refreshSniffList();
    }
  });

  Kit.on('sniff:state', (s) => renderSniffStatus(s));
  Kit.on('sniff:cover', (info) => renderCover(info));
  Kit.on('sniff:autopilot', (ap) => renderAutopilot(ap));

  let sniffRefreshTimer = null;
  Kit.on('sniff:capture', () => {
    if (sn.running) fillPrefixFromWindow();
    if (sniffRefreshTimer) return;
    sniffRefreshTimer = setTimeout(() => {
      sniffRefreshTimer = null;
      refreshSniffList();
    }, 60);
  });

  // ---------------- 启动 ----------------

  await Kit.init();
  const [info, paths] = await Promise.all([
    invoke('init').catch(() => ({})),
    invoke('paths').catch(() => ({}))
  ]);
  state.exportDir = info.exportDir || (paths && paths.exportDir) || '';

  if (info.sniff) {
    sn.mode = info.sniff.mode === 'proxy' ? 'proxy' : 'cache';
    sn.lan = !!info.sniff.lan;
    sn.captureImages = !!info.sniff.captureImages;
    sn.prefix = info.sniff.prefix || '';
    sn.prefixLocked = !!info.sniff.prefixLocked;
    el.sniffModeSelect.value = sn.mode;
    el.lanMode.checked = sn.lan;
    el.captureImages.checked = sn.captureImages;
    el.prefixInput.value = sn.prefix;
    el.autoDownload.checked = !!info.sniff.autoDownload;
    const autoQ = String(info.sniff.autoDownloadQ || '').trim();
    if (autoQ) {
      el.sniffQ.value = autoQ;
      sn.filter.q = autoQ;
    }
    renderAuto();
  }

  await Kit.mountJobs(el.jobsSniff, { emptyText: '下载短剧的进度会显示在这里。' });

  await refreshSniffState();
  await refreshSniffList();
  await refreshCover();

  window.__appReady = true;
})();
