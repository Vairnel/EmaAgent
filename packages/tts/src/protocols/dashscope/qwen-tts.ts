import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { pcmEvents } from '../../audio/pcm.js';
import { TTSError, ttsErrorFromProviderMessage } from '../../errors.js';
import type { TTSEvent, TTSRequest } from '../../types.js';
import type { DashscopeSessionOptions } from './index.js';
import { SocketEventQueue } from './socket-event-queue.js';

export async function* speakQwenTTS(
  options: DashscopeSessionOptions,
  request: TTSRequest,
): AsyncGenerator<TTSEvent> {
  if (request.voice.kind !== 'provider') {
    throw new TTSError('tts/unsupported_voice', 'DashScope Qwen TTS requires a registered provider voice');
  }

  const signal = request.signal;
  signal?.throwIfAborted();
  const url = `${options.webSocketBaseUrl.replace(/\/+$/u, '')}/api-ws/v1/realtime?model=${encodeURIComponent(options.modelId)}`;
  const queue = new SocketEventQueue<Uint8Array>();
  let completed = false;
  let aborted = false;
  let socket: WebSocket;

  try {
    socket = new WebSocket(url, {
      headers: {
        ...options.headers,
        Authorization: `Bearer ${options.apiKey}`,
      },
    });
  } catch (error) {
    throw new TTSError('tts/network', 'Unable to open DashScope Qwen TTS WebSocket', undefined, { cause: error });
  }

  const onAbort = (): void => {
    aborted = true;
    queue.fail(new TTSError('tts/aborted', 'DashScope Qwen TTS request was aborted'));
    socket.close(1000, 'aborted');
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const voiceId = request.voice.id;

  socket.on('open', () => {
    socket.send(JSON.stringify({
      type: 'session.update',
      event_id: `event_${randomUUID()}`,
      session: {
        ...options.extraBody,
        // Keep wire format locked to raw PCM and synchronized with PCMAudioFormat.
        voice: voiceId,
        response_format: 'pcm',
        sample_rate: options.format.sampleRate,
        mode: 'commit',
        // Newer Qwen3-TTS realtime models accept speech_rate; omit when unset to preserve compatibility with older snapshots.
        ...(request.speed !== undefined ? { speech_rate: request.speed } : {}),
      },
    }));
    socket.send(JSON.stringify({
      type: 'input_text_buffer.append',
      event_id: `event_${randomUUID()}`,
      text: request.text,
    }));
    socket.send(JSON.stringify({ type: 'input_text_buffer.commit', event_id: `event_${randomUUID()}` }));
  });

  socket.on('message', (data) => {
    if (aborted || completed) return;
    let message: { type?: string; delta?: string; error?: { message?: string } };
    try {
      message = JSON.parse(data.toString('utf8')) as typeof message;
    } catch {
      return;
    }

    if (message.type === 'response.audio.delta' && typeof message.delta === 'string') {
      queue.push(Buffer.from(message.delta, 'base64'));
      return;
    }

    // response.done signals text synthesis completion; wait for session.finished before closing the audio stream.
    if (message.type === 'response.done') {
      socket.send(JSON.stringify({ type: 'session.finish', event_id: `event_${randomUUID()}` }));
      return;
    }
    if (message.type === 'session.finished') {
      completed = true;
      queue.close();
      socket.close(1000, 'completed');
      return;
    }
    if (message.type === 'error') {
      completed = true;
      const detail = message.error?.message ?? 'DashScope Qwen TTS failed';
      queue.fail(ttsErrorFromProviderMessage(detail));
      socket.close(1000, 'failed');
    }
  });

  socket.on('error', (error) => {
    if (!aborted && !completed) {
      queue.fail(new TTSError('tts/network', error.message, undefined, { cause: error }));
    }
  });
  socket.on('close', (code) => {
    if (!aborted && !completed) {
      queue.fail(new TTSError('tts/network', `DashScope Qwen TTS WebSocket closed (${code})`));
    }
  });

  try {
    yield* pcmEvents(queue.iterate(), options.format);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close();
    }
  }
}
