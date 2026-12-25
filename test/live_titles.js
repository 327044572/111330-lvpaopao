'use strict';

/**
 * 手动联调：真实起一次嗅探，确认能从打开着的绿泡泡短剧窗口读到「剧名 + 第几集」，
 * 然后停掉嗅探（系统代理会恢复）。不会上传任何东西，也不下载文件。
 * 运行： npx electron plugins/com.111330.lvpaopao/test/live_titles.js
 * 这不是 CI 测试：需要微信里已经打开绿泡泡短剧并停在播放页。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app } = require('electron');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lvpaopao-live-'));
app.setPath('userData', TMP);
app.setPath('downloads', path.join(TMP, 'Downloads'));
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const pluginManager = require(path.join(ROOT, 'src', 'pluginManager'));
const pluginRuntime = require(path.join(ROOT, 'src', 'pluginRuntime'));
const { packPlugin } = require(path.join(ROOT, 'scripts', 'pack-plugin'));

const PLUGIN_ID = 'com.111330.lvpaopao';
const PLUGIN_DIR = path.resolve(__dirname, '..');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 20000, step = 200) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch (e) { /* 继续等 */ }
    await sleep(step);
  }
  return null;
}
const pluginWindow = () => pluginRuntime.listWindows(PLUGIN_ID).find((w) => w && !w.isDestroyed()) || null;
const js = (win, code) => win.webContents.executeJavaScript(code, true);

async function main() {
  const packed = packPlugin(PLUGIN_DIR, { out: path.join(TMP, 'dist') });
  await pluginManager.install({ zipPath: packed.file, meta: null, sourceType: 'file' });
  pluginManager.markStandaloneSession(PLUGIN_ID, true);
  pluginRuntime.ensureStandalone(pluginManager.get(PLUGIN_ID));
  const win = await waitFor(pluginWindow, 20000);
  if (!win) { console.log('窗口没打开'); app.exit(1); return; }
  await waitFor(() => js(win, 'window.__appReady === true'), 15000);

  let started = false;
  try {
    const before = await js(win, "Kit.invoke('title.window')");
    console.log('嗅探前：', JSON.stringify(before));
    const st = await js(win, "Kit.invoke('sniff.start', { port: 18899 }).then(d => ({d}), e => ({e: e.message}))");
    started = !!(st && st.d && st.d.running);
    console.log('嗅探启动：', JSON.stringify(st && (st.d || st.e)));
    await sleep(5000);
    const after = await js(win, "Kit.invoke('title.window')");
    console.log('嗅探中：', JSON.stringify(after));
    if (after && after.label) console.log('读到剧名：', after.label);
    else console.log('没读到剧名（小程序窗口没开或不在播放页）');
  } finally {
    if (started) {
      const r = await js(win, "Kit.invoke('sniff.stop').then(d => ({d}), e => ({e: e.message}))");
      console.log('已停止嗅探：', JSON.stringify(r && (r.d || r.e)));
      await sleep(1500);
    }
    app.exit(0);
  }
}

app.whenReady().then(main).catch((err) => {
  console.error('联调失败：', err && (err.stack || err.message));
  app.exit(1);
});
