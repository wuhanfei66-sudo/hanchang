# UVR 5.4 MDX-Net 后台分离

本目录只保存本机已安装 UVR 的当前预设、降噪 profile、来源和许可证。模型单独保存在服务器的持久模型目录，不随每次前端发布重复复制。

模型：`UVR_MDXNET_Main.onnx`，SHA256 `8289784cda38543ff431add4070662813311a8cccfc0112ca82f76d9dba2b4ca`。本机安装版本为 5.4.0，补丁标识 `UVR_Patch_7_25_2022_936`。分离脚本拒绝使用不同权重，避免界面仍显示旧预设但实际模型已经改变。

## 生效参数与保存的手动字段

`settings.json` 同时保留 `saved_settings` 和 `effective`。本机 `aud_mdx=true`、`autocompensate=true`，噪声 profile 为 `Auto Select`。实际模型 MD5 在 `mdx_new_hashes.txt` 中，因此原版读取 **7680 FFT / 3072 frequency bins / 1.08 compensation / 17 kHz noise profile**。保存文件中手动填写的 6144 / 2048 / 1.03597672895 不在这个自动模式下生效。

`saved_settings` 对应第一次读取的设置（GPU 勾选、MP3 交付、手动字段原字符串）。打开旧版启动器后，再次读取时发现应用已自行将 GPU 改为 false、交付改为 WAV，并将部分字段改为数值；这一后续状态单独放在 `saved_settings_observed_after_application_launch`。两次读取解析出的模型参数相同。迁移脚本没有修改本机安装目录中的设置文件。

原版没有可用 CUDA GPU 时会自动回退 CPU；旧版批量推理的 `chunks=Auto` 对不超过 4 GiB 的机器选 1 秒块。后台改为固定 batch 1 的窗口串行推理，因此 Auto 采用20秒流式块，边界 margin 仍为44100个样本；波形内存只随约22秒缓冲增长。这样减少大量补零重复推理，模型、FFT、补偿和降噪设置保持，但切块边界与上下文不同，不能声称逐位复现旧版1秒输出。实际运行块大小写入每首 separation.json。

ONNX Runtime采用 EXTENDED 优化、固定 batch 1、开启 memory pattern/reuse、关闭 CPU arena；不启用试验中发生初始化崩溃的自定义共享allocator，也不保留默认arena的大块缓存。所有真实模型测试及生产均由独立systemd单元限制资源。

导唱人声依次经过原模型预测、1.08 补偿、PCM16 中间保存、同一份 SoX `17_kHz.prof` 的 `noisered 0.3`。伴奏使用原版的 invert_p 频谱处理（2048 FFT / 512 hop / periodic Hann），不是简单相减。模型输入变换使用 symmetric Hann、Torch center reflect padding；伴奏变换使用本机 librosa 0.9.1 实际默认的 constant padding。

服务器的最终主文件保留 PCM16 无损 WAV，网页播放文件由后续流水线派生。原版设置的 MP3 320k 只是交付编码，不作为分离算法中间步骤，以免重复有损编码。

为所有音轨保留相同长度，脚本仅在最终文件尾部补齐/裁剪到输入长度。原版的 inverse STFT 默认会丢失不足 512 个尾部样本；原版重建频谱中未初始化的 Nyquist bin 在本脚本中置零。CPU 和 GPU、FFT 实现及不同系统的 SoX 版本也可能产生很小数值差异；不能称为与 Windows 输出逐位相同。

## 调用

使用独立 Python 3.11/3.12 环境安装 `requirements.txt`，系统安装 SoX 4.2.x：

```text
python server/separate_uvr.py input-44100-stereo.wav output-folder --model /path/to/UVR_MDXNET_Main.onnx --config server/uvr/settings.json
```

输入必须是已经解码的 44.1 kHz 双声道 WAV，最多 30 分钟。输出 `backing.wav`、`guide.wav` 和 `separation.json`。`--threads` 默认 1，可选 2；模型只使用 CPUExecutionProvider。脚本不下载模型，不连接网络，不使用 shell=True。

模型推理以 Auto 块读入；生成伴奏以 128 个 STFT 帧流式 overlap-add；SoX 文件处理也单独进行。内存不随整首时长增长到保存全频谱的规模。调用者仍应对 worker 设置单并发、低 CPU 优先级、内存限额和超时，并在超时时终止整个作业进程组。

## 原始来源与许可

- [UVR v5.4.0 inference_MDX.py](https://github.com/Anjok07/ultimatevocalremovergui/blob/v5.4.0/inference_MDX.py)：`prediction`、`demix`、`demix_base`，SoX 降噪、invert_p 以及 Auto 块选择。
- [UVR v5.4.0 models.py](https://github.com/Anjok07/ultimatevocalremovergui/blob/v5.4.0/models.py)：`Conv_TDF_net_trim` 的 STFT/ISTFT 打包与 symmetric Hann。
- [UVR v5.4.0 filelist.py](https://github.com/Anjok07/ultimatevocalremovergui/blob/v5.4.0/lib_v5/filelist.py)：`provide_mdx_model_param_name` 的模型 hash 自动参数。
- [UVR v5.4.0 spec_utils.py](https://github.com/Anjok07/ultimatevocalremovergui/blob/v5.4.0/lib_v5/spec_utils.py)：单频带滤波与伴奏相位运算。

UVR 为 MIT 许可，完整安装包许可文本保存在 `LICENSE-UVR-desktop.txt`。分离脚本移植并改写了上述算法，保留归属。SoX、ONNX Runtime、NumPy、SciPy、SoundFile 按各自许可证安装；不复制 Windows 可执行程序或 DLL 到 Linux。
