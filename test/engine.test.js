'use strict';

const assert = require('node:assert/strict');
const { test, beforeEach, afterEach } = require('node:test');
const { createDeepSeekSpeechEngine } = require('../index.js');

const engine = createDeepSeekSpeechEngine();

const providerRuntime = {
  config: { credentialMode: 'provider' },
  providers: {
    providerId: {
      id: 'deepseek',
      name: 'DeepSeek',
      type: 'deepseek',
      apiUrl: 'https://api.deepseek.com/v1/',
      apiKey: 'sk-provider',
    },
  },
};

const manualRuntime = {
  config: {
    credentialMode: 'manual',
    apiKey: 'sk-manual',
    baseUrl: 'https://proxy.example.com/v1/',
  },
  providers: {},
};

const originalFetch = global.fetch;

beforeEach(() => {
  global.fetch = originalFetch;
});

afterEach(() => {
  global.fetch = originalFetch;
});

test('provider 模式 ASR：URL 规整、只发 file、Bearer 供应商 Key', async () => {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push([String(url), init]);
    return {
      ok: true,
      status: 200,
      json: async () => ({ text: ' 你好 ', duration_ms: 1200 }),
    };
  };

  const result = await engine.transcribe({
    audio: Buffer.from([1, 2, 3]),
    mimeType: 'audio/wav',
    runtime: providerRuntime,
  });

  assert.equal(result.text, '你好');
  assert.equal(result.durationMs, 1200);
  const [url, init] = calls[0];
  assert.equal(url, 'https://api.deepseek.com/v1/tools/asr');
  assert.equal(init.headers.Authorization, 'Bearer sk-provider');
  const form = init.body;
  assert.ok(form.get('file'));
  assert.equal(form.get('model'), null);
  assert.equal(form.get('language'), null);
});

test('manual 模式 ASR：使用手动 Key 与自定义 baseUrl', async () => {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push([String(url), init]);
    return {
      ok: true,
      status: 200,
      json: async () => ({ text: '测试' }),
    };
  };

  const result = await engine.transcribe({
    audio: Buffer.from([1]),
    mimeType: 'audio/wav',
    runtime: manualRuntime,
  });

  assert.equal(result.text, '测试');
  assert.equal(calls[0][0], 'https://proxy.example.com/v1/tools/asr');
  assert.equal(calls[0][1].headers.Authorization, 'Bearer sk-manual');
});

test('manual 模式缺少 API Key 时抛 engine-not-configured', async () => {
  await assert.rejects(
    () =>
      engine.transcribe({
        audio: Buffer.from([1]),
        mimeType: 'audio/wav',
        runtime: {
          config: { credentialMode: 'manual', baseUrl: 'https://x' },
          providers: {},
        },
      }),
    (error) => {
      assert.equal(error.code, 'speech/engine-not-configured');
      assert.equal(error.httpStatus, 400);
      return true;
    },
  );
});

test('TTS 保留换行、filter_markdown=false 并返回 WAV', async () => {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push([String(url), init]);
    return {
      ok: true,
      status: 200,
      headers: {
        get: (name) =>
          name.toLowerCase() === 'content-type' ? 'audio/wav' : null,
      },
      arrayBuffer: async () => new Uint8Array([4, 5, 6]).buffer,
    };
  };

  const result = await engine.synthesize({
    text: '第一行\n第二行',
    voice: 'tide',
    runtime: providerRuntime,
  });

  assert.equal(result.contentType, 'audio/wav');
  assert.deepEqual([...result.audio], [4, 5, 6]);
  const [url, init] = calls[0];
  assert.equal(url, 'https://api.deepseek.com/v1/tools/tts');
  assert.deepEqual(JSON.parse(init.body), {
    text: '第一行\n第二行',
    voice_id: 'tide',
    format: 'wav',
    filter_markdown: false,
  });
});

test('TTS 缺省音色为 stella', async () => {
  let body = null;
  global.fetch = async (_url, init) => {
    body = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'audio/wav' },
      arrayBuffer: async () => new Uint8Array([1]).buffer,
    };
  };

  await engine.synthesize({ text: '你好', runtime: manualRuntime });
  assert.equal(body.voice_id, 'stella');
});

test('上游 503 映射为 service-unavailable', async () => {
  global.fetch = async () => ({ ok: false, status: 503 });

  await assert.rejects(
    () => engine.synthesize({ text: '你好', runtime: providerRuntime }),
    (error) => {
      assert.equal(error.code, 'speech/service-unavailable');
      assert.equal(error.httpStatus, 503);
      return true;
    },
  );
});

test('引擎声明了双凭据字段与能力', () => {
  assert.equal(engine.id, 'deepseek-speech');
  const fields = engine.configFields.reduce((acc, field) => {
    acc[field.key] = field;
    return acc;
  }, {});
  assert.equal(fields.credentialMode.default, 'provider');
  assert.deepEqual(fields.providerId.showWhen, {
    key: 'credentialMode',
    equals: ['provider'],
  });
  assert.deepEqual(fields.apiKey.showWhen, {
    key: 'credentialMode',
    equals: ['manual'],
  });
  assert.equal(fields.apiKey.type, 'password');
  assert.equal(engine.capabilities.tts.supportsSpeed, false);
});
