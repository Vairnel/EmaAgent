import type { Readable } from 'node:stream';
import { TTSError } from '../errors.js';
import type { PCMAudioFormat, TTSEvent } from '../types.js';
import { pcmEvents, PCM_SAMPLE_BYTES } from './pcm.js';

const RIFF_HEADER_BYTES = 12;
const CHUNK_HEADER_BYTES = 8;
const PCM_FORMAT_BYTES = 16;
const PCM_FORMAT_CODE = 1;
const PCM_BITS_PER_SAMPLE = 16;
const WAV_HEADER_BYTES = RIFF_HEADER_BYTES + CHUNK_HEADER_BYTES * 2 + PCM_FORMAT_BYTES;
const RIFF_SIZE_FIELD_BYTES = 8;
const UNKNOWN_WAV_BYTE_SIZE = 0xffffffff;

/** Parses a streaming PCM16LE RIFF WAV response and yields aligned PCM events. */
export async function* wavEvents(
  input: Readable,
  signal?: AbortSignal,
): AsyncGenerator<TTSEvent> {
  const reader = new WavReader(input);
  const abort = (): void => {
    input.destroy(new TTSError('tts/aborted', 'TTS WAV request was aborted', undefined, { cause: signal?.reason }));
  };

  try {
    signal?.throwIfAborted();
    signal?.addEventListener('abort', abort, { once: true });
    const header = await reader.read(RIFF_HEADER_BYTES);
    if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') {
      throw new TTSError('tts/invalid_response', 'TTS response is not a RIFF WAV');
    }

    let format: PCMAudioFormat | undefined;
    while (true) {
      const chunkHeader = await reader.read(CHUNK_HEADER_BYTES);
      const chunkId = chunkHeader.toString('ascii', 0, 4);
      const chunkLength = chunkHeader.readUInt32LE(4);
      if (chunkId === 'fmt ') {
        if (chunkLength < PCM_FORMAT_BYTES) {
          throw new TTSError('tts/invalid_response', 'TTS WAV has an incomplete PCM format chunk');
        }
        format = readPCMFormat(await reader.read(PCM_FORMAT_BYTES));
        await reader.skip(chunkLength - PCM_FORMAT_BYTES + (chunkLength % 2));
      } else if (chunkId === 'data') {
        if (!format) {
          throw new TTSError('tts/invalid_response', 'TTS WAV audio data precedes its fmt chunk');
        }
        yield* pcmEvents(readAudioChunks(reader, chunkLength), format);
        return;
      } else {
        // Skip non-audio chunks (such as LIST) including RIFF even-byte padding.
        await reader.skip(chunkLength + (chunkLength % 2));
      }
    }
  } catch (error) {
    if (signal?.aborted) {
      throw new TTSError('tts/aborted', 'TTS WAV request was aborted', undefined, { cause: error });
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    // Destroy the stream on completion, error, or early caller break so downloads stop immediately.
    input.destroy();
    await reader.close();
  }
}

/** Wraps collected PCM16LE chunks in a complete RIFF WAV header without resampling. */
export function packPCMWav(chunks: readonly Uint8Array[], format: PCMAudioFormat): Uint8Array {
  const dataBytes = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const header = createPCMWavHeader(format, dataBytes);
  const wav = Buffer.alloc(header.byteLength + dataBytes);
  wav.set(header);
  let offset = WAV_HEADER_BYTES;
  for (const chunk of chunks) {
    wav.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return wav;
}

/** Creates a 44-byte PCM16LE WAV header; pass null pcmByteSize for streaming responses with unknown total length. */
export function createPCMWavHeader(format: PCMAudioFormat, pcmByteSize: number | null): Uint8Array {
  const frameBytes = format.channelCount * PCM_SAMPLE_BYTES;
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write('RIFF', 0);
  const riffByteSize = pcmByteSize === null
    ? UNKNOWN_WAV_BYTE_SIZE
    : WAV_HEADER_BYTES - RIFF_SIZE_FIELD_BYTES + pcmByteSize;
  header.writeUInt32LE(riffByteSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(PCM_FORMAT_BYTES, 16);
  header.writeUInt16LE(PCM_FORMAT_CODE, 20);
  header.writeUInt16LE(format.channelCount, 22);
  header.writeUInt32LE(format.sampleRate, 24);
  header.writeUInt32LE(format.sampleRate * frameBytes, 28);
  header.writeUInt16LE(frameBytes, 32);
  header.writeUInt16LE(PCM_BITS_PER_SAMPLE, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmByteSize ?? UNKNOWN_WAV_BYTE_SIZE, 40);
  return header;
}

function readPCMFormat(bytes: Buffer): PCMAudioFormat {
  const formatCode = bytes.readUInt16LE(0);
  const channelCount = bytes.readUInt16LE(2);
  const sampleRate = bytes.readUInt32LE(4);
  const byteRate = bytes.readUInt32LE(8);
  const frameBytes = bytes.readUInt16LE(12);
  const bitsPerSample = bytes.readUInt16LE(14);
  if (formatCode !== PCM_FORMAT_CODE || bitsPerSample !== PCM_BITS_PER_SAMPLE) {
    throw new TTSError('tts/invalid_response', 'TTS WAV must contain signed PCM16LE samples');
  }
  if (
    (channelCount !== 1 && channelCount !== 2)
    || sampleRate === 0
    || frameBytes !== channelCount * PCM_SAMPLE_BYTES
    || byteRate !== sampleRate * frameBytes
  ) {
    throw new TTSError('tts/invalid_response', 'TTS WAV has an invalid PCM format');
  }
  return { sampleRate, channelCount };
}

async function* readAudioChunks(reader: WavReader, dataBytes: number): AsyncGenerator<Uint8Array> {
  // Streaming WAV servers (such as GPT-SoVITS) declare data length 0 and stream PCM until EOF.
  // When data length is non-zero, stop strictly at that boundary so trailing metadata is not played as audio.
  const untilEnd = dataBytes === 0;
  let remaining = untilEnd ? Infinity : dataBytes;
  while (remaining > 0) {
    const bytes = await reader.take(remaining);
    if (!bytes) {
      if (untilEnd) return;
      throw new TTSError('tts/invalid_response', 'TTS WAV audio ended before its declared data length');
    }
    remaining -= bytes.byteLength;
    yield bytes;
  }
}

class WavReader {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private unread: Uint8Array = new Uint8Array(0);

  constructor(input: Readable) {
    this.iterator = input[Symbol.asyncIterator]();
  }

  async read(length: number): Promise<Buffer> {
    const result = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const bytes = await this.take(length - offset);
      if (!bytes) {
        throw new TTSError('tts/invalid_response', 'TTS WAV header ended unexpectedly');
      }
      result.set(bytes, offset);
      offset += bytes.byteLength;
    }
    return result;
  }

  async skip(length: number): Promise<void> {
    let remaining = length;
    while (remaining > 0) {
      const bytes = await this.take(remaining);
      if (!bytes) {
        throw new TTSError('tts/invalid_response', 'TTS WAV metadata ended unexpectedly');
      }
      remaining -= bytes.byteLength;
    }
  }

  async take(maxBytes: number): Promise<Uint8Array | undefined> {
    while (this.unread.byteLength === 0) {
      const next = await this.iterator.next();
      if (next.done) return undefined;
      this.unread = next.value;
    }
    const bytes = this.unread.subarray(0, maxBytes);
    this.unread = this.unread.subarray(bytes.byteLength);
    return bytes;
  }

  async close(): Promise<void> {
    // End the async iterator after destroying input so Node removes stream listeners promptly.
    await this.iterator.return?.();
  }
}
