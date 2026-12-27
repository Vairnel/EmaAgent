import { readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { ProviderError } from '../errors.js';

export const MAX_REFERENCE_AUDIO_BYTES = 25 * 1024 * 1024;

export interface ReferenceAudioFile {
  readonly bytes: Buffer;
  readonly filename: string;
  readonly mimeType: string;
}

/** Reads a local reference audio file for cloud voice upload while enforcing the 25 MiB cap. */
export async function readReferenceAudioFile(audioPath: string): Promise<ReferenceAudioFile> {
  const normalizedPath = audioPath.trim();
  if (!normalizedPath) {
    throw new ProviderError('provider/invalid_config', 'TTS reference audioPath cannot be empty');
  }

  const fileStat = await stat(normalizedPath).catch((error: unknown) => {
    throw new ProviderError('provider/invalid_config', 'TTS reference audio file is not readable', { cause: error });
  });
  if (fileStat.size === 0) {
    throw new ProviderError('provider/invalid_config', 'TTS reference audio file is empty');
  }
  if (fileStat.size > MAX_REFERENCE_AUDIO_BYTES) {
    throw new ProviderError(
      'provider/invalid_config',
      `TTS reference audio exceeds ${MAX_REFERENCE_AUDIO_BYTES} bytes`,
    );
  }

  const bytes = await readFile(normalizedPath).catch((error: unknown) => {
    throw new ProviderError('provider/invalid_config', 'TTS reference audio file is not readable', { cause: error });
  });
  const filename = basename(normalizedPath) || 'reference.wav';
  const ext = extname(filename).slice(1).toLowerCase();

  return {
    bytes,
    filename,
    mimeType: mimeFromExtension(ext),
  };
}

/** Checks whether an HTTP error body indicates a cloud voice ID is already deleted or missing. */
export function isRemoteVoiceMissingMessage(bodyText: string): boolean {
  const lower = bodyText.toLowerCase();
  if (!lower.includes('voice')) return false;
  return (
    lower.includes('not found')
    || lower.includes('not exist')
    || lower.includes('invalid voice')
    || lower.includes('unknown voice')
    || lower.includes('deleted')
    || lower.includes('expired')
  );
}

/** Maps a failed voice upload or deletion HTTP response into a typed ProviderError. */
export function voiceHttpError(providerLabel: string, status: number, bodyText: string): ProviderError {
  const excerpt = bodyText.trim().slice(0, 500);
  const message = `${providerLabel} returned HTTP ${status}${excerpt ? `: ${excerpt}` : ''}`;
  if (status === 401 || status === 403) {
    return new ProviderError('provider/credential_missing', message);
  }
  return new ProviderError('provider/remote_fetch_failed', message);
}

export async function readVoiceErrorBody(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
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
