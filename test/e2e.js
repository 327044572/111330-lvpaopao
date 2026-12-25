'use strict';

/**
 * 端到端测试：安装 → 打开 → 页面初始化 → 扫描 → 导出 → 关窗重开 → 停止 → 卸载。
 * 在仓库根目录运行： npx electron plugins/com.111330.lvpaopao/test/e2e.js
 * test/ 目录不会被打进插件包。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app } = require('electron');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lvpaopao-e2e-'));
app.setPath('userData', TMP);
app.setPath('downloads', path.join(TMP, 'Downloads'));
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const pluginManager = require(path.join(ROOT, 'src', 'pluginManager'));
const pluginRuntime = require(path.join(ROOT, 'src', 'pluginRuntime'));
const { packPlugin } = require(path.join(ROOT, 'scripts', 'pack-plugin'));

const PLUGIN_ID = 'com.111330.lvpaopao';
const PLUGIN_DIR = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log('  ✓ ' + name); }
  else { failed += 1; console.log('  ✗ ' + name + (detail !== undefined ? ' — ' + detail : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 15000, step = 200) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { /* 继续等 */ }
    await sleep(step);
  }
  return null;
}
const pluginWindow = () => pluginRuntime.listWindows(PLUGIN_ID).find((w) => w && !w.isDestroyed()) || null;
const js = (win, code) => win.webContents.executeJavaScript(code, true);

function mkFixture() {
  const root = fs.mkdtempSync(path.join(TMP, 'wx-'));
  const img = path.join(root, 'FileStorage', 'Image', '2024-05');
  const vid = path.join(root, 'FileStorage', 'Video', '2024-05');
  fs.mkdirSync(img, { recursive: true });
  fs.mkdirSync(vid, { recursive: true });
  const plain = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 9)]);
  const enc = Buffer.allocUnsafe(plain.length);
  for (let i = 0; i < plain.length; i += 1) enc[i] = plain[i] ^ 0x42;
  fs.writeFileSync(path.join(img, 'p.dat'), enc);
  fs.writeFileSync(path.join(vid, 'v.mp4'), Buffer.alloc(2048, 2));
  return root;
}

async function main() {
  const packed = packPlugin(PLUGIN_DIR, { out: path.join(TMP, 'dist') });
  const record = await pluginManager.install({ zipPath: packed.file, meta: null, sourceType: 'file' });
  check('按正式流程安装', !!record && record.id === PLUGIN_ID);

  pluginManager.markStandaloneSession(PLUGIN_ID, true);
  pluginRuntime.ensureStandalone(pluginManager.get(PLUGIN_ID));
  let win = await waitFor(pluginWindow, 20000);
  check('打开后出现插件窗口', !!win);

  if (win) {
    const consoleErrors = [];
    win.webContents.on('console-message', (_e, level, msg) => {
      if (level >= 3) consoleErrors.push(String(msg || ''));
    });
    check('页面初始化完成', !!(await waitFor(() => js(win, 'window.__appReady === true'), 15000)));

    const info = await js(win, "Kit.invoke('init').then(d => ({d}), e => ({e: e.message}))");
    check('init 返回设置与目录识别', !!info.d && typeof info.d.exportDir === 'string', JSON.stringify(info));

    const fixture = mkFixture();
    const scan = await js(win, `Kit.invoke('kit:settings.set', { wxDir: ${JSON.stringify(fixture)} })
      .then(() => Kit.invoke('scan'))
      .then(d => ({d}), e => ({e: e.message}))`);
    check('能发起扫描任务', !!scan.d && !!scan.d.jobId, JSON.stringify(scan));

    const summary = await waitFor(async () => {
      const s = await js(win, "Kit.invoke('scan:summary').then(d => ({d}), e => ({e: e.message}))");
      return s && s.d && s.d.total ? s.d : null;
    }, 20000, 300);
    check('扫描到 2 个文件', !!summary && summary.total === 2, JSON.stringify(summary));

    const page = await js(win, "Kit.invoke('scan:page', {limit: 10}).then(d => ({d}), e => ({e: e.message}))");
    check('分页接口返回条目', !!page.d && page.d.items.length === 2, JSON.stringify(page));
    check('图片被识别为 image', !!page.d && page.d.items.some((i) => i.type === 'image'));

    const ids = page.d.items.map((i) => i.id);
    const dest = path.join(TMP, 'out');
    const exp = await js(win, `Kit.invoke('export', { ids: ${JSON.stringify(ids)}, destDir: ${JSON.stringify(dest)}, keepFolder: true })
      .then(d => ({d}), e => ({e: e.message}))`);
    check('能发起导出任务', !!exp.d && !!exp.d.jobId, JSON.stringify(exp));

    const jobs = await waitFor(async () => {
      const list = await js(win, "Kit.invoke('kit:jobs.list').then(d => ({d}), e => ({e: e.message}))");
      const item = list.d && list.d.find((j) => j.kind === 'export');
      return item && item.state === 'done' ? item : null;
    }, 30000, 300);
    check('导出任务完成', !!jobs, JSON.stringify(jobs));
    check('导出了 2 个文件', !!jobs && jobs.result.copied === 2, JSON.stringify(jobs && jobs.result));
    check('目标目录里有 mp4 和还原后的 jpg',
      fs.existsSync(path.join(dest, 'FileStorage', 'Video', '2024-05', 'v.mp4')) &&
      fs.existsSync(path.join(dest, 'FileStorage', 'Image', '2024-05', 'p.jpg')));

    // 短剧嗅探：只验证状态与界面，不真的改系统代理（那会影响跑测试的这台机器）
    const sniffState = await js(win, "Kit.invoke('sniff.state').then(d => ({d}), e => ({e: e.message}))");
    check('嗅探状态可读，默认未运行', !!sniffState.d && sniffState.d.running === false, JSON.stringify(sniffState));
    check('默认嗅探模式为免代理读微信缓存（cache）',
      !!sniffState.d && sniffState.d.mode === 'cache' && !!sniffState.d.cache && !!sniffState.d.autopilot,
      JSON.stringify(sniffState.d && { mode: sniffState.d.mode, cache: sniffState.d.cache, autopilot: sniffState.d.autopilot }));
    check('本地 CA 已生成并给出指纹',
      !!sniffState.d && !!sniffState.d.cert && !!sniffState.d.cert.thumbprint, JSON.stringify(sniffState.d && sniffState.d.cert));
    check('证书默认未装进系统', !!sniffState.d && sniffState.d.cert.installed === false);

    const v3Ui = await js(win, `({
      modeVal: document.getElementById('sniffModeSelect') && document.getElementById('sniffModeSelect').value,
      hasScanCache: !!document.getElementById('sniffScanCache'),
      hasAutopilot: !!document.getElementById('autopilotToggle'),
      hasPickCache: !!document.getElementById('sniffPickCache'),
      hasDramaSummary: !!document.getElementById('dramaSummary')
    })`);
    check('v3.1 界面具备模式切换、读取最近缓存、自动翻集、选目录、按剧汇总控件',
      v3Ui.modeVal === 'cache' && v3Ui.hasScanCache && v3Ui.hasAutopilot && v3Ui.hasPickCache && v3Ui.hasDramaSummary,
      JSON.stringify(v3Ui));

    const sniffList = await js(win, "Kit.invoke('sniff.list').then(d => ({d}), e => ({e: e.message}))");
    check('捕获列表初始为空且返回 dramas 汇总数组', !!sniffList.d && sniffList.d.total === 0 && Array.isArray(sniffList.d.dramas), JSON.stringify(sniffList));

    // 没开嗅探时读窗口标题应该返回空，但不能抛错
    const winTitle = await js(win, "Kit.invoke('title.window').then(d => ({d}), e => ({e: e.message}))");
    check('没开嗅探时也能查窗口剧名，返回空而不报错',
      !!winTitle.d && winTitle.d.supported === true && winTitle.d.label === '', JSON.stringify(winTitle));

    const coverInfo = await js(win, "Kit.invoke('sniff.cover').then(d => ({d}), e => ({e: e.message}))");
    check('封面接口可读，没抓到时 available:false',
      !!coverInfo.d && coverInfo.d.available === false, JSON.stringify(coverInfo));

    const recover = await js(win, "Kit.invoke('sniff.recover').then(d => ({d}), e => ({e: e.message}))");
    check('没窗口时「补抓当前集」给出中文提示',
      !!recover.e && /剧名/.test(recover.e), JSON.stringify(recover));

    const sniffExtrasUi = await js(win, `({
      hasRecover: !!document.getElementById('sniffRecover'),
      hasCover: !!document.getElementById('coverDownload'),
      coverText: document.getElementById('coverInfo').textContent
    })`);
    check('界面有「补抓当前集」和「下载封面」',
      sniffExtrasUi.hasRecover && sniffExtrasUi.hasCover && /封面/.test(sniffExtrasUi.coverText),
      JSON.stringify(sniffExtrasUi));


    const ui = await js(win, `({
      tabs: document.querySelectorAll('.kit-tab').length,
      sniffVisible: document.getElementById('viewSniff').classList.contains('active'),
      hasToggle: !!document.getElementById('sniffToggle'),
      hasCertBtn: !!document.getElementById('installCert'),
      hasChat: !!document.getElementById('viewChat')
    })`);
    check('只有短剧嗅探一个界面，聊天文件已去掉',
      ui.tabs === 0 && ui.sniffVisible && ui.hasToggle && !ui.hasCertBtn && !ui.hasChat, JSON.stringify(ui));
    check('开始嗅探只有一个按钮，文字是「开始嗅探」',
      await js(win, "document.getElementById('sniffToggle').textContent.trim() === '开始嗅探'"));

    const dramaFilter = await js(win, "Kit.invoke('sniff.list', { drama: '不存在的剧' }).then(d => ({d}), e => ({e: e.message}))");
    check('剧名筛选参数可用，没认出剧名的会单独报数',
      !!dramaFilter.d && dramaFilter.d.total === 0 && dramaFilter.d.noTitle === 0, JSON.stringify(dramaFilter));

    // 自动下载：搜索框旁边的勾选框，勾上以后剧名就是关键词
    const autoUi = await js(win, `({
      hasBox: !!document.getElementById('autoDownload'),
      checked: document.getElementById('autoDownload').checked,
      nextToSearch: !!(document.getElementById('sniffQ').nextElementSibling
        && document.getElementById('sniffQ').nextElementSibling.querySelector('#autoDownload')),
      lineHidden: document.getElementById('sniffAuto').hidden
    })`);
    check('搜索框旁边有「自动下载」勾选框，默认没勾',
      autoUi.hasBox && autoUi.checked === false && autoUi.nextToSearch && autoUi.lineHidden, JSON.stringify(autoUi));

    const autoOn = await js(win, `new Promise((resolve) => {
      const q = document.getElementById('sniffQ');
      q.value = '测试剧';
      q.dispatchEvent(new Event('input'));
      const box = document.getElementById('autoDownload');
      box.checked = true;
      box.dispatchEvent(new Event('change'));
      setTimeout(() => resolve({
        line: document.getElementById('sniffAuto').textContent,
        hidden: document.getElementById('sniffAuto').hidden
      }), 600);
    })`);
    check('勾上后提示自动下载的关键词', !autoOn.hidden && /测试剧/.test(autoOn.line), JSON.stringify(autoOn));

    const autoSaved = await js(win, "Kit.invoke('init').then(d => ({d}), e => ({e: e.message}))");
    check('自动下载的开关和剧名存进设置',
      !!autoSaved.d && autoSaved.d.sniff.autoDownload === true && autoSaved.d.sniff.autoDownloadQ === '测试剧',
      JSON.stringify(autoSaved.d && autoSaved.d.sniff));

    await js(win, `new Promise((resolve) => {
      document.getElementById('autoDownload').checked = false;
      document.getElementById('autoDownload').dispatchEvent(new Event('change'));
      const q = document.getElementById('sniffQ');
      q.value = '';
      q.dispatchEvent(new Event('input'));
      setTimeout(resolve, 600);
    })`);
    const autoOff = await js(win, "Kit.invoke('init').then(d => ({d}), e => ({e: e.message}))");
    check('取消勾选就关掉自动下载',
      !!autoOff.d && autoOff.d.sniff.autoDownload === false && autoOff.d.sniff.autoDownloadQ === '',
      JSON.stringify(autoOff.d && autoOff.d.sniff));

    const initialBind = await js(win, "Kit.invoke('sniff.list').then(d => ({d}), e => ({e: e.message}))");
    check('默认就绑着绿泡泡短剧',
      !!initialBind.d && initialBind.d.bind && initialBind.d.bind.appid === 'wx404dde55fb12df78' && initialBind.d.bind.only === true,
      JSON.stringify(initialBind.d && initialBind.d.bind));

    // 绑定小程序：用用户给的分享文字走一遍（只改插件自己的设置，不碰系统）
    const bind = await js(win, "Kit.invoke('sniff.bind', { text: '#小程序://绿泡泡短剧/74tyEoh5HQfz3ct' }).then(d => ({d}), e => ({e: e.message}))");
    check('分享文字能认出 AppID',
      !!bind.d && bind.d.resolved === true && bind.d.bind.appid === 'wx404dde55fb12df78', JSON.stringify(bind));
    check('绑定后默认只看这个小程序', !!bind.d && bind.d.bind.only === true);

    const bound = await js(win, "Kit.invoke('sniff.list').then(d => ({d}), e => ({e: e.message}))");
    check('列表返回绑定信息', !!bound.d && !!bound.d.bind && bound.d.bind.name === '绿泡泡短剧', JSON.stringify(bound.d && bound.d.bind));

    const bindUi = await js(win, `new Promise((resolve) => {
      setTimeout(() => resolve({
        hasInput: !!document.getElementById('bindInput'),
        hasOnly: !!document.getElementById('bindOnly'),
        info: document.getElementById('bindInfo').textContent
      }), 400);
    })`);
    check('界面有绑定输入框且显示了绑定结果',
      bindUi.hasInput && bindUi.hasOnly && /绿泡泡短剧/.test(bindUi.info), JSON.stringify(bindUi));

    const logInfo = await js(win, "Kit.invoke('sniff.log', { limit: 50 }).then(d => ({d}), e => ({e: e.message}))");
    check('嗅探日志路径可读', !!logInfo.d && /sniff\.log$/.test(logInfo.d.path), JSON.stringify(logInfo));
    check('界面有查看日志按钮', await js(win, "!!document.getElementById('sniffLog')"));

    const unbind = await js(win, "Kit.invoke('sniff.unbind').then(d => ({d}), e => ({e: e.message}))");
    check('能解除绑定', !!unbind.d && unbind.d.bind.appid === '' && unbind.d.bind.only === false, JSON.stringify(unbind));

    const badBind = await js(win, "Kit.invoke('sniff.bind', { text: '随便一段话' }).then(d => ({d}), e => ({e: e.message}))");
    check('认不出的文字会报错', !!badBind.e, JSON.stringify(badBind));

    check('渲染进程零 console error', consoleErrors.length === 0, JSON.stringify(consoleErrors));

    win.close();
    await waitFor(() => !pluginWindow(), 5000);
    check('关窗后插件进程仍在', pluginRuntime.isStandaloneRunning(PLUGIN_ID));
    await pluginRuntime.invoke(PLUGIN_ID, null, 'app:open', {});
    win = await waitFor(pluginWindow, 10000);
    check('app:open 能重新开窗', !!win);
    if (win) await waitFor(() => js(win, 'window.__appReady === true'), 10000);
  }

  pluginManager.markStandaloneSession(PLUGIN_ID, false);
  pluginRuntime.disposeStandalone(PLUGIN_ID);
  check('停止后窗口关闭、进程退出',
    !!(await waitFor(() => !pluginWindow() && !pluginRuntime.isStandaloneRunning(PLUGIN_ID), 10000)));

  pluginManager.uninstall(PLUGIN_ID);
  check('卸载后插件不在列表里', !pluginManager.get(PLUGIN_ID));
}

function finish() {
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  app.exit(failed ? 1 : 0);
}

setTimeout(() => { failed += 1; console.log('  ✗ 整体超时'); finish(); }, 180000).unref();
app.whenReady()
  .then(main)
  .catch((e) => { failed += 1; console.log('  ✗ 异常: ' + (e && e.stack)); })
  .then(finish);
