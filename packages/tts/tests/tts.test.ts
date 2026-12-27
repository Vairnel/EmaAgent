import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  createPCMWavHeader,
  createTTS,
  packPCMWav,
  type TTSEvent,
  type TTSUsageDetail,
  type TTSVoiceReference,
} from '../src/index.js';

const tempDirs: string[] = [];
const activeServers: WebSocketServer[] = [];

function createTempReferenceFile(): TTSVoiceReference {
  const dir = mkdtempSync(join(tmpdir(), 'ema-tts-test-'));
  tempDirs.push(dir);
  const audioPath = join(dir, 'ema-sample.wav');
  const wav = packPCMWav([new Uint8Array(64)], { sampleRate: 24_000, channelCount: 1 });
  writeFileSync(audioPath, wav);
  return {
    kind: 'reference',
    audioPath,
    promptText: 'Hello there',
    promptLanguage: 'en',
    registrationName: 'ema-voice-1',
  };
}

function byteStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function buildStreamingGptSoVitsWav(sampleRate: number, pcm: Uint8Array): Uint8Array {
  // Streaming WAV with an intervening LIST metadata chunk and data chunk size = 0 (read until EOF).
  const listBody = Buffer.from('INFOtest', 'ascii');
  const listHeader = Buffer.alloc(8);
  listHeader.write('LIST', 0, 'ascii');
  listHeader.writeUInt32LE(listBody.byteLength, 4);

  const fullHeader = Buffer.from(createPCMWavHeader({ sampleRate, channelCount: 1 }, 0));
  const riffAndFmt = fullHeader.subarray(0, 36);
  const dataHeader = fullHeader.subarray(36, 44);
  return Buffer.concat([riffAndFmt, listHeader, listBody, dataHeader, pcm]);
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('@ema-agent/tts', () => {
  it('supports SiliconFlow upload + aligned PCM streaming and GPT-SoVITS streaming WAV with extraBody and onUsage', async () => {
    const reference = createTempReferenceFile();
    const seen: Array<{ url: string; headers: Headers; body: unknown }> = [];

    vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async (input, init) => {
        seen.push({ url: String(input), headers: new Headers(init?.headers), body: init?.body });
        return new Response(JSON.stringify({ uri: 'speech:ema-voice-1:abc' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      })
      .mockImplementationOnce(async (input, init) => {
        seen.push({
          url: String(input),
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body)),
        });
        // Split 8 PCM bytes across odd-length chunks (3 + 5) to verify PCM16LE frame alignment.
        return new Response(byteStream([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6, 7, 8])]), {
          status: 200,
        });
      })
      .mockImplementationOnce(async (input, init) => {
        seen.push({
          url: String(input),
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body)),
        });
        const wav = buildStreamingGptSoVitsWav(32_000, new Uint8Array([10, 20, 30, 40, 50, 60]));
        return new Response(byteStream([wav.subarray(0, 17), wav.subarray(17)]), { status: 200 });
      });

    const sf = createTTS({
      providerId: 'siliconflow',
      modelId: 'FunAudioLLM/CosyVoice2-0.5B',
      protocol: 'siliconflow',
      baseUrl: 'https://api.siliconflow.cn/v1/',
      apiKey: 'sk-sf',
      headers: { 'Content-Type': 'text/plain', 'X-Trace': 'sf-1' },
      extraBody: { gain: 2, sample_rate: 16_000, response_format: 'mp3' },
    });

    const prepared = await sf.prepareVoice(reference);
    expect(prepared).toEqual({ kind: 'provider', id: 'speech:ema-voice-1:abc' });
    expect(seen[0]?.url).toBe('https://api.siliconflow.cn/v1/uploads/audio/voice');
    expect(seen[0]?.headers.get('Content-Type')).toBeNull();
    const uploadForm = seen[0]!.body as FormData;
    expect((uploadForm.get('file') as File).name).toBe('ema-sample.wav');
    expect(uploadForm.get('customName')).toBe('ema-voice-1');
    expect(uploadForm.get('text')).toBe('Hello there');

    const usageEvents: TTSUsageDetail[] = [];
    const sfEvents: TTSEvent[] = [];
    for await (const event of sf.speak({
      text: 'Hi!',
      voice: prepared,
      speed: 1.2,
      onUsage: (detail) => {
        usageEvents.push(detail);
        throw new Error('accounting failure must not break audio');
      },
    })) {
      sfEvents.push(event);
    }

    expect(seen[1]?.body).toEqual({
      gain: 2,
      sample_rate: 16_000,
      model: 'FunAudioLLM/CosyVoice2-0.5B',
      voice: 'speech:ema-voice-1:abc',
      input: 'Hi!',
      response_format: 'pcm',
      stream: true,
      speed: 1.2,
    });
    expect(sfEvents[0]).toEqual({ type: 'audio_started', sampleRate: 16_000, channelCount: 1 });
    const sfChunks = sfEvents.filter((event) => event.type === 'audio_chunk');
    expect(Buffer.concat(sfChunks.map((chunk) => Buffer.from(chunk.bytes)))).toEqual(
      Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]),
    );
    expect(usageEvents[0]).toMatchObject({
      providerId: 'siliconflow',
      modelId: 'FunAudioLLM/CosyVoice2-0.5B',
      protocol: 'siliconflow',
      status: 'completed',
      characterCount: 3,
      audioBytes: 8,
    });
    expect(usageEvents[0]?.firstByteMs).toBeGreaterThanOrEqual(0);

    // Local GPT-SoVITS returns reference unchanged and streams WAV headers with actual sample rate.
    const sovits = createTTS({
      providerId: 'gpt-sovits',
      modelId: 'local',
      protocol: 'gpt-sovits',
      baseUrl: 'http://127.0.0.1:9880',
      extraBody: { streaming_mode: 2, media_type: 'mp3', top_k: 5 },
    });
    expect(await sovits.prepareVoice(reference)).toEqual(reference);

    const sovitsEvents: TTSEvent[] = [];
    for await (const event of sovits.speak({ text: 'Test', voice: reference })) {
      sovitsEvents.push(event);
    }
    expect(seen[2]?.body).toMatchObject({
      streaming_mode: 2,
      top_k: 5,
      media_type: 'wav',
      text_lang: 'auto',
      ref_audio_path: reference.audioPath,
      prompt_text: 'Hello there',
      prompt_lang: 'en',
    });
    expect(sovitsEvents[0]).toEqual({ type: 'audio_started', sampleRate: 32_000, channelCount: 1 });
    const sovitsPcm = Buffer.concat(
      sovitsEvents
        .filter((event) => event.type === 'audio_chunk')
        .map((chunk) => Buffer.from(chunk.bytes)),
    );
    expect(sovitsPcm).toEqual(Buffer.from([10, 20, 30, 40, 50, 60]));
  });

  it('dispatches DashScope CosyVoice Task WS and Qwen-TTS Realtime WS with enrollment, custom headers, and voice_not_found classification', async () => {
    const reference = createTempReferenceFile();
    const wsConnections: Array<{ url: string; workspaceHeader?: string; messages: unknown[] }> = [];

    const wss = new WebSocketServer({ port: 0 });
    activeServers.push(wss);
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const port = (wss.address() as AddressInfo).port;

    wss.on('connection', (socket, req) => {
      const record = {
        url: req.url ?? '',
        workspaceHeader: req.headers['x-dashscope-workspace'] as string | undefined,
        messages: [] as unknown[],
      };
      wsConnections.push(record);

      socket.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as {
          header?: { action?: string; task_id?: string };
          payload?: { parameters?: { voice?: string } };
          type?: string;
        };
        record.messages.push(msg);

        if (msg.header?.action === 'run-task') {
          if (msg.payload?.parameters?.voice === 'deleted-voice') {
            socket.send(JSON.stringify({
              header: { event: 'task-failed', task_id: msg.header.task_id, error_message: 'Invalid voice: not found' },
            }));
            return;
          }
          socket.send(JSON.stringify({ header: { event: 'task-started', task_id: msg.header.task_id } }));
        } else if (msg.header?.action === 'finish-task') {
          socket.send(Buffer.from([1, 0, 2, 0]));
          socket.send(JSON.stringify({ header: { event: 'task-finished', task_id: msg.header.task_id } }));
        } else if (msg.type === 'input_text_buffer.commit') {
          socket.send(JSON.stringify({
            type: 'response.audio.delta',
            delta: Buffer.from([3, 0, 4, 0, 5, 0]).toString('base64'),
          }));
          socket.send(JSON.stringify({ type: 'response.done' }));
        } else if (msg.type === 'session.finish') {
          socket.send(JSON.stringify({ type: 'session.finished' }));
        }
      });
    });

    const enrollBodies: unknown[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as { model?: string };
      enrollBodies.push(parsed);
      return new Response(
        JSON.stringify({
          output: parsed.model === 'voice-enrollment'
            ? { voice_id: 'cosy-voice-1' }
            : { voice: 'qwen-voice-1' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const cosy = createTTS({
      providerId: 'dashscope',
      modelId: 'cosyvoice-v2',
      protocol: 'dashscope',
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: 'ds-key',
      headers: { 'X-DashScope-WorkSpace': 'ws-1' },
      extraBody: { pitch: 1.1 },
    });
    const cosyVoice = await cosy.prepareVoice(reference);
    expect(cosyVoice).toEqual({ kind: 'provider', id: 'cosy-voice-1' });

    const cosyEvents: TTSEvent[] = [];
    for await (const event of cosy.speak({ text: 'Hello Cosy', voice: cosyVoice, speed: 1.3 })) {
      cosyEvents.push(event);
    }
    const cosyBytes = cosyEvents
      .filter((event) => event.type === 'audio_chunk')
      .reduce((sum, event) => sum + event.bytes.byteLength, 0);
    expect(cosyBytes).toBe(4);
    expect(wsConnections[0]?.url).toBe('/api-ws/v1/inference/');
    expect(wsConnections[0]?.workspaceHeader).toBe('ws-1');
    expect(wsConnections[0]?.messages[0]).toMatchObject({
      payload: { parameters: { pitch: 1.1, rate: 1.3, format: 'pcm', sample_rate: 24_000 } },
    });

    // Deleted cloud voice on DashScope WS -> tts/voice_not_found
    await expect(async () => {
      for await (const _event of cosy.speak({ text: 'Hello', voice: { kind: 'provider', id: 'deleted-voice' } })) {
        // drain
      }
    }).rejects.toMatchObject({ code: 'tts/voice_not_found' });

    const qwen = createTTS({
      providerId: 'dashscope',
      modelId: 'qwen3-tts-vc-realtime-2025-11-27',
      protocol: 'dashscope',
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: 'ds-key',
    });
    const qwenVoice = await qwen.prepareVoice(reference);
    expect(qwenVoice).toEqual({ kind: 'provider', id: 'qwen-voice-1' });

    const qwenEvents: TTSEvent[] = [];
    for await (const event of qwen.speak({ text: 'Hello Qwen', voice: qwenVoice, speed: 0.9 })) {
      qwenEvents.push(event);
    }
    const qwenBytes = qwenEvents
      .filter((event) => event.type === 'audio_chunk')
      .reduce((sum, event) => sum + event.bytes.byteLength, 0);
    expect(qwenBytes).toBe(6);
    expect(wsConnections[2]?.url).toContain('/api-ws/v1/realtime?model=qwen3-tts-vc-realtime');
    expect(wsConnections[2]?.messages[0]).toMatchObject({
      type: 'session.update',
      session: { voice: 'qwen-voice-1', response_format: 'pcm', sample_rate: 24_000, speech_rate: 0.9 },
    });
    expect(enrollBodies.map((body) => (body as { model: string }).model)).toEqual([
      'voice-enrollment',
      'qwen-voice-enrollment',
    ]);

    expect(() =>
      createTTS({
        providerId: 'dashscope',
        modelId: 'unknown-model',
        protocol: 'dashscope',
        baseUrl: 'https://dashscope.aliyuncs.com',
      }),
    ).toThrow(expect.objectContaining({ code: 'tts/unsupported_model' }));
  });

  it('rejects invalid inputs, wrong voice kinds, missing reference files, voice_not_found, empty/truncated PCM, credentials errors, and aborts', async () => {
    const reference = createTempReferenceFile();
    const sf = createTTS({
      providerId: 'siliconflow',
      modelId: 'FunAudioLLM/CosyVoice2-0.5B',
      protocol: 'siliconflow',
      baseUrl: 'https://api.siliconflow.cn/v1',
      apiKey: 'sk-bad',
    });

    expect(() => sf.speak({ text: '   ', voice: { kind: 'provider', id: 'v1' } })).toThrow(
      expect.objectContaining({ code: 'tts/invalid_request' }),
    );
    expect(() => sf.speak({ text: 'hi', voice: { kind: 'provider', id: 'v1' }, speed: 0 })).toThrow(
      expect.objectContaining({ code: 'tts/invalid_request' }),
    );
    await expect(
      sf.prepareVoice({ ...reference, audioPath: join(tempDirs[0]!, 'does-not-exist.wav') }),
    ).rejects.toMatchObject({ code: 'tts/reference_audio_missing' });

    const consume = async (iterable: AsyncIterable<TTSEvent>): Promise<void> => {
      for await (const _event of iterable) {
        // drain
      }
    };

    // Wrong voice kind for protocol
    await expect(consume(sf.speak({ text: 'hi', voice: reference }))).rejects.toMatchObject({
      code: 'tts/unsupported_voice',
    });

    // HTTP 401 -> tts/credentials
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('unauthorized', { status: 401 }));
    const usageEvents: TTSUsageDetail[] = [];
    await expect(
      consume(sf.speak({
        text: 'hi',
        voice: { kind: 'provider', id: 'v1' },
        onUsage: (detail) => usageEvents.push(detail),
      })),
    ).rejects.toMatchObject({ code: 'tts/credentials', status: 401 });
    expect(usageEvents.at(-1)).toMatchObject({ status: 'failed', errorCode: 'tts/credentials', audioBytes: 0 });

    // HTTP 404 with missing voice -> tts/voice_not_found
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'Voice URI not found' }), { status: 404 }),
    );
    await expect(
      consume(sf.speak({ text: 'hi', voice: { kind: 'provider', id: 'speech:missing' } })),
    ).rejects.toMatchObject({ code: 'tts/voice_not_found', status: 404 });

    // Empty PCM stream -> tts/invalid_response
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(byteStream([]), { status: 200 }));
    await expect(
      consume(sf.speak({ text: 'hi', voice: { kind: 'provider', id: 'v1' } })),
    ).rejects.toMatchObject({ code: 'tts/invalid_response' });

    // Truncated odd-byte PCM stream -> tts/invalid_response
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(byteStream([new Uint8Array([1, 2, 3])]), { status: 200 }),
    );
    await expect(
      consume(sf.speak({ text: 'hi', voice: { kind: 'provider', id: 'v1' } })),
    ).rejects.toMatchObject({ code: 'tts/invalid_response' });

    // Caller abort -> status 'cancelled', errorCode 'tts/aborted'
    const abortController = new AbortController();
    abortController.abort(new Error('stop'));
    await expect(
      consume(sf.speak({
        text: 'hi',
        voice: { kind: 'provider', id: 'v1' },
        signal: abortController.signal,
        onUsage: (detail) => usageEvents.push(detail),
      })),
    ).rejects.toThrow();
    expect(usageEvents.at(-1)).toMatchObject({ status: 'cancelled', errorCode: 'tts/aborted' });
  });
});
