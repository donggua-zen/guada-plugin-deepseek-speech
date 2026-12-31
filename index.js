'use strict';

/**
 * DeepSeek 语音引擎外部插件（自包含 CommonJS）。
 *
 * - ASR: POST {base}/v1/tools/asr（multipart，仅 file）
 * - TTS: POST {base}/v1/tools/tts（JSON text/voice_id/format/filter_markdown，二进制 WAV）
 *
 * 不 import 宿主源码：生产环境只保证 CJS + Node 全局 fetch/FormData/Blob。
 * 错误通过 { code, httpStatus } 附加在 Error 上，由宿主鸭子类型映射。
 *
 * 入口为 PluginApi v6：apply(ctx) → ctx.speech.register(engine)，
 * 入参与 v5 registerSpeechEngine 完全一致（SpeechEngine）。
 */

const ASR_TIMEOUT_MS = 90_000;
const TTS_TIMEOUT_MS = 90_000;
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const DEFAULT_BASE_URL = 'https://api.deepseek.com';

const CODES = {
  engineNotConfigured: 'speech/engine-not-configured',
  providerUnauthorized: 'speech/provider-unauthorized',
  rateLimited: 'speech/rate-limited',
  quotaExceeded: 'speech/quota-exceeded',
  serviceUnavailable: 'speech/service-unavailable',
  invalidAudio: 'speech/invalid-audio',
  textRejected: 'speech/text-rejected',
  transcriptionFailed: 'speech/transcription-failed',
  synthesisFailed: 'speech/synthesis-failed',
};

function str(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function engineError(message, code, httpStatus) {
  const error = new Error(message);
  error.name = 'SpeechEngineError';
  error.code = code;
  error.httpStatus = typeof httpStatus === 'number' ? httpStatus : 502;
  return error;
}

/** 去掉末尾 / 与 /v1，避免拼出 /v1/v1/tools/* */
function trimBase(raw) {
  return (str(raw) || DEFAULT_BASE_URL)
    .replace(/\/+$/, '')
    .replace(/\/v1$/i, '');
}

function toolsUrl(apiUrl, tool) {
  return `${trimBase(apiUrl)}/v1/tools/${tool}`;
}

function authHeaders(provider) {
  return {
    ...(provider.headers || {}),
    Authorization: `Bearer ${provider.apiKey}`,
  };
}

function mapStatus(status, operation) {
  const failed =
    operation === 'asr' ? CODES.transcriptionFailed : CODES.synthesisFailed;
  const label = operation === 'asr' ? '语音识别' : '语音合成';
  if (status === 401 || status === 403) {
    return {
      httpStatus: 502,
      code: CODES.providerUnauthorized,
      message: `${label}鉴权失败，请检查 DeepSeek API Key。`,
    };
  }
  if (status === 402) {
    return {
      httpStatus: 402,
      code: CODES.quotaExceeded,
      message: `${label}余额或配额不足。`,
    };
  }
  if (status === 429) {
    return {
      httpStatus: 429,
      code: CODES.rateLimited,
      message: `${label}请求过于频繁（或并发超限），请稍后再试。`,
    };
  }
  if (status === 400 || status === 413 || status === 415 || status === 422) {
    return {
      httpStatus: 400,
      code: operation === 'asr' ? CODES.invalidAudio : CODES.textRejected,
      message:
        operation === 'asr'
          ? '音频不被 DeepSeek 接受，请检查格式（16bit PCM WAV / Ogg Opus）。'
          : '文本不被 DeepSeek 接受（可能为空或未通过内容审核）。',
    };
  }
  if (status === 404) {
    return {
      httpStatus: 502,
      code: failed,
      message: `${label}接口不存在，请检查 API 地址。`,
    };
  }
  if (status === 503) {
    return {
      httpStatus: 503,
      code: CODES.serviceUnavailable,
      message: `${label}服务繁忙，请稍后重试。`,
    };
  }
  if (status === 408 || status === 504) {
    return {
      httpStatus: 504,
      code: failed,
      message: `${label}请求超时，请稍后再试。`,
    };
  }
  return {
    httpStatus: 502,
    code: failed,
    message: `${label}失败（DeepSeek 返回 ${status}）。`,
  };
}

function throwStatus(status, operation) {
  const mapped = mapStatus(status, operation);
  throw engineError(mapped.message, mapped.code, mapped.httpStatus);
}

async function fetchWithTimeout(url, init, timeoutMs, outerSignal, operation) {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  let timedOut = false;

  if (outerSignal) {
    if (outerSignal.aborted) controller.abort();
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (timedOut) {
      throw engineError(
        'DeepSeek 语音服务响应超时，请稍后再试。',
        operation === 'asr' ? CODES.transcriptionFailed : CODES.synthesisFailed,
        504,
      );
    }
    if (error && error.name === 'AbortError') {
      throw engineError(
        '语音请求已取消。',
        operation === 'asr' ? CODES.transcriptionFailed : CODES.synthesisFailed,
        499,
      );
    }
    throw engineError(
      '无法连接 DeepSeek 语音服务，请检查网络。',
      operation === 'asr' ? CODES.transcriptionFailed : CODES.synthesisFailed,
      502,
    );
  } finally {
    clearTimeout(timer);
    if (outerSignal) {
      outerSignal.removeEventListener('abort', onOuterAbort);
    }
  }
}

function describeProviderError(payload) {
  const raw =
    (payload && payload.error && payload.error.message) ||
    (payload && payload.error) ||
    (payload && payload.message) ||
    (payload && payload.detail);
  if (typeof raw === 'string') return raw.slice(0, 200);
  return 'DeepSeek 返回了错误响应';
}

/**
 * 双凭据解析：
 * - credentialMode=provider（默认）→ 宿主解析后的 DeepSeek 供应商；
 * - credentialMode=manual → runtime.config.apiKey + baseUrl。
 */
function resolveAuth(runtime) {
  const config = (runtime && runtime.config) || {};
  const providers = (runtime && runtime.providers) || {};
  const mode = str(config.credentialMode) || 'provider';

  if (mode !== 'manual') {
    const provider = providers.providerId;
    if (!provider) {
      throw engineError(
        '请选择 DeepSeek 供应商（或在凭据来源中改为手动 API Key）',
        CODES.engineNotConfigured,
        400,
      );
    }
    return {
      baseUrl: provider.apiUrl,
      headers: authHeaders(provider),
    };
  }

  const apiKey = str(config.apiKey);
  if (!apiKey) {
    throw engineError(
      '请填写 DeepSeek API Key',
      CODES.engineNotConfigured,
      400,
    );
  }
  return {
    baseUrl: str(config.baseUrl) || DEFAULT_BASE_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
  };
}

async function transcribe(request) {
  const auth = resolveAuth(request.runtime);
  const form = new FormData();
  const audioBytes = new Uint8Array(request.audio);
  form.append(
    'file',
    new Blob([audioBytes.buffer], { type: 'audio/wav' }),
    'recording.wav',
  );

  const response = await fetchWithTimeout(
    toolsUrl(auth.baseUrl, 'asr'),
    {
      method: 'POST',
      headers: auth.headers,
      body: form,
    },
    ASR_TIMEOUT_MS,
    request.signal,
    'asr',
  );

  if (!response.ok) throwStatus(response.status, 'asr');

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (payload && payload.error) {
    throw engineError(
      `语音识别失败：${describeProviderError(payload)}`,
      CODES.transcriptionFailed,
      502,
    );
  }

  const text = payload && typeof payload.text === 'string' ? payload.text : '';
  return {
    text: text.trim(),
    durationMs:
      payload && typeof payload.duration_ms === 'number'
        ? payload.duration_ms
        : undefined,
  };
}

async function synthesize(request) {
  const auth = resolveAuth(request.runtime);
  const voice = str(request.voice) || 'stella';

  const response = await fetchWithTimeout(
    toolsUrl(auth.baseUrl, 'tts'),
    {
      method: 'POST',
      headers: {
        ...auth.headers,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: request.text,
        voice_id: voice,
        format: 'wav',
        // 宿主已完成 Markdown → 纯文本；保留换行交给 TTS 产生停顿
        filter_markdown: false,
      }),
    },
    TTS_TIMEOUT_MS,
    request.signal,
    'tts',
  );

  if (!response.ok) throwStatus(response.status, 'tts');

  const rawType = (response.headers.get('content-type') || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (rawType.includes('json') || rawType.startsWith('text/')) {
    const text = await response.text().catch(() => '');
    throw engineError(
      `语音合成失败：${text.slice(0, 200) || 'DeepSeek 返回了非音频响应'}`,
      CODES.synthesisFailed,
      502,
    );
  }

  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength > MAX_AUDIO_BYTES) {
    throw engineError('合成音频过大', CODES.synthesisFailed, 502);
  }
  const arrayBuffer = await response.arrayBuffer();
  if (arrayBuffer.byteLength === 0) {
    throw engineError(
      'DeepSeek 返回了空音频',
      CODES.synthesisFailed,
      502,
    );
  }

  return {
    audio: Buffer.from(arrayBuffer),
    contentType:
      !rawType || rawType === 'application/octet-stream'
        ? 'audio/wav'
        : rawType,
  };
}

function createDeepSeekSpeechEngine() {
  return {
    id: 'deepseek-speech',
    name: 'DeepSeek 语音',
    description:
      'DeepSeek 官方 /v1/tools/asr 与 /v1/tools/tts；支持复用 DeepSeek 供应商或手动 API Key。',
    version: '1.0.0',
    capabilities: {
      asr: {
        languages: [
          'auto',
          'zh',
          'yue',
          'en',
          'ja',
          'ko',
          'de',
          'fr',
          'es',
          'pt',
          'it',
          'ru',
          'ar',
          'hi',
          'id',
          'vi',
          'th',
          'tr',
          'ms',
          'fil',
          'pl',
          'hu',
        ],
        supportsLanguageHint: false,
        maxAudioSeconds: 120,
        requiredConfig: [],
      },
      tts: {
        voices: [
          { id: 'stella', name: '海星（女声）', gender: 'female' },
          { id: 'tide', name: '暗潮（男声）', gender: 'male' },
        ],
        supportsSpeed: false,
        maxCharacters: 10000,
        requiredConfig: [],
      },
    },
    configFields: [
      {
        key: 'credentialMode',
        label: '凭据来源',
        type: 'segmented',
        required: true,
        default: 'provider',
        appliesTo: ['asr', 'tts'],
        options: [
          { label: '使用供应商', value: 'provider' },
          { label: '手动 Key', value: 'manual' },
        ],
        description: '供应商模式复用「模型供应商」中的 DeepSeek Key；手动模式单独填写。',
      },
      {
        key: 'providerId',
        label: 'DeepSeek 供应商',
        type: 'provider',
        required: true,
        appliesTo: ['asr', 'tts'],
        providerTypes: ['deepseek'],
        showWhen: { key: 'credentialMode', equals: ['provider'] },
        description: '复用「模型供应商」中的 DeepSeek 实例',
      },
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        appliesTo: ['asr', 'tts'],
        showWhen: { key: 'credentialMode', equals: ['manual'] },
        placeholder: 'sk-...',
        description: '仅保存在本机语音设置中，不会下发到前端',
      },
      {
        key: 'baseUrl',
        label: 'API 地址',
        type: 'text',
        appliesTo: ['asr', 'tts'],
        default: 'https://api.deepseek.com',
        showWhen: { key: 'credentialMode', equals: ['manual'] },
        placeholder: 'https://api.deepseek.com',
        description: '手动模式下可改为代理地址；留空使用官方地址',
      },
    ],
    transcribe,
    synthesize,
  };
}

class DeepSeekSpeechPlugin {
  constructor() {
    this.manifest = {
      id: 'deepseek-speech',
      name: 'DeepSeek 语音',
      version: '1.0.1',
      description:
        'DeepSeek 官方 /v1/tools/asr 与 /v1/tools/tts，支持供应商或手动 API Key。',
      category: 'user',
      apiVersion: 6,
    };
  }

  /** 装载期：注册语音引擎（禁用再启用不会重复 apply） */
  async apply(ctx) {
    ctx.speech.register(createDeepSeekSpeechEngine());
  }
}

module.exports = DeepSeekSpeechPlugin;
module.exports.default = DeepSeekSpeechPlugin;
module.exports.createDeepSeekSpeechEngine = createDeepSeekSpeechEngine;
