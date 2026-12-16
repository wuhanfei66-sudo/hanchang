const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const {createHash} = require('node:crypto');
const {Readable, Transform} = require('node:stream');
const {pipeline} = require('node:stream/promises');

const ORIGIN = 'https://47.100.163.186';
const RELEASE = ORIGIN + '/sing/api/downloads';
const VERSION = /^\d{1,5}(\.\d{1,5}){2}$/;
const MAX_SIZE = 256 * 1024 * 1024;

function newer(candidate, installed) {
  if (!VERSION.test(candidate) || !VERSION.test(installed)) return false;
  const left = candidate.split('.').map(Number), right = installed.split('.').map(Number);
  const change = left.findIndex((value, index) => value !== right[index]);
  return change >= 0 && left[change] > right[change];
}

function install({ipcMain, window, dialog, session, shell, app}) {
  function checkSender(event) {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
        !event.senderFrame.url.startsWith(ORIGIN + '/sing/')) throw new Error('更新请求来源无效');
  }
  const supported = () => process.platform === 'win32' &&
    fs.existsSync(path.join(path.dirname(app.getPath('exe')), 'Uninstall.exe'));
  const request = (url, timeout) => session.defaultSession.fetch(url, {
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeout),
  });
  ipcMain.handle('update-info', event => {
    checkSender(event);
    return {version: app.getVersion(), canInstall: supported(), canSaveMV: true};
  });
  let busy = false;
  ipcMain.handle('install-han-sing-update', async event => {
    checkSender(event);
    if (!supported()) throw new Error('免安装版请在网页重新下载解压');
    if (busy) throw new Error('正在下载更新');
    busy = true;
    let directory;
    try {
      const manifest = await request(RELEASE, 12000);
      if (!manifest.ok) throw new Error('无法检查最新版本');
      const release = await manifest.json();
      if (!newer(release.version, app.getVersion())) return {current: true};
      const file = release.files?.find(file => file.name === `HanSing-Setup-${release.version}.exe` && file.version === release.version);
      if (!file || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) ||
          file.size < 1024 * 1024 || file.size > MAX_SIZE) throw new Error('安装包信息不完整');

      directory = await fsp.mkdtemp(path.join(app.getPath('temp'), 'HanSing-update-'));
      const target = path.join(directory, file.name);
      const response = await request(RELEASE + '/' + file.name, 300000);
      if (!response.ok || !response.body) throw new Error('下载更新失败');
      const digest = createHash('sha256');
      let bytes = 0;
      const verify = new Transform({transform(block, encoding, done) {
        bytes += block.length;
        if (bytes > file.size) return done(new Error('安装包大小异常'));
        digest.update(block);
        done(null, block);
      }});
      await pipeline(Readable.fromWeb(response.body), verify, fs.createWriteStream(target, {flags: 'wx'}));
      if (bytes !== file.size || digest.digest('hex') !== file.sha256) throw new Error('安装包校验失败');
      const answer = await dialog.showMessageBox(window, {
        type: 'question',
        buttons: ['退出并安装', '取消'],
        defaultId: 0,
        cancelId: 1,
        message: `憨唱 ${release.version} 下载完成`,
        detail: '退出当前客户端后，按安装程序提示覆盖安装。',
      });
      if (answer.response !== 0) return {canceled: true};
      const error = await shell.openPath(target);
      if (error) throw new Error('无法打开安装程序');
      directory = null;
      setTimeout(() => app.quit(), 500);
      return {launched: true};
    } finally {
      busy = false;
      if (directory) await fsp.rm(directory, {recursive: true, force: true}).catch(() => {});
    }
  });
}

module.exports = {install};
