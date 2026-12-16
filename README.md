# 憨唱 · 公网部署版

好友在线歌房，支持自由上麦、演唱排麦、录音放麦、实时聊天和自动歌词。此分支提供独立的 Linux 服务器部署包，面向 2 GB 内存的小主机。

**[下载完整服务器源码包](./hanchang-server-20261217.tar.gz)**　·　[安装与维护](./SERVER.md)　·　[文件校验](./SHA256-server.txt)

将域名 A 记录指向服务器，开放 TCP 80 和 443。已安装 Docker Engine 和 Docker Compose v2 的服务器可直接克隆此分支。把 `sing.example.com` 换成自己的域名。

```bash
git clone --depth 1 -b deploy/public-20261217 https://github.com/wuhanfei66-sudo/hanchang.git hanchang-server
cd hanchang-server
bash start.sh sing.example.com
```

也可以把上面的压缩包单独传到服务器，解压后进入 `hanchang-server` 目录执行相同启动命令。首次构建需要联网下载依赖，Caddy 会申请证书。请在启动后访问自己的 HTTPS 域名。

本分支的根部署文件自动读取校验过的源码包。新版前端、后端和音频处理代码均在包内。外层已有的 0.1.24 目录及历史 ZIP 不参与本版构建。要运行或修改本版，请按 [SERVER.md](./SERVER.md) 操作。
