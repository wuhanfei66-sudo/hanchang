# 接手说明

现在的在线版为 0.1.25。请先核对 [本版变化和部署差异](docs/0.1.25.md)。以下安装包及历史验收信息沿用原始记录。

## 从哪里改起

界面从 client/app.js、client/index.html 开始，收听与话筒在 audio.js、microphone.js、live-listener.js 和 playout-clock.js。服务入口是 server/index.mjs，房间状态在 store.mjs、room-directory.mjs 和 room-idle.mjs。先理解 HTTP 进房、WebSocket 持续更新、原声补传三个环节。音频引擎和 Opus 编码在 audio.mjs、opus_worker.py，录音设置在 recordings.mjs，导出在 record_master.py。数据库由 Store 启动时建立。服务端目录内的辅助程序、字典、SQL 和许可文件要一并保留。

## 复现与日常开发

按首页启动。另开终端，启用同一个虚拟环境并设置 PYTHON，再运行下面的命令。网页每次改动后重新构建。Windows 也可以用 Node 24 和 Python 3.12，将 ffmpeg、ffprobe、opus.dll 放入 PATH，指定 PYTHON 为解释器绝对路径。涉及 flock、systemd、Linux 音视频任务时请在 Linux 上再验收。

~~~sh
npm test
python -m unittest discover -s tests -p 'test_*.py'
node tests/live-room-loopback.mjs
~~~

要跑浏览器用例，安装 Playwright 并指定已安装的 Chrome 路径。Windows 本地音频用例可设置 HAN_TEST_OPUS_DLL 指向 libopus 的 DLL。

~~~sh
npm install --no-save --package-lock=false playwright
export HAN_CHROME=/usr/bin/google-chrome
node tests/mobile-audio.mjs
node tests/stage-layout.mjs
node tests/duet-browser.mjs
node tests/playout-browser.mjs "$PWD" playwright "$HAN_CHROME"
~~~

请先用合成素材走一遍建房、密码进房、上传普通伴奏、排麦、切换合唱、聊天、下载、分别校正与 MV。普通伴奏不依赖付费转写。远端 AI 需要独立开通及预算授权，默认不要输入生产密钥。首次启动在本地数据目录生成管理员登录文件，勿分享到 GitHub、聊天或工单。

## App 与桌面端

* Android 在线版用 JDK 21、Android SDK 35、Gradle 8.11.1，在项目根执行 npm run build 和 npm run android:sync，再到 android 目录执行 ./gradlew assembleRelease。Windows 用 gradlew.bat。离线构建前需已缓存依赖。产物默认未签名，包名 cn.hanchang.app，版本 0.1.24，版本号 16。原发行人的签名和包名决定能否覆盖安装。先用开发测试设备核验媒体键、蓝牙、USB、锁屏、权限弹窗、来电、退后台、断线、下载，再由原发行人签名。
* 安卓沿用备案候选工程的本地网页和 hansing.cloud 服务目标，桌面端沿用原网址。开发独立环境时同步检查 client/app.js、desktop/main.cjs、desktop/recording-download.cjs、android/app/src/main/java/cn/hanchang/app/RoomAudioPlugin.java 及部署代理配置中的服务器目标与允许下载的域名。避免用正式账号调试。
* Windows 打包需要启用 Electron 二进制安装。用 npm ci、npm run build、npm exec electron-builder -- --win nsis。注意 package.json 中输出路径。旧版本安装包不自动替换。仓库中没有 iOS 原生工程。
* offline/assets 是独立录歌网页，offline/Studio.java 是原生壳。offline/build.ps1 -Tools 指向包含 jdk/jdk-21.0.12.1+1 与 android-sdk 的工具目录，生成独立测试包和临时测试签名。正式签名由发布者另行处理。

## 新服务器与迁移

先在空白测试机上验证。deploy/install.sh 是既有机器的切换脚本，运行会切换软链接和重启服务，请先阅读。新机器要预装 Node 24、Python、FFmpeg、libopus、CJK 字体、flock、systemd 与 HTTPS 代理。先完成网页构建。部署目录 /opt/han-sing/releases/版本号，当前指针 /opt/han-sing/current，数据目录 /var/lib/han-sing 归服务账号所有。主进程在回环 3220 端口，代理为 /sing/ 转发 HTTP、WebSocket 和大文件。使用自己的域名与证书。根路径用于本地开发。

主服务的 PYTHON 指向 /opt/han-sing/venv/bin/python，录音与 MV 所用环境参照 deploy 下各 unit。分别安装 requirements.txt 并核对 RECORDING_PYTHON，旧安装脚本只装部分依赖。分离需另建独立 UVR 环境，安装 server/uvr/requirements.txt，按 deploy/UVR-worker.md 放置获授权的 UVR_MDXNET_Main.onnx，校验 server/uvr/model-metadata.json 的 SHA256。模型缺失时先用现成伴奏；不要反复提交分离任务。用 systemctl 检查 han-sing、han-sing-uvr、han-sing-mv 和录音清理定时器。离线重活共同使用数据目录内的 .offline-media.lock，旧任务已开跑时不会被强制杀掉。

发版前确认没有用户、排队任务与其他发布，备份当前版本指针、配置、数据库和媒体。SQLite 用一致性备份或停写后整体备份，勿仅拷贝正在写入的主文件。先在独立数据目录试启动，校验构建散列，再切换指针，重启三个服务并检查健康接口、首页、脚本、音频、后台任务和内存。在上线异常时切回旧版本并重启相关服务。0.1.24 新增 room_idle 表，旧版忽略该表。回滚代码不应覆盖新增的用户数据。不要把用户数据库、媒体或备份放回仓库。

## 所有者另行移交

邀请朋友作为 GitHub 协作者后，他可以维护代码。若要接管线上运维，再单独设立可撤回的云端运维账号，交接域名、证书续期方式、模型来源、预算、备份与恢复流程。由原持有人保管应用签名和云账号主密钥。不要共用个人 GitHub 密码。
