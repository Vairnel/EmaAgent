import { TTSError } from '../errors.js';
import type { PCMAudioFormat, TTSEvent } from '../types.js';

export const PCM_SAMPLE_BYTES = 2;
/** Cap per synthesis call (16 MiB = ~5.8 minutes at 24 kHz mono PCM16LE) to prevent runaway streams. */
export const MAX_PCM_BYTES = 16 * 1024 * 1024;
const PCM_CHUNK_BYTES = 8 * 1024;
const MIN_SAMPLE_RATE = 8_000;
const MAX_SAMPLE_RATE = 192_000;

/**
 * Resolves the sample rate for raw PCM streams so an optional extraBody.sample_rate override stays
 * synchronized with the emitted audio_started PCMAudioFormat.
 */
export function resolvePCMStreamSampleRate(
  extraBody: Readonly<Record<string, unknown>> | undefined,
  defaultSampleRate: number,
): number {
  const override = extraBody?.['sample_rate'];
  if (override === undefined) return defaultSampleRate;
  if (
    typeof override !== 'number'
    || !Number.isSafeInteger(override)
    || override < MIN_SAMPLE_RATE
    || override > MAX_SAMPLE_RATE
  ) {
    throw new TTSError(
      'tts/invalid_request',
      `TTS extraBody.sample_rate must be an integer between ${MIN_SAMPLE_RATE} and ${MAX_SAMPLE_RATE}`,
    );
  }
  return override;
}

/**
 * Re-slices arbitrary network chunks into complete, frame-aligned PCM16LE events (up to 8 KiB per chunk)
 * while enforcing valid format bounds, non-empty audio, and the 16 MiB per-request PCM ceiling.
 */
export async function* pcmEvents(
  source: AsyncIterable<Uint8Array>,
  format: PCMAudioFormat,
): AsyncGenerator<TTSEvent> {
  if (
    !Number.isSafeInteger(format.sampleRate)
    || format.sampleRate < MIN_SAMPLE_RATE
    || format.sampleRate > MAX_SAMPLE_RATE
    || (format.channelCount !== 1 && format.channelCount !== 2)
  ) {
    throw new TTSError('tts/invalid_response', 'TTS stream declared an invalid PCM audio format');
  }

  yield { type: 'audio_started', sampleRate: format.sampleRate, channelCount: format.channelCount };
  const frameBytes = format.channelCount * PCM_SAMPLE_BYTES;
  const chunkBytes = PCM_CHUNK_BYTES - (PCM_CHUNK_BYTES % frameBytes);
  let tail: Uint8Array = new Uint8Array(0);
  let totalBytes = 0;

  for await (const incoming of source) {
    if (incoming.byteLength === 0) continue;

    let bytes = incoming;
    if (tail.byteLength > 0) {
      bytes = Buffer.concat([tail, incoming]);
    }
    const alignedLength = bytes.byteLength - (bytes.byteLength % frameBytes);
    for (let offset = 0; offset < alignedLength; offset += chunkBytes) {
      const chunk = bytes.subarray(offset, Math.min(offset + chunkBytes, alignedLength));
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_PCM_BYTES) {
        throw new TTSError('tts/resource_exhausted', `TTS PCM audio exceeds ${MAX_PCM_BYTES} bytes`);
      }
      yield { type: 'audio_chunk', bytes: chunk };
    }
    // Copy only the remaining partial frame so we do not retain the full incoming network buffer.
    tail = Uint8Array.from(bytes.subarray(alignedLength));
  }

  if (tail.byteLength > 0) {
    throw new TTSError('tts/invalid_response', 'TTS PCM stream ended with an incomplete sample');
  }
  if (totalBytes === 0) {
    throw new TTSError('tts/invalid_response', 'TTS stream completed without audio');
  }
}
