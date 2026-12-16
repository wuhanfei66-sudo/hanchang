# 原唱分离后台进程

`han-sing-uvr.service` 独立于房间服务运行。同一时间只处理一首歌曲，限制一个 CPU 核心额度和 1000 MiB 内存，降低优先级。模型或内存异常不会直接终止房间服务。发生重启时，旧 `running` 任务会失败，等待用户重试，不会自动反复触发同一故障。

本机型仅约1.6GiB物理内存。运行前需配置2GiB系统swap并允许换页（验收时原值vm.swappiness=0，测试临时设为60）；分离单元额外限制MemorySwapMax=2G，OOMPolicy=kill，仅清理该分离进程组。MemoryHigh与1000MiB硬上限相同，避免较低high水位造成持续回收。是否保留swap须以实际模型验收速度和房间健康检查为准，不能只看静态单元文件认定有保护效果。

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
