# 原唱分离后台进程

0.1.25 的分离进程独立于歌房运行。电脑领取时优先让出计算资源。服务器 CPU 一次处理一首，演唱、多人讲话和高优先级媒体任务可以让它停下来。服务器验证输入、预设、模型与缓存的摘要后，复用同一首已完成的片段。

服务文件与 deploy/han-sing-uvr.service.d/memory.conf 需要一起检查。线上主机通过覆盖配置设置 MemoryHigh=768M、MemoryMax=1280M。服务文件单独安装时的默认值不同。分离需要独立 Python 环境、匹配的 ONNX 模型和 SoX。任务持续十分钟没有进度时仍会超时，长度较长的歌曲可有更长的总处理时间。

主服务向 `DATA_DIR/uvr-jobs/<songUUID>.json` 原子写入：

```json
{"version":1,"song":"合法的小写UUID","state":"queued","created":1794550000000,"inputSha256":"separation-source.wav文件的SHA256"}
```

Worker 不接受 JSON 中的输入、输出、命令路径。始终从 `DATA_DIR/songs/<UUID>/separation-source.wav` 读取，写入同目录 `separated/`。状态依次为 `queued`、`running`、`ready` 或 `failed`；更新 `updated`、`started`、`finished` 毫秒时间戳与 `progress`（0 到 1）、`stage`。失败显示通用中文，详细诊断在歌曲目录私有 `separation.log`。

`worker.json` 心跳每 4 秒更新，包含 `state`（idle/running/stopping）、`updated`、`pid`，工作时另带 song/progress。主服务应把超过 20 秒未更新视为离线，不把上传直接标为可演唱。

输出 `backing.wav`、`guide.wav`、`separation.json` 的格式、时长、输入哈希与固定模型哈希全部验证后才标为 `ready`。额外 `worker-cache.json` 记录输入与配置哈希；相同输入和配置重试时可以复用，任何未完成或不同配置的输出不会被当作缓存。每首开始前要求至少 3 GiB 可用空间；任务上限 2 小时。退出或超时终止整个模型进程组，包含 SoX 子进程。

服务环境：

- `DATA_DIR` 默认 `/var/lib/han-sing`
- `UVR_PYTHON` 默认 `/opt/han-sing/uvr-venv/bin/python`
- `UVR_MODEL` 默认 `/opt/han-sing/uvr/models/UVR_MDXNET_Main.onnx`

安装服务前建立独立 venv、安装 `server/uvr/requirements.txt` 和系统 SoX，放入已核验模型。模型与依赖只读，数据归 `han-sing` 用户所有。主服务与分离服务的用户相同，但分别由 systemd 管理资源。

标准库测试（Linux 包含模拟子进程成功、缓存、更改配置重算、失败、超时和重启恢复；不替代真实模型验收）：

```text
python3 -m unittest discover -s tests -p test_uvr_worker.py -v
```
