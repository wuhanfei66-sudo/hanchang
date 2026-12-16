# 憨唱 · 公网服务器版

2026-12-17 · Linux · 单实例 SQLite · 域名根目录 · 自动 HTTPS

本版用于公网部署。服务器构建正式网页，运行 Express、WebSocket、SQLite、Python 音频处理和 Caddy。用户在自己的浏览器创建身份、创建歌房、邀请朋友、上传歌曲或录音。没有预置房间、演示账号或管理员密码。

## 用 GitHub 分支部署

准备一台安装 Docker Engine 和 Docker Compose v2.20 以上的 Linux 服务器，推荐 Ubuntu 24.04，至少预留 5 GB 空闲磁盘用于构建，另为歌曲和录音留空间。服务器需要能访问 Docker Hub、Debian、npm 和 PyPI。首次构建会下载依赖。

1. 把所用域名的 A 记录指向服务器公网 IPv4。没有可用 IPv6 时请去掉该域名的 AAAA 记录。初次签证建议使用直连 DNS 解析。
2. 在云安全组和服务器防火墙中允许公网 TCP 80、443。确认这两个端口未被其他网站占用。本方案使用独立域名的根路径，不需要给 3220 放行。
3. 在已获此私有仓库读取权限的服务器上运行以下命令。把最后一行的示例域名换成自己的域名，不带协议、端口和路径。

```sh
git clone --depth 1 --branch deploy/public-20261217 https://github.com/wuhanfei66-sudo/hanchang.git hanchang-server
cd hanchang-server
bash start.sh sing.example.com
```

此分支的 Dockerfile 从同目录的 [完整服务器源码包](./hanchang-server-20261217.tar.gz) 构建，外层仓库的旧版应用源码不参与镜像构建。直接使用上面的命令即可。要修改本版源代码，请按下面的方法解压源码包，在解压出的目录中修改并构建。

## 直接上传压缩包部署

如果服务器没有 GitHub 权限，先在已登录的电脑上下载 `hanchang-server-20261217.tar.gz`，将其传到服务器的空目录。压缩包内包含正式前端、后端、资源、依赖锁、部署配置和构建测试。解压后用随包的 Dockerfile 直接构建，流程不依赖仓库中的其他文件。

```sh
tar -xzf hanchang-server-20261217.tar.gz
cd hanchang-server
bash start.sh sing.example.com
```

两种方式选一种即可。不要在同一主机上从两个目录重复运行。Compose 项目固定名为 `hanchang`。本部署面向新站，不会自动迁移其他安装方式的数据。

## 确认可以公开访问

- 首次启动将域名写入当前目录的 `.env`。构建中用临时数据验证生产网页、音频依赖、两个 WebSocket 连接和 Opus 下行，不写正式曲库。Caddy 配置验证通过后才启动站点。
- 用外部网络打开 `https://你的域名/`。健康检查在 `/api/health`，正常应看到 `ok` 和 `audio` 为 true。HTTP 会自动跳转 HTTPS。首次申请证书可能需要一点时间。
- 两个独立浏览器身份分别创建和加入歌房，测试文字聊天、自由上麦、静音、录音播放和点歌。麦克风需在 HTTPS 下授权。没有歌曲时，先通过「点歌 → 上传」添加歌曲或伴奏。
- 需要站点管理权限时，在服务器运行下一行命令，私下查看第一次启动生成的管理员密钥。回到首页选择「管理员登录」。不要将命令输出贴到聊天、工单、截图或仓库中。

```sh
docker compose exec -T app cat /var/lib/han-sing/admin-login.key
```

## 调整和维护

```sh
docker compose ps
docker compose logs --tail=80 app caddy
docker compose exec -T app node smoke.mjs
```

- 看到启动脚本退出码 5 时，容器可能已在运行，但证书还未验证。检查域名解析、TCP 80/443、CDN 转发、Caddy 日志及服务器时间。没有安装 curl 时也会返回 5，可用外网浏览器验证。
- 主服务上限 640 MiB、Caddy 上限 144 MiB。节目使用 48 kHz 双声道 Opus 320 kbps，语音使用 96 kbps。每房 6 个语音麦位，单实例最多 8 路非静音语音。200 Mbps 是峰值带宽，下载、语音和节目会同时占用。没有在你的目标主机上测得实际容量。
- 缺少歌词时优先读音频内嵌标签。勾选联网查找后，会向 LRCLIB 发送歌名和歌手，缺省歌名可能取自文件名。需要统一关闭时在 `.env` 中另起一行写 `HAN_LYRICS_LOOKUP=0`。可用 `HAN_PROGRAMME_KBPS=256` 降低带宽，`HAN_CLIP_POOL_MIB=2048` 表示全站麦内录音池上限。修改后执行 `docker compose up -d --no-build app caddy`。
- 直接播放保留原文件人声。启用原唱分离需要另行配置协作设备或 UVR 服务和模型。上传的歌曲属于全站共享曲库；「我的录音」由本人管理，播放时全房可听。普通用户可自行建房，面向陌生访客开放前应确认这一使用方式。
- 主服务端口只在 Docker 内网可见。`HAN_TRUST_ONE_PROXY=1` 假定仅由 Caddy 直接转发请求。不要把该配置下的 3220 端口映射给外网。不要将不受信任的容器接入本项目网络。
- 主数据库、歌库、录音与管理员密钥保存在 `hanchang_rooms` 卷，证书在 `hanchang_certs`。升级前先在空房时停服，对数据卷做快照。常规停服用 `docker compose stop`，恢复用 `docker compose start`。不要使用删除卷的选项。
- 注意磁盘空间，歌曲上传要求数据盘剩余空间大于 1 GiB。按项目原有 72 小时的演唱录音政策，需要清理时先执行 `docker compose exec -T app /opt/venv/bin/python server/recording_retention.py --dry-run` 查看范围。默认不自动删除数据。
- 1.6 GB 可用内存的主机默认不启用 MV 渲染。内存充裕、Linux 支持内存压力指标时，可用 `docker compose --profile mv up -d --no-build mv` 启用。模型文件、生产凭据、历史房间和用户录音均不包含在包内。
