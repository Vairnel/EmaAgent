import { readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { TTSError } from '../errors.js';

export const MAX_REFERENCE_AUDIO_BYTES = 25 * 1024 * 1024;

export interface ReferenceAudioFile {
  readonly bytes: Buffer;
  readonly filename: string;
  readonly mimeType: string;
}

/** Reads a local reference audio file for cloud voice registration while enforcing the 25 MiB cap. */
export async function readReferenceAudioFile(audioPath: string): Promise<ReferenceAudioFile> {
  const fileStat = await stat(audioPath).catch((error: unknown) => {
    throw new TTSError('tts/reference_audio_missing', 'TTS reference audio is not readable', undefined, { cause: error });
  });
  if (fileStat.size === 0) {
    throw new TTSError('tts/reference_audio_missing', 'TTS reference audio file is empty');
  }
  if (fileStat.size > MAX_REFERENCE_AUDIO_BYTES) {
    throw new TTSError(
      'tts/resource_exhausted',
      `TTS reference audio exceeds ${MAX_REFERENCE_AUDIO_BYTES} bytes`,
    );
  }

  const bytes = await readFile(audioPath).catch((error: unknown) => {
    throw new TTSError('tts/reference_audio_missing', 'TTS reference audio is not readable', undefined, { cause: error });
  });
  const filename = basename(audioPath) || 'reference.wav';
  const ext = extname(filename).slice(1).toLowerCase();

  return {
    bytes,
    filename,
    mimeType: mimeFromExtension(ext),
  };
}

function mimeFromExtension(ext: string): string {
  switch (ext) {
    case 'mp3': return 'audio/mpeg';
    case 'wav': return 'audio/wav';
    case 'flac': return 'audio/flac';
    case 'ogg':
    case 'opus': return 'audio/ogg';
    case 'm4a': return 'audio/mp4';
    case 'pcm': return 'audio/L16';
    case 'aac': return 'audio/aac';
    default: return 'audio/wav';
  }
}
