import { SkillError } from '../errors.js';
import { fetchMarket, fetchMarketJson, readResponseTextWithLimit } from './http.js';
import {
  MARKET_LIMITS,
  marketSkillId,
  type MarketSkillBase,
  type MarketSkillDetailBase,
  type MarketSkillFile,
} from './types.js';

export const CLAWHUB_BASE_URL = 'https://clawhub.ai';

/** ClawHub list card returned by ClawHubClient.list(). */
export interface ClawHubSkill extends MarketSkillBase {
  readonly source: 'clawhub';
  /** Publisher handle returned by ClawHub; disambiguates slugs shared across owners. */
  readonly ownerHandle?: string;
}

/** Full ClawHub skill detail returned by ClawHubClient.getDetail(). */
export interface ClawHubSkillDetail extends ClawHubSkill, MarketSkillDetailBase {
  readonly license?: string;
}

/** Cursor-paginated list or unpaginated search request for ClawHub. */
export interface ClawHubListRequest {
  readonly source: 'clawhub';
  readonly query?: string;
  /** Opaque cursor returned by a previous ClawHub list call; ignored when query is set. */
  readonly cursor?: string;
  readonly limit: number;
}

/** Cursor-paginated list or search result returned by ClawHub. */
export interface ClawHubListResult {
  readonly source: 'clawhub';
  readonly items: readonly ClawHubSkill[];
  /** Opaque cursor for the next page, or null when no further pages exist (including search). */
  readonly nextCursor: string | null;
}

interface ClawHubListItem {
  readonly slug: string;
  readonly ownerHandle?: string;
  readonly displayName?: string;
  readonly summary?: string;
  readonly description?: string;
  readonly topics?: unknown;
  readonly categories?: unknown;
  readonly stats?: { readonly downloads?: number };
  readonly latestVersion?: { readonly version?: string; readonly license?: string };
}

interface ClawHubSearchResult {
  readonly slug: string;
  readonly ownerHandle?: string;
  readonly displayName?: string;
  readonly summary?: string;
  readonly version?: string;
  readonly downloads?: number;
  readonly categories?: unknown;
  readonly metadata?: {
    readonly skill?: { readonly topics?: unknown };
  };
}

interface ClawHubDetailResponse {
  readonly skill?: ClawHubListItem;
  readonly latestVersion?: { readonly version?: string; readonly license?: string };
}

interface ClawHubRawFile {
  readonly path: string;
  readonly size: number;
  readonly sha256?: string;
}

interface ClawHubVersionDetailResponse {
  readonly version?: {
    readonly version?: string;
    readonly license?: string;
    readonly files?: ClawHubRawFile[];
    readonly security?: { readonly status?: string };
  };
}

function slugFromPath(url: URL): string | undefined {
  const match = /\/api\/v1\/skills\/([^/]+)/.exec(url.pathname);
  return match?.[1] ? decodeURIComponent(match[1]) : undefined;
}

function stripFrontmatter(raw: string): string {
  if (!raw.startsWith('---')) return raw;
  const end = raw.indexOf('\n---', 3);
  if (end < 0) return raw;
  return raw.slice(end + 4).trim();
}

function collectStringTags(...lists: readonly unknown[]): string[] {
  const tags: string[] = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (typeof entry === 'string' && entry.length > 0 && !tags.includes(entry)) {
        tags.push(entry);
      }
    }
  }
  return tags;
}

function normalizeClawHubItem(item: ClawHubListItem): ClawHubSkill {
  return {
    id: marketSkillId('clawhub', item.slug),
    source: 'clawhub',
    slug: item.slug,
    name: item.displayName || item.slug,
    summary: item.summary || '',
    ...(item.latestVersion?.version ? { version: item.latestVersion.version } : {}),
    downloads: item.stats?.downloads ?? 0,
    tags: collectStringTags(item.topics, item.categories),
    ...(item.ownerHandle ? { ownerHandle: item.ownerHandle } : {}),
  };
}

function normalizeClawHubSearchResult(result: ClawHubSearchResult): ClawHubSkill {
  return {
    id: marketSkillId('clawhub', result.slug),
    source: 'clawhub',
    slug: result.slug,
    name: result.displayName || result.slug,
    summary: result.summary || '',
    ...(result.version ? { version: result.version } : {}),
    downloads: result.downloads ?? 0,
    tags: collectStringTags(result.metadata?.skill?.topics, result.categories),
    ...(result.ownerHandle ? { ownerHandle: result.ownerHandle } : {}),
  };
}

function mapRawFiles(rawFiles: readonly ClawHubRawFile[]): MarketSkillFile[] {
  return rawFiles.map((file) => ({
    path: file.path,
    sizeBytes: file.size,
    ...(file.sha256 ? { sha256: file.sha256 } : {}),
    tooBig: file.size > MARKET_LIMITS.maxFileSizeBytes,
  }));
}

/**
 * Pure HTTP protocol client for ClawHub with instance-scoped ownerHandle disambiguation;
 * performs no disk writes or local skill management.
 */
export class ClawHubClient {
  private readonly baseUrl: string;
  /**
   * Maps slug -> ownerHandle learned from list/search cards or HTTP 409 AMBIGUOUS_SKILL_SLUG responses.
   * Appending `?owner=` prevents repeated 409 round-trips when inspecting or downloading popular slugs.
   */
  private readonly ownerBySlug = new Map<string, string>();

  constructor(baseUrl = CLAWHUB_BASE_URL) {
    this.baseUrl = baseUrl;
  }

  /** Fetches either a cursor-paginated ClawHub list or an unpaginated keyword search. */
  async list(request: ClawHubListRequest): Promise<ClawHubListResult> {
    const limit = Math.max(1, Math.trunc(request.limit) || 1);
    const query = request.query?.trim();
    if (query) {
      return this.search(query, limit);
    }

    const url = new URL('/api/v1/skills', this.baseUrl);
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('sort', 'downloads');
    if (request.cursor) {
      url.searchParams.set('cursor', request.cursor);
    }

    const data = await fetchMarketJson<{
      readonly items?: ClawHubListItem[];
      readonly nextCursor?: string | null;
    }>('clawhub', url.toString());

    if (!Array.isArray(data.items)) {
      throw new SkillError('skill/market_bad_response', 'clawhub list response is missing items', {
        marketSource: 'clawhub',
      });
    }

    const items = data.items
      .filter((item) => Boolean(item?.slug))
      .map((item) => {
        if (item.ownerHandle) {
          this.ownerBySlug.set(item.slug, item.ownerHandle);
        }
        return normalizeClawHubItem(item);
      });

    return {
      source: 'clawhub',
      items,
      nextCursor: data.nextCursor ?? null,
    };
  }

  /** Fetches full detail metadata, license, security scan status, and version file manifest for one slug. */
  async getDetail(slug: string): Promise<ClawHubSkillDetail> {
    const data = await this.fetchClawHubJson<ClawHubDetailResponse>(
      new URL(`/api/v1/skills/${encodeURIComponent(slug)}`, this.baseUrl),
    );
    if (!data.skill?.slug) {
      throw new SkillError('skill/market_bad_response', 'clawhub detail response is missing skill', {
        marketSource: 'clawhub',
      });
    }
    if (data.skill.ownerHandle) {
      this.ownerBySlug.set(data.skill.slug, data.skill.ownerHandle);
    }

    const version = data.latestVersion?.version || data.skill.latestVersion?.version;
    let files: MarketSkillFile[] = [];
    let license = data.latestVersion?.license || data.skill.latestVersion?.license;
    let securityNote: string | undefined;

    if (version) {
      try {
        const versionDetail = await this.fetchClawHubJson<ClawHubVersionDetailResponse>(
          new URL(
            `/api/v1/skills/${encodeURIComponent(slug)}/versions/${encodeURIComponent(version)}`,
            this.baseUrl,
          ),
        );
        files = mapRawFiles(versionDetail.version?.files ?? []);
        license = versionDetail.version?.license || license;
        const scanStatus = versionDetail.version?.security?.status;
        if (scanStatus) {
          securityNote = `ClawHub scan: ${scanStatus}`;
        }
      } catch {
        // Version details are best-effort for detail views; installation fetches files again and fails closed.
      }
    }

    const base = normalizeClawHubItem(data.skill);
    return {
      ...base,
      ...(version ? { version } : {}),
      description: stripFrontmatter(data.skill.description || ''),
      ...(license ? { license } : {}),
      ...(securityNote ? { securityNote } : {}),
      files,
      totalSizeBytes: files.reduce((sum, file) => sum + (file.sizeBytes || 0), 0),
    };
  }

  /** Lists files for the given ClawHub slug (resolving the latest version when version is omitted). */
  async listFiles(slug: string, version?: string, signal?: AbortSignal): Promise<MarketSkillFile[]> {
    let resolvedVersion = version;
    if (!resolvedVersion) {
      const data = await this.fetchClawHubJson<ClawHubDetailResponse>(
        new URL(`/api/v1/skills/${encodeURIComponent(slug)}`, this.baseUrl),
        signal,
      );
      if (data.skill?.ownerHandle) {
        this.ownerBySlug.set(data.skill.slug, data.skill.ownerHandle);
      }
      resolvedVersion = data.latestVersion?.version || data.skill?.latestVersion?.version;
    }
    if (!resolvedVersion) return [];

    const versionDetail = await this.fetchClawHubJson<ClawHubVersionDetailResponse>(
      new URL(
        `/api/v1/skills/${encodeURIComponent(slug)}/versions/${encodeURIComponent(resolvedVersion)}`,
        this.baseUrl,
      ),
      signal,
    );
    return mapRawFiles(versionDetail.version?.files ?? []);
  }

  /** Downloads a single file from ClawHub while enforcing the per-file streaming size limit. */
  async fetchFile(
    slug: string,
    filePath: string,
    signal?: AbortSignal,
  ): Promise<{ content: string; sizeBytes: number }> {
    const url = new URL(`/api/v1/skills/${encodeURIComponent(slug)}/file`, this.baseUrl);
    url.searchParams.set('path', filePath);
    const response = await this.fetchClawHub(url, signal);
    if (!response.ok) {
      throw new SkillError(
        response.status === 404 ? 'skill/market_bad_response' : 'skill/market_upstream_error',
        `clawhub failed to fetch file "${filePath}" (HTTP ${response.status})`,
        { marketSource: 'clawhub', skillPath: filePath },
      );
    }
    return readResponseTextWithLimit(
      'clawhub',
      response,
      MARKET_LIMITS.maxFileSizeBytes,
      `file ${filePath}`,
      signal,
    );
  }

  private async search(query: string, limit: number): Promise<ClawHubListResult> {
    const url = new URL('/api/v1/search', this.baseUrl);
    url.searchParams.set('q', query);
    const data = await fetchMarketJson<{ readonly results?: ClawHubSearchResult[] }>(
      'clawhub',
      url.toString(),
    );
    if (!Array.isArray(data.results)) {
      throw new SkillError('skill/market_bad_response', 'clawhub search response is missing results', {
        marketSource: 'clawhub',
      });
    }

    // ClawHub search does not support pagination cursors; cap to limit and return nextCursor: null.
    const items = data.results
      .filter((result) => Boolean(result?.slug))
      .slice(0, limit)
      .map((result) => {
        if (result.ownerHandle) {
          this.ownerBySlug.set(result.slug, result.ownerHandle);
        }
        return normalizeClawHubSearchResult(result);
      });

    return {
      source: 'clawhub',
      items,
      nextCursor: null,
    };
  }

  private async fetchClawHub(url: URL, signal?: AbortSignal): Promise<Response> {
    const slug = slugFromPath(url);
    const cachedOwner = slug ? this.ownerBySlug.get(slug) : undefined;
    if (cachedOwner && !url.searchParams.has('owner')) {
      url.searchParams.set('owner', cachedOwner);
    }

    const response = await fetchMarket('clawhub', url.toString(), signal);
    if (response.status !== 409) return response;

    const body = (await response.json().catch(() => null)) as
      | { readonly code?: string; readonly matches?: Array<{ readonly ownerHandle?: string }> }
      | null;
    const resolvedOwner =
      body?.code === 'AMBIGUOUS_SKILL_SLUG' ? body.matches?.[0]?.ownerHandle : undefined;
    if (!resolvedOwner || !slug) {
      throw new SkillError(
        'skill/market_upstream_error',
        `clawhub returned HTTP 409: ${url.pathname}`,
        { marketSource: 'clawhub' },
      );
    }

    this.ownerBySlug.set(slug, resolvedOwner);
    url.searchParams.set('owner', resolvedOwner);
    return fetchMarket('clawhub', url.toString(), signal);
  }

  private async fetchClawHubJson<T>(url: URL, signal?: AbortSignal): Promise<T> {
    const response = await this.fetchClawHub(url, signal);
    if (!response.ok) {
      throw new SkillError(
        response.status === 404 ? 'skill/market_bad_response' : 'skill/market_upstream_error',
        `clawhub returned HTTP ${response.status}: ${url.pathname}`,
        { marketSource: 'clawhub' },
      );
    }
    const rawText = await response.text();
    try {
      return JSON.parse(rawText) as T;
    } catch (error) {
      throw new SkillError('skill/market_bad_response', 'clawhub returned invalid JSON', {
        cause: error,
        marketSource: 'clawhub',
      });
    }
  }
}
