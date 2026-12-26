import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createSTT,
  STTError,
  type STTUsageDetail,
} from '../src/index.js';

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('@ema-agent/stt', () => {
  it('uploads multipart audio without forcing response_format, forwards extraBody, and parses token usage, duration, and segments', async () => {
    const requests: Array<{ url: string; headers: Headers; form: FormData }> = [];
    vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async (input, init) => {
        requests.push({
          url: String(input),
          headers: new Headers(init?.headers),
          form: init?.body as FormData,
        });
        return jsonResponse({
          text: 'Hello world',
          segments: [
            { start: 0.0, end: 0.75, text: 'Hello' },
            { start: 0.75, end: 1.5, text: 'world' },
          ],
          usage: {
            type: 'tokens',
            input_tokens: 20,
            output_tokens: 5,
            total_tokens: 25,
            input_token_details: { audio_tokens: 18, text_tokens: 2 },
          },
        });
      })
      .mockImplementationOnce(async (input, init) => {
        requests.push({
          url: String(input),
          headers: new Headers(init?.headers),
          form: init?.body as FormData,
        });
        return jsonResponse({
          text: 'Ni hao',
          usage: { type: 'duration', seconds: 3.2 },
        });
      });

    const stt = createSTT({
      providerId: 'openai',
      modelId: 'gpt-4o-transcribe',
      baseUrl: 'https://api.openai.com/v1/',
      apiKey: 'sk-test',
      headers: { 'Content-Type': 'application/json', 'X-Trace': 't1' },
      extraBody: {
        file: 'must-be-ignored',
        model: 'must-be-ignored',
        temperature: 0,
        vad_filter: true,
        'timestamp_granularities[]': ['segment', 'word'],
      },
    });

    const usageEvents: STTUsageDetail[] = [];
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const first = await stt({
      audio: bytes,
      mimeType: 'audio/webm;codecs=opus',
      language: 'en',
      prompt: 'EmaAgent',
      onUsage: (detail) => {
        usageEvents.push(detail);
        throw new Error('accounting failure must be swallowed');
      },
    });

    expect(first).toEqual({
      text: 'Hello world',
      segments: [
        { startMs: 0, endMs: 750, text: 'Hello' },
        { startMs: 750, endMs: 1_500, text: 'world' },
      ],
      durationSeconds: 1.5,
      usage: {
        inputTokens: 20,
        outputTokens: 5,
        totalTokens: 25,
        audioInputTokens: 18,
        textInputTokens: 2,
      },
    });

    expect(requests[0]?.url).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect(requests[0]?.headers.get('Authorization')).toBe('Bearer sk-test');
    expect(requests[0]?.headers.get('X-Trace')).toBe('t1');
    expect(requests[0]?.headers.get('Content-Type')).toBeNull();

    const firstForm = requests[0]!.form;
    const uploadedFile = firstForm.get('file') as File;
    expect(uploadedFile).toBeInstanceOf(File);
    expect(uploadedFile.name).toBe('audio.webm');
    expect(uploadedFile.type).toBe('audio/webm');
    expect(firstForm.get('model')).toBe('gpt-4o-transcribe');
    expect(firstForm.get('response_format')).toBeNull();
    expect(firstForm.get('language')).toBe('en');
    expect(firstForm.get('prompt')).toBe('EmaAgent');
    expect(firstForm.get('temperature')).toBe('0');
    expect(firstForm.get('vad_filter')).toBe('true');
    expect(firstForm.getAll('timestamp_granularities[]')).toEqual(['segment', 'word']);

    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]).toMatchObject({
      providerId: 'openai',
      modelId: 'gpt-4o-transcribe',
      status: 'completed',
      audioBytes: 4,
      audioSeconds: 1.5,
      usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25, audioInputTokens: 18, textInputTokens: 2 },
    });

    // Explicit filename overrides MIME inference, and duration-billed usage populates durationSeconds.
    const second = await stt({
      audio: new Uint8Array([9, 8, 7]),
      mimeType: 'application/octet-stream',
      filename: 'voice.flac',
      onUsage: (detail) => usageEvents.push(detail),
    });
    expect(second).toEqual({ text: 'Ni hao', durationSeconds: 3.2 });
    expect((requests[1]!.form.get('file') as File).name).toBe('voice.flac');
    expect(usageEvents[1]?.audioSeconds).toBe(3.2);
  });

  it('maps credentials, empty-body HTTP 400, malformed responses, caller aborts, and request timeouts cleanly', async () => {
    expect(() => createSTT({ providerId: 'openai', modelId: '   ', baseUrl: 'https://api.openai.com/v1' })).toThrow(
      expect.objectContaining({ code: 'stt/invalid_request' }),
    );

    const stt = createSTT({
      providerId: 'siliconflow',
      modelId: 'Qwen/Qwen3-ASR-1.7B',
      baseUrl: 'https://api.siliconflow.cn/v1',
      apiKey: 'sk-sf',
    });

    await expect(stt({ audio: new Uint8Array(0), mimeType: 'audio/wav' })).rejects.toMatchObject({
      code: 'stt/invalid_request',
    });
    await expect(stt({ audio: new Uint8Array([1]), mimeType: '   ' })).rejects.toMatchObject({
      code: 'stt/invalid_request',
    });

    const usageEvents: STTUsageDetail[] = [];

    // 401 -> stt/credentials
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('invalid api key', { status: 401 }));
    await expect(
      stt({ audio: new Uint8Array([1, 2]), mimeType: 'audio/flac', onUsage: (d) => usageEvents.push(d) }),
    ).rejects.toMatchObject({ code: 'stt/credentials', status: 401 });
    expect(usageEvents.at(-1)).toMatchObject({ status: 'failed', errorCode: 'stt/credentials', audioBytes: 2 });

    // Empty-body 400 (for example SiliconFlow Qwen3-ASR) -> clean stt/http_error
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: 400 }));
    await expect(stt({ audio: new Uint8Array([1, 2]), mimeType: 'audio/wav' })).rejects.toMatchObject({
      code: 'stt/http_error',
      status: 400,
      message: 'STT API returned HTTP 400',
    });

    // Malformed segments (end < start) -> stt/invalid_response
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ text: 'ok', segments: [{ start: 2, end: 1, text: 'bad' }] }),
    );
    await expect(stt({ audio: new Uint8Array([1, 2]), mimeType: 'audio/wav' })).rejects.toMatchObject({
      code: 'stt/invalid_response',
    });

    // Caller abort -> status 'cancelled', errorCode 'stt/aborted'
    const callerAbort = new AbortController();
    callerAbort.abort(new Error('user stopped'));
    await expect(
      stt({
        audio: new Uint8Array([1, 2]),
        mimeType: 'audio/wav',
        signal: callerAbort.signal,
        onUsage: (d) => usageEvents.push(d),
      }),
    ).rejects.toThrow();
    expect(usageEvents.at(-1)).toMatchObject({ status: 'cancelled', errorCode: 'stt/aborted' });

    // Timeout -> status 'failed', errorCode 'stt/timeout'
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const abortErr = new Error('aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
      });
    }));

    const pending = stt({
      audio: new Uint8Array([1, 2]),
      mimeType: 'audio/wav',
      onUsage: (d) => usageEvents.push(d),
    });
    const assertion = expect(pending).rejects.toMatchObject({ code: 'stt/timeout' });
    await vi.advanceTimersByTimeAsync(60_000);
    await assertion;
    expect(usageEvents.at(-1)).toMatchObject({ status: 'failed', errorCode: 'stt/timeout' });
    expect(STTError).toBeDefined();
  });
});
