'use strict';

/**
 * 本地预览：按正式流程安装当前源码打出来的包，然后打开插件窗口，留着给用户点。
 * 用临时配置目录，不碰正式客户端的插件和设置。
 * 运行： npx electron plugins/com.111330.lvpaopao/test/preview.js
 * test/ 目录不会被打进插件包。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app } = require('electron');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lvpaopao-preview-'));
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
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { /* 继续等 */ }
    await sleep(step);
  }
  return null;
}

async function main() {
  await app.whenReady();
  const packed = packPlugin(PLUGIN_DIR, { out: path.join(TMP, 'dist') });
  const record = await pluginManager.install({ zipPath: packed.file, meta: null, sourceType: 'file' });
  console.log(`预览版本：${record.version || '?'}（配置目录 ${TMP}）`);

  pluginManager.markStandaloneSession(PLUGIN_ID, true);
  pluginRuntime.ensureStandalone(pluginManager.get(PLUGIN_ID));

  const win = await waitFor(() => pluginRuntime.listWindows(PLUGIN_ID).find((w) => w && !w.isDestroyed()));
  if (!win) {
    console.error('插件窗口没有起来');
    app.exit(1);
    return;
  }
  win.show();
  win.focus();
  win.on('closed', () => {
    console.log('插件窗口已关闭，预览退出。');
    app.exit(0);
  });
  win.on('unresponsive', () => console.log('窗口无响应'));
  console.log(`插件窗口已打开（${win.id}），关掉窗口就退出。`);

  process.on('uncaughtException', (err) => console.error('uncaught:', err && err.stack ? err.stack : err));
  process.on('unhandledRejection', (err) => console.error('unhandled:', err && err.stack ? err.stack : err));
  app.on('before-quit', () => console.log('应用准备退出'));
  // 保活：插件窗口被意外销毁时不让主进程悄悄退出
  setInterval(() => {}, 60 * 1000);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  app.exit(1);
});
