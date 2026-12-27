import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { pcmEvents } from '../../audio/pcm.js';
import { TTSError, ttsErrorFromProviderMessage } from '../../errors.js';
import type { TTSEvent, TTSRequest } from '../../types.js';
import type { DashscopeSessionOptions } from './index.js';
import { SocketEventQueue } from './socket-event-queue.js';

export async function* speakCosyVoice(
  options: DashscopeSessionOptions,
  request: TTSRequest,
): AsyncGenerator<TTSEvent> {
  if (request.voice.kind !== 'provider') {
    throw new TTSError('tts/unsupported_voice', 'DashScope CosyVoice requires a registered provider voice');
  }

  const signal = request.signal;
  signal?.throwIfAborted();
  const url = `${options.webSocketBaseUrl.replace(/\/+$/u, '')}/api-ws/v1/inference/`;
  const taskId = randomUUID().replace(/-/g, '');
  const queue = new SocketEventQueue<Uint8Array>();
  let completed = false;
  let aborted = false;
  let socket: WebSocket;

  try {
    socket = new WebSocket(url, {
      headers: {
        ...options.headers,
        Authorization: `bearer ${options.apiKey}`,
        'X-DashScope-DataInspection': 'enable',
      },
    });
  } catch (error) {
    throw new TTSError('tts/network', 'Unable to open DashScope CosyVoice WebSocket', undefined, { cause: error });
  }
  socket.binaryType = 'nodebuffer';

  const onAbort = (): void => {
    aborted = true;
    queue.fail(new TTSError('tts/aborted', 'DashScope CosyVoice request was aborted'));
    socket.close(1000, 'aborted');
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const voiceId = request.voice.id;

  socket.on('open', () => {
    socket.send(JSON.stringify({
      header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
      payload: {
        task_group: 'audio',
        task: 'tts',
        function: 'SpeechSynthesizer',
        model: options.modelId,
        parameters: {
          volume: 50,
          rate: 1,
          pitch: 1,
          enable_ssml: false,
          ...options.extraBody,
          // Keep wire format locked to raw PCM and synchronized with PCMAudioFormat.
          text_type: 'PlainText',
          voice: voiceId,
          format: 'pcm',
          sample_rate: options.format.sampleRate,
          ...(request.speed !== undefined ? { rate: request.speed } : {}),
        },
        input: {},
      },
    }));
  });

  socket.on('message', (data, isBinary) => {
    if (aborted || completed) return;
    if (isBinary) {
      queue.push(data as Buffer);
      return;
    }

    let message: { header?: { event?: string; error_message?: string } };
    try {
      message = JSON.parse(data.toString('utf8')) as typeof message;
    } catch {
      return;
    }

    // Wait for server task-started acknowledgment before sending continue-task and finish-task with the same taskId.
    if (message.header?.event === 'task-started') {
      socket.send(JSON.stringify({
        header: { action: 'continue-task', task_id: taskId, streaming: 'duplex' },
        payload: { input: { text: request.text } },
      }));
      socket.send(JSON.stringify({
        header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' },
        payload: { input: {} },
      }));
      return;
    }
    if (message.header?.event === 'task-finished') {
      completed = true;
      queue.close();
      socket.close(1000, 'completed');
      return;
    }
    if (message.header?.event === 'task-failed') {
      completed = true;
      const detail = message.header.error_message ?? 'DashScope CosyVoice task failed';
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
      queue.fail(new TTSError('tts/network', `DashScope CosyVoice WebSocket closed (${code})`));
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
