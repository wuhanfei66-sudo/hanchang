# 憨唱 0.1.1 测试版

约 30 人的好友线上 K 歌房间。网页、Android/Capacitor、iPhone/Capacitor 工程与 Windows/Electron 共用界面和房间服务。线上入口：<https://47.100.163.186/sing/>。

## 运行

需要 Node 24、Python 3、FFmpeg、系统 libopus，以及 `pycryptodome==3.23.0`、`mutagen==1.47.0`。Linux 部署以 Ubuntu 24.04 测试。客户端构建需要 npm 的开发依赖；生产服务器只安装运行依赖。

```sh
npm ci
python3 -m pip install pycryptodome==3.23.0 mutagen==1.47.0
npm run build
DATA_DIR=/absolute/path/to/data PYTHON=python3 npm start
```

浏览器麦克风需要 HTTPS，或本机 localhost。线上部署使用反向代理把 `/sing/` 前缀剥离后送到 `127.0.0.1:3220`，同时代理 WebSocket。不要把数据目录放入静态网页目录。

## 验证

```sh
npm test
PYTHON=python3 node tests/media-smoke.mjs
PYTHON=python3 node tests/ai-mock.mjs
python3 tests/server_formats.py
```

规则与音频逻辑测试共 18 项。媒体检查使用合成音频；转换检查覆盖常见格式、合成 NCM 和五组独立公开 QMC 向量；AI 检查使用本机模拟接口，不发付费请求。它们不能代替实体手机、耳机、实际歌曲和真实 API 服务验收。

## 构建安装端

- Android：先 `npm run build`、`npx cap sync android`，然后在 `android/` 使用 Java 21、Android SDK 35、Gradle 8.11.1 执行 `gradlew assembleDebug`。测试包使用调试签名。正式发布应另建并妥善保管正式签名，不把签名文件放源码或交付包。
- iPhone：`npx cap sync ios` 后，在 Mac 上通过 Xcode 打开 `ios/App/App.xcworkspace`，配置开发团队和签名，真机验证后 Archive、上传 App Store Connect、安排 TestFlight。当前没有签名 IPA；网页入口可以先用。背景音频声明不代表锁屏验收已通过。
- Windows：`desktop/main.cjs` 为入口，`npm exec electron-builder -- --win nsis` 可按 `package.json` 构建；另附 `release/han-sing-installer.nsi` 为本轮使用的安装定义。客户端连接线上房间，需要网络。当前自动环境未完成实际安装和启动验收。

## 数据与音频

服务器保留伴奏原文件，演唱端提前下载和解码伴奏，只上传 48 kHz、16 位、单声道麦克风采集。公共节目为 128 kbps 立体声 Opus，讲话为 24 kbps 独立 Opus 流，通过 WSS 传输。服务器节目缓冲 1.2 秒；它是人声和伴奏对齐所用的缓冲，并不代表跨网讲话或听觉的总延迟。

`DATA_DIR` 包含 SQLite、歌曲、分轨、控制时间轴及安装包元数据。原始采集轨不写入现场混响和动态处理；设备或系统在采集前已经施加的效果无法撤销。每次演唱独立编号，结束后不自动进行最终混音。

没有配置真实逐词音频转录服务时，自动歌词保持待配置，仍可播放和手动校正。加密格式沿用 AudioShift 引擎：部分 QQ/酷狗变体必须提供匹配歌曲密钥；未知版本明确失败，不把修改扩展名当转换。

## 部署与恢复

`deploy/han-sing.service` 使用独立用户、独立持久目录、640 MB 内存上限。`deploy/install.sh` 接受 `/opt/han-sing/releases/` 下的候选目录，安装依赖并切换 `current`，不会迁移或清空持久数据；已有服务器应先备份、检查端口和反向代理。安装脚本只更新本应用服务，HTTPS 代理配置需按现状审阅。

应用更新之前使用 SQLite 在线备份，录音和源文件需要另外备份。回退可恢复旧 `current` 目录；若数据库结构变化，还要审阅迁移兼容性。源码包不含私钥、API Key、用户身份码、真实曲库或签名文件。

参见 `THIRD-PARTY-NOTICES.md`、`server/audioshift/LICENSE-MIT、server/audioshift/LICENSE-Unlock-Music.txt`、`dist/licenses/`。第三方来源、格式测试向量与兼容性边界保留在相应目录中。
