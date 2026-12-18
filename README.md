# 憨唱 · 0.1.25

当前主分支包含 2026 年 12 月 18 日原站使用的网页、服务端和音频处理源码，以及 Windows、Android 和离线版的既有工程。

**下载当前版**　点击仓库页面的 **Code → Download ZIP**，或克隆主分支。根目录的 hanchang-0.1.24.zip 和 SHA256.txt 是上一版的归档，仅供历史比对。

请先读 [0.1.25 交接与验证](docs/0.1.25.md)。当前包不包含生产数据、用户音频、模型权重或凭证。客户端安装包及移动端签名版本没有随本次网站升级重新发布。

  ```sh
  git clone https://github.com/wuhanfei66-sudo/hanchang.git
  cd hanchang
  ```

**接手路线**　[启动与交接](HANDOVER.md) · [这版改动与验证](CHANGELOG.md) · [45 人实测](LOADTEST.md) · [第三方说明](THIRD-PARTY-NOTICES.md)

根目录的 `HANDOVER.md`、`CHANGELOG.md`、`LOADTEST.md` 是发布版入口，对应源文件也保留在 `docs/` 中。

## 先在本机启动

推荐 Ubuntu 24.04 或 WSL2，Node.js 24，Python 3.12。以下命令在项目根目录执行。有其他 Python 环境时仍建议单独建虚拟环境。

```sh
sudo apt-get install -y python3-venv ffmpeg libopus0 libsndfile1 fonts-noto-cjk
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt
npm ci --ignore-scripts --no-audit --no-fund
npm run build
export PYTHON="$PWD/.venv/bin/python"
export RECORDING_PYTHON="$PYTHON"
export DATA_DIR="$PWD/data"
export HOST=127.0.0.1 PORT=3220
npm start
```

浏览器打开 http://127.0.0.1:3220/ 。另开一个独立浏览器资料或无痕窗口，用第二个昵称加入同一房间。打开 http://127.0.0.1:3220/api/health 应看到 ok、audio 为 true 和版本 0.1.25。直接打开 dist/index.html 会使用桌面客户端逻辑，请使用上面的本地网址。首次启动会创建本地数据目录。请勿把该目录提交到 GitHub。

只体验离线录歌时可在电脑浏览器中打开 [离线试用页](docs/offline-demo.html)。麦克风需要浏览器授权，草稿只在当前设备保存。

## 仓库内容

| 路径 | 用途 |
| --- | --- |
| client / shared / scripts | 网页、音频引擎、共享协议、构建入口 |
| server | 歌房、队列、SQLite、实时混音、合唱、录音、歌词、分离与 MV |
| desktop / android / offline | Windows、在线安卓原生壳、独立离线录歌 App |
| deploy | Linux 服务模板、内存与调度配置、清理定时任务和反向代理参考 |
| tests / docs | 自动化测试、交接说明、复测数据、历史记录 |
| HANDOVER.md / CHANGELOG.md / LOADTEST.md | 发布版交接、改动验收和 45 人压测说明 |

项目源码可以独立搭建新环境。接管原站还要由所有者单独授予云主机、域名和发布权限。这里没有真实用户数据、服务器登录资料、API 密钥、商店私钥或模型权重。签名密钥始终由原持有人保管。
