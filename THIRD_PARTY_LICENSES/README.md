# 第三方组件许可证

本目录收录随本项目一同分发的全部第三方组件的许可证原文。

本项目原创代码采用 **MIT** 许可证（见根目录 `LICENSE`）。本目录中的第三方组件、
移植代码与模型权重**不适用**本项目的 MIT 许可，版权归各自作者所有。

**分发本项目（源码、压缩包、构建产物或 `node_modules` 依赖树）时，必须一并分发：**

1. `LICENSE`（原创部分 MIT 许可全文）
2. `NOTICE`（归属声明，含 Apache-2.0 上游 NOTICE 原文）
3. `THIRD_PARTY_LICENSES/` 整个目录（全部许可证原文）

---

## 索引

| 组件 | 版本 | 许可证 | 本目录对应文件 | 说明 |
|---|---|---|---|---|
| `onnxruntime-web` | 1.31.1 | MIT | `MIT-onnxruntime-web.txt` | ONNX 推理运行时（浏览器 + Node） |
| `onnxruntime-common` | 1.31.1 | MIT | `MIT-onnxruntime-web.txt` | 同上（同一 MIT 许可，Copyright Microsoft Corporation） |
| `Node.js` runtime | 随发布包 | MIT 等（见全文） | `Node.js-LICENSE.txt` | Windows 发布包内置 `runtime/node/node.exe`，打包时按实际运行时版本随包附带许可证原文 |
| `@wasm-audio-decoders/flac` | 0.2.12 | MIT | `MIT-wasm-audio-decoders.txt` | FLAC 解码器封装 |
| `@wasm-audio-decoders/common` | 9.0.7 | MIT | `MIT-wasm-audio-decoders.txt` | 同上 |
| `mpg123-decoder` | 1.0.3 | MIT | `MIT-wasm-audio-decoders.txt` | MP3 解码器封装 |
| `@audio/resample-sinc` | 1.4.0 | MIT | `MIT-resample-sinc.txt` | 窗口化 sinc 重采样 |
| `meyda` | 5.6.3 | MIT | `MIT-meyda.md` | 音频特征提取 |
| `simple-yenc` | 1.0.4 | MIT | `MIT-simple-yenc.txt` | WASM 内联编码（解码器依赖） |
| `@eshaz/web-worker` | 1.2.2 | Apache-2.0 | `Apache-2.0.txt` | Worker 封装（解码器依赖） |
| `codec-parser` | 2.5.0 | LGPL-3.0-or-later | `LPL-3.0-codec-parser.txt` + `GPL-3.0.txt` | 音频帧解析（纯 JS，LGPL-3.0 并入 GPL-3.0 条款，故两份全文均保留） |
| `libFLAC` | (随 WASM 内嵌) | Xiph.org BSD-like | `Xiph-BSD-libFLAC.txt` | FLAC 解码核心，编译进 `@wasm-audio-decoders/flac` |
| `libmpg123` | (随 WASM 内嵌) | LGPL-2.1（及随附 GPL-2.0 条款） | `LPL-2.1-mpg123.txt` | MP3 解码核心，编译进 `mpg123-decoder`（官方 COPYING 同时含 GPL-2.0 全文） |
| `Lucasgitguy-co/LvW-MusicTag` | 2026-12 | Apache-2.0 | `Apache-2.0.txt` + `LvW-MusicTag-LICENSE.txt` + `LvW-MusicTag-NOTICE.txt` | 模型权重 `models/lvw-musictag.onnx`、元数据 `models/labels.json` 与 `models/gates.json`，以及下列移植代码 |

说明：

- 根目录 `LICENSE`、`NOTICE` 与 `models/` 下的模型文件/元数据一起构成完整授权链；
  `models/*.onnx` 与 `models/*.json` 来自 LvW-MusicTag 仓库，按 Apache-2.0 授权。
- 网页端 `browser/` 为纯原生 HTML/CSS/JS，不包含第三方脚本或 CDN 运行时依赖；
  音频分析全部由本地 Node 服务（`src/server.js`）完成。
- `THIRD_PARTY_LICENSES` 下部分文件名前缀 `LPL-` 即 `LGPL` 许可证文件。

---

## 移植代码的归属

以下文件是从第三方项目移植/改编而来，**不是**本项目的 MIT 原创代码，
按各自上游许可证授权，文件头部已保留原作者版权声明、来源链接与修改说明：

| 本项目文件 | 来源 | 许可证 |
|---|---|---|
| `src/lvw-frontend.js` | `github.com/Gitguy268/lvw-musictag` — `js/musictag.ts` 与 `features.py` | Apache-2.0 |

> Apache-2.0 第 4(b)(c) 条要求：修改过的文件需标注变更，派生作品需保留上游的
> 版权与归属声明。上述文件满足该要求。

除上述文件外，`src/`、`browser/`、`scripts/` 下的其余代码
（含 `lvw-affect.js` 中的情绪极性映射与标签中文化、动感特征聚合、推理会话管理、
本地服务与网页播放器等）均为本项目原创，按根目录 `LICENSE` 的 MIT 许可授权。
`models/labels.json` 与 `models/gates.json` 属于 LvW-MusicTag 的模型元数据，按 Apache-2.0 授权。

---

## 关于 LGPL 组件的处理

本项目通过 npm 依赖引入了两个 LGPL 组件：

- **`codec-parser`**（LGPL-3.0-or-later）——纯 JavaScript 音频帧解析库
- **`libmpg123`**（LGPL-2.1）——编译进 `mpg123-decoder` 的 WASM 二进制

它们通过 npm 以独立包的形式分发，**未被修改**，且与本项目代码通过标准
CommonJS/ESM import 方式调用，属于 LGPL 定义的 "work that uses the Library"，
不构成派生作品。

若你要制作**闭源二进制分发版**，请注意：

- LGPL-3.0 允许在满足 LGPL 条款的前提下链接与使用，动态链接无源码提供义务；
  但若将库静态合并进单一可执行文件并对外分发，则需提供对应源码或书面要约。
- 简而言之：**分发 npm 依赖树（含 `node_modules` 或打包后的等价物）并保留本目录
  的许可证文件，即可满足要求**。若你要做单文件打包分发，请确认打包方式不破坏
  LGPL 的"用户可替换该库"的要求。

`libFLAC` 采用 Xiph.org 的 BSD-like 许可证，无 LGPL 相关的源码提供义务，
仅要求保留版权声明与免责声明（已收录于 `Xiph-BSD-libFLAC.txt`）。

---

## 模型权重

`models/lvw-musictag.onnx` 来自 Hugging Face `Lucasgitguy-co/LvW-MusicTag`，
以 Apache-2.0 发布，模型卡随附的 `LICENSE` 与 `NOTICE` 已收录于本目录：

- `LvW-MusicTag-LICENSE.txt`
- `LvW-MusicTag-NOTICE.txt`

其训练数据为 Free Music Archive 中**仅 CC BY / CC0 授权的 7282 首**，
逐首授权记录见模型仓库的 `CREDITS.csv`（未随本项目分发）。

模型文件本身**不纳入本项目版本控制**，由 `scripts/download-lvw-model.js`
在安装时从固定 revision 下载并校验 SHA256。

---

## 本项目原创部分

本项目原创代码采用 MIT 许可证，见根目录 `LICENSE`；第三方组件、移植代码与模型
元数据按各自许可证授权，分发时请保留根目录 `LICENSE`、`NOTICE` 与本目录。
