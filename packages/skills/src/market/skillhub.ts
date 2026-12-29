import { SkillError } from '../errors.js';
import { SKILL_FILENAME } from '../files/paths.js';
import { fetchMarket, fetchMarketJson, readResponseTextWithLimit } from './http.js';
import {
  MARKET_LIMITS,
  marketSkillId,
  type MarketSkillBase,
  type MarketSkillDetailBase,
  type MarketSkillFile,
} from './types.js';

export const SKILLHUB_BASE_URL = 'https://api.skillhub.cn';

/** SkillHub list card returned by SkillHubClient.list(). */
export interface SkillHubSkill extends MarketSkillBase {
  readonly source: 'skillhub';
  readonly iconUrl?: string;
  readonly verified?: boolean;
}

/** Full SkillHub skill detail returned by SkillHubClient.getDetail(). */
export interface SkillHubSkillDetail extends SkillHubSkill, MarketSkillDetailBase {}

/** Page-number list or keyword search request for SkillHub. */
export interface SkillHubListRequest {
  readonly source: 'skillhub';
  readonly query?: string;
  /** 1-based page number sent directly to SkillHub's page parameter. */
  readonly page: number;
  readonly pageSize: number;
}

/** Page-number list result returned by SkillHub. */
export interface SkillHubListResult {
  readonly source: 'skillhub';
  readonly items: readonly SkillHubSkill[];
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
}

interface SkillHubListItem {
  readonly slug: string;
  readonly name?: string;
  readonly displayName?: string;
  readonly summary?: string;
  readonly summary_zh?: string;
  readonly description?: string;
  readonly description_zh?: string;
  readonly subCategories?: Array<{ readonly key?: string; readonly name?: string }>;
  readonly downloads?: number;
  readonly version?: string;
  readonly iconUrl?: string | null;
  readonly verified?: boolean;
}

interface SkillHubEnvelope<T> {
  readonly code: number;
  readonly data: T;
  readonly message?: string;
}

interface SkillHubSecurityReport {
  readonly status?: string;
  readonly statusText?: string;
}

interface SkillHubDetailResponse {
  readonly skill?: SkillHubListItem & { readonly stats?: { readonly downloads?: number } };
  readonly latestVersion?: { readonly version?: string };
  readonly securityReports?: Record<string, SkillHubSecurityReport | undefined>;
}

interface SkillHubRawFile {
  readonly path: string;
  readonly size: number;
  readonly sha256?: string;
}

function normalizeSkillHubItem(item: SkillHubListItem): SkillHubSkill {
  const tags: string[] = [];
  for (const sub of item.subCategories ?? []) {
    if (sub?.name && !tags.includes(sub.name)) {
      tags.push(sub.name);
    }
  }
  return {
    id: marketSkillId('skillhub', item.slug),
    source: 'skillhub',
    slug: item.slug,
    name: item.name || item.displayName || item.slug,
    summary: item.description_zh || item.description || item.summary_zh || item.summary || '',
    ...(item.version ? { version: item.version } : {}),
    downloads: item.downloads ?? 0,
    tags,
    ...(item.iconUrl ? { iconUrl: item.iconUrl } : {}),
    ...(item.verified === true ? { verified: true } : {}),
  };
}

function formatSecurityNote(
  reports: Record<string, SkillHubSecurityReport | undefined> | undefined,
  verified: boolean | undefined,
): string | undefined {
  if (reports) {
    const parts: string[] = [];
    for (const [scanner, report] of Object.entries(reports)) {
      const label = report?.statusText || report?.status;
      if (label) {
        parts.push(`${scanner}: ${label}`);
      }
    }
    if (parts.length > 0) {
      return `SkillHub (${parts.join(', ')})`;
    }
  }
  return verified ? 'SkillHub: verified publisher' : undefined;
}

/** Pure HTTP protocol client for SkillHub; performs no disk writes or local skill management. */
export class SkillHubClient {
  private readonly baseUrl: string;

  constructor(baseUrl = SKILLHUB_BASE_URL) {
    this.baseUrl = baseUrl;
  }

  /** Fetches one page of SkillHub skills with optional keyword filtering. */
  async list(request: SkillHubListRequest): Promise<SkillHubListResult> {
    const page = Math.max(1, Math.trunc(request.page) || 1);
    const pageSize = Math.max(1, Math.trunc(request.pageSize) || 1);
    const url = new URL('/api/skills', this.baseUrl);
    url.searchParams.set('page', String(page));
    url.searchParams.set('pageSize', String(pageSize));
    const keyword = request.query?.trim();
    if (keyword) {
      url.searchParams.set('keyword', keyword);
    }

    const envelope = await fetchMarketJson<
      SkillHubEnvelope<{ readonly skills?: SkillHubListItem[]; readonly total?: number }>
    >('skillhub', url.toString());

    if (envelope.code !== 0 || !Array.isArray(envelope.data?.skills)) {
      throw new SkillError(
        'skill/market_bad_response',
        `skillhub returned code=${envelope.code}: ${envelope.message || 'invalid payload'}`,
        { marketSource: 'skillhub' },
      );
    }

    const items = envelope.data.skills
      .filter((item) => Boolean(item?.slug))
      .map(normalizeSkillHubItem);

    return {
      source: 'skillhub',
      items,
      page,
      pageSize,
      total: envelope.data.total ?? 0,
    };
  }

  /** Fetches full detail metadata, security report summary, file manifest, and SKILL.md body for one slug. */
  async getDetail(slug: string): Promise<SkillHubSkillDetail> {
    const url = new URL(`/api/v1/skills/${encodeURIComponent(slug)}`, this.baseUrl);
    const data = await fetchMarketJson<SkillHubDetailResponse>('skillhub', url.toString());
    if (!data.skill?.slug) {
      throw new SkillError('skill/market_bad_response', 'skillhub detail response is missing skill', {
        marketSource: 'skillhub',
      });
    }

    const base = normalizeSkillHubItem(data.skill);
    const downloads = data.skill.stats?.downloads ?? base.downloads;
    const version = data.latestVersion?.version || base.version;
    const securityNote = formatSecurityNote(data.securityReports, base.verified);

    let files: MarketSkillFile[] = [];
    try {
      files = await this.listFiles(slug);
    } catch {
      // File listing is best-effort for detail views; installation fetches a fresh list and fails closed.
    }

    // SkillHub detail responses omit full SKILL.md markdown, so fetch it separately for the detail page.
    let description = base.summary;
    if (files.some((file) => file.path === SKILL_FILENAME)) {
      try {
        description = (await this.fetchFile(slug, SKILL_FILENAME)).content;
      } catch {
        description = base.summary;
      }
    }

    return {
      ...base,
      downloads,
      ...(version ? { version } : {}),
      description,
      files,
      totalSizeBytes: files.reduce((sum, file) => sum + (file.sizeBytes || 0), 0),
      ...(securityNote ? { securityNote } : {}),
    };
  }

  /** Lists all files declared for a SkillHub skill slug. */
  async listFiles(slug: string, signal?: AbortSignal): Promise<MarketSkillFile[]> {
    const url = new URL(`/api/v1/skills/${encodeURIComponent(slug)}/files`, this.baseUrl);
    const data = await fetchMarketJson<{ readonly files?: SkillHubRawFile[] }>(
      'skillhub',
      url.toString(),
      signal,
    );
    if (!Array.isArray(data.files)) {
      throw new SkillError('skill/market_bad_response', 'skillhub file list is missing files array', {
        marketSource: 'skillhub',
      });
    }
    return data.files.map((file) => ({
      path: file.path,
      sizeBytes: file.size,
      ...(file.sha256 ? { sha256: file.sha256 } : {}),
      tooBig: file.size > MARKET_LIMITS.maxFileSizeBytes,
    }));
  }

  /** Downloads a single file from SkillHub while enforcing the per-file streaming size limit. */
  async fetchFile(
    slug: string,
    filePath: string,
    signal?: AbortSignal,
  ): Promise<{ content: string; sizeBytes: number }> {
    const url = new URL(`/api/v1/skills/${encodeURIComponent(slug)}/file`, this.baseUrl);
    url.searchParams.set('path', filePath);
    const response = await fetchMarket('skillhub', url.toString(), signal);
    if (!response.ok) {
      throw new SkillError(
        response.status === 404 ? 'skill/market_bad_response' : 'skill/market_upstream_error',
        `skillhub failed to fetch file "${filePath}" (HTTP ${response.status})`,
        { marketSource: 'skillhub', skillPath: filePath },
      );
    }
    return readResponseTextWithLimit(
      'skillhub',
      response,
      MARKET_LIMITS.maxFileSizeBytes,
      `file ${filePath}`,
      signal,
    );
  }
}
