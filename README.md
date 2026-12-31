# DeepSeek 语音插件

GuaDa 的外部语音引擎插件，注册 `deepseek-speech` 引擎（ASR + TTS），支持两种凭据模式：

- **DeepSeek 供应商**：复用「模型供应商」中已配置的 DeepSeek 实例（`type=deepseek`）及其 API Key；
- **手动 API Key**：在「设置 → 语音」中直接填写 Key（`password` 字段，catalog 下发时脱敏）与可选 API 地址。

## 接口

- ASR：`POST {base}/v1/tools/asr`，multipart 仅发送 `file`（16bit PCM WAV / Ogg Opus）；
- TTS：`POST {base}/v1/tools/tts`，JSON `{ text, voice_id, format: "wav", filter_markdown: true }`；
- 鉴权：`Authorization: Bearer <apiKey>`。

## 开发链接（手动）

Windows（目录硬链接不可用，使用 junction）：

```bat
mklink /J "D:\AI\ai_chat\plugins\deepseek-speech" "D:\AI\guada_plugins\guada-plugin-deepseek-speech"
```

macOS / Linux（在 ai_chat 仓库根执行）：

```bash
ln -s ../guada_plugins/guada-plugin-deepseek-speech plugins/deepseek-speech
```

不要通过插件页的「卸载/更新」删除这个链接目录；删除链接请手动操作：

```bat
rmdir "D:\AI\ai_chat\plugins\deepseek-speech"
```

## 启用与调试

1. 启动 `pnpm dev:backend` 或 `pnpm dev:electron`；
2. 打开「插件」页，启用 **DeepSeek 语音**（`category=user`，默认禁用）；
3. 设置 → 语音：选择 DeepSeek 语音引擎；
   - 凭据来源选「DeepSeek 供应商」→ 选择已配置的 DeepSeek；
   - 或选「手动填写 API Key」→ 填 Key（API 地址可留空使用官方地址）。
4. 改代码后调用 `POST /api/v1/plugins/reload/deepseek-speech` 或重启后端。

## 测试

```bash
node --test test/engine.test.js
```

测试使用 mock `fetch`，不会产生真实 DeepSeek 计费请求。

## 版本

`manifest.json` 的 `apiVersion` 为 6，入口为 v6 `apply(ctx)` → `ctx.speech.register(engine)`（入参与 v5 `registerSpeechEngine` 一致），依赖宿主的 `configFields.showWhen` 语义。
