'use strict';

/**
 * 系统代理开关 + 本地 CA 安装（只动当前用户，不需要管理员）。
 *
 * Windows 上「系统代理」就是注册表 HKCU\...\Internet Settings 里的
 * ProxyEnable / ProxyServer；改完再通知一次 WinINet，正在跑的程序才会重新读。
 * 证书装进「当前用户 → 受信任的根证书颁发机构」，卸载时按指纹精确删除。
 *
 * 改动系统设置是有代价的，所以：
 *   - 打开代理前先把原来的值写进备份文件，关闭时原样恢复；
 *   - 进程如果被强杀，下次启动看到备份文件会先恢复一次，不留后遗症。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const REFRESH_SCRIPT = [
  '$sig = \'[DllImport("wininet.dll", SetLastError=true)] public static extern bool InternetSetOption(IntPtr h, int o, IntPtr b, int l);\';',
  'try { $t = Add-Type -Namespace WinInet -Name Api -MemberDefinition $sig -PassThru -ErrorAction Stop } catch { $t = [WinInet.Api] };',
  '[void]$t::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0);',
  '[void]$t::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0);'
].join(' ');

/**
 * REG_DWORD 在 `reg query` 里是十六进制（`0x0` / `0x1`），不能直接和 '0' 比：
 * 以前这么比，'0x0' 被当成「开着」，恢复时就把代理又打开了，指向一个已经没了的端口。
 */
function dwordOn(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return false;
  if (/^0x[0-9a-f]+$/i.test(s)) return parseInt(s, 16) !== 0;
  return s !== '0';
}

function run(file, args, options) {
  return new Promise((resolve, reject) => {
    const o = Object.assign({ windowsHide: true, timeout: 20000, encoding: 'utf8' }, options || {});
    execFile(file, args, o, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

class SystemProxy {
  constructor(opts) {
    const o = opts || {};
    this.backupFile = o.backupFile || '';
    this.platform = process.platform;
  }

  get supported() {
    return this.platform === 'win32';
  }

  assertSupported() {
    if (!this.supported) {
      const err = new Error('系统代理开关目前只支持 Windows 客户端');
      err.code = 'UNSUPPORTED';
      throw err;
    }
  }

  // ---------------- 注册表读取 ----------------

  async readValue(name) {
    try {
      const { stdout } = await run('reg', ['query', REG_KEY, '/v', name]);
      // 输出形如：    ProxyServer    REG_SZ    127.0.0.1:8888
      const line = stdout.split(/\r?\n/).find((x) => x.trim().toLowerCase().startsWith(name.toLowerCase()));
      if (!line) return null;
      const m = line.match(/REG_(?:SZ|DWORD|EXPAND_SZ)\s+(.*)$/i);
      return m ? m[1].trim() : '';
    } catch (e) {
      return null;
    }
  }

  async writeValue(name, type, value) {
    await run('reg', ['add', REG_KEY, '/v', name, '/t', type, '/d', String(value), '/f']);
  }

  async deleteValue(name) {
    try {
      await run('reg', ['delete', REG_KEY, '/v', name, '/f']);
    } catch (e) {
      // 本来就没有就算了
    }
  }

  /** 当前系统代理状态，用于界面显示和恢复 */
  async snapshot() {
    this.assertSupported();
    const enabled = dwordOn(await this.readValue('ProxyEnable'));
    return {
      enabled,
      server: (await this.readValue('ProxyServer')) || '',
      override: (await this.readValue('ProxyOverride')) || '',
      autoConfigURL: (await this.readValue('AutoConfigURL')) || ''
    };
  }

  // ---------------- 备份 / 恢复 ----------------

  readBackup() {
    if (!this.backupFile) return null;
    try {
      const text = fs.readFileSync(this.backupFile, 'utf8');
      const data = JSON.parse(text);
      return data && typeof data === 'object' ? data : null;
    } catch (e) {
      return null;
    }
  }

  writeBackup(state) {
    if (!this.backupFile) return;
    try {
      fs.mkdirSync(path.dirname(this.backupFile), { recursive: true });
      fs.writeFileSync(this.backupFile, JSON.stringify(state, null, 2));
    } catch (e) { /* 写不了就不写，功能照常 */ }
  }

  clearBackup() {
    if (!this.backupFile) return;
    try { fs.unlinkSync(this.backupFile); } catch (e) { /* ignore */ }
  }

  /**
   * 把系统代理指到本机。
   * @param {{host: string, port: number}} target
   */
  async enable(target) {
    this.assertSupported();
    const host = (target && target.host) || '127.0.0.1';
    const port = Number(target && target.port) || 0;
    if (!port) throw new Error('代理端口无效');
    // 只在第一次接管时留备份，避免连续点两次把「已改成我们」的状态当成原始状态
    if (!this.readBackup()) {
      const before = await this.snapshot();
      this.writeBackup({ at: Date.now(), before });
    }
    const server = `${host}:${port}`;
    const override = await this.readValue('ProxyOverride');
    const keepOverride = override && override.trim()
      ? override
      : '<local>;127.0.0.1;localhost';
    // 开了自动配置脚本时它会覆盖手工代理，先摘掉，恢复时再装回去
    if (await this.readValue('AutoConfigURL')) await this.deleteValue('AutoConfigURL');
    await this.writeValue('ProxyServer', 'REG_SZ', server);
    await this.writeValue('ProxyOverride', 'REG_SZ', keepOverride);
    await this.writeValue('ProxyEnable', 'REG_DWORD', '1');
    await this.refresh();
    return { server, override: keepOverride };
  }

  /** 恢复成接管之前的样子；没有备份就只关掉代理开关 */
  async restore() {
    this.assertSupported();
    const backup = this.readBackup();
    if (backup && backup.before) {
      const b = backup.before;
      if (b.server) await this.writeValue('ProxyServer', 'REG_SZ', b.server);
      else await this.deleteValue('ProxyServer');
      if (b.override) await this.writeValue('ProxyOverride', 'REG_SZ', b.override);
      else await this.deleteValue('ProxyOverride');
      if (b.autoConfigURL) await this.writeValue('AutoConfigURL', 'REG_SZ', b.autoConfigURL);
      await this.writeValue('ProxyEnable', 'REG_DWORD', b.enabled ? '1' : '0');
    } else {
      await this.writeValue('ProxyEnable', 'REG_DWORD', '0');
    }
    this.clearBackup();
    await this.refresh();
    return { restored: !!backup };
  }

  /** 通知 WinINet 重新读设置；失败不影响功能，程序重启后照样生效 */
  async refresh() {
    if (!this.supported) return false;
    try {
      await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', REFRESH_SCRIPT]);
      return true;
    } catch (e) {
      return false;
    }
  }

  // ---------------- 证书 ----------------

  /**
   * ca.der 是 CA 证书的 DER，系统里按 SHA-1 指纹找它。
   * 注意 Windows 显示的「指纹」就是这个十六进制串。
   */
  thumbprintOf(der) {
    return crypto.createHash('sha1').update(der).digest('hex').toUpperCase();
  }

  async certInstalled(thumbprint) {
    if (!this.supported) return false;
    const thumb = String(thumbprint || '').replace(/\s/g, '').toUpperCase();
    if (!thumb) return false;
    try {
      const { stdout } = await run('certutil', ['-user', '-store', 'Root', thumb]);
      return stdout.toUpperCase().includes(thumb);
    } catch (e) {
      return false;
    }
  }

  /** 安装到「当前用户 → 受信任的根证书颁发机构」，不弹 UAC */
  async installCert(pemPath) {
    this.assertSupported();
    if (!pemPath || !fs.existsSync(pemPath)) throw new Error('找不到证书文件');
    // Windows 会弹一次安全警告框，得给用户时间点「是」
    await run('certutil', ['-user', '-addstore', '-f', 'Root', pemPath], { timeout: 120000 });
    return true;
  }

  async removeCert(thumbprint) {
    this.assertSupported();
    const thumb = String(thumbprint || '').replace(/\s/g, '').toUpperCase();
    if (!thumb) throw new Error('缺少证书指纹');
    await run('certutil', ['-user', '-delstore', 'Root', thumb], { timeout: 120000 });
    return true;
  }

  /** 用 PowerShell 打开系统证书管理器，方便用户自己核对/删除 */
  async openCertManager() {
    this.assertSupported();
    await run('powershell', ['-NoProfile', '-Command', 'Start-Process certmgr.msc']);
    return true;
  }
}

module.exports = { SystemProxy, dwordOn };
