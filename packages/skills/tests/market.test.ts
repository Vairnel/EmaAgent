import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Database, SkillsRepo } from '@ema-agent/storage';
import {
  ClawHubClient,
  isSkillError,
  MARKET_LIMITS,
  marketSkillId,
  SkillHubClient,
  SkillMarketService,
  SkillService,
  type ClawHubSkill,
  type ClawHubSkillDetail,
  type MarketSkillFile,
  type SkillEvent,
  type SkillHubSkill,
  type SkillHubSkillDetail,
} from '../src/index.js';

const tempRoots: string[] = [];
const openDatabases: Database[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function openProfileDb(): Database {
  const db = new Database({ kind: 'profile', memory: true });
  openDatabases.push(db);
  db.migrate();
  return db;
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function makeSkillHubCard(slug: string, overrides: Partial<SkillHubSkill> = {}): SkillHubSkill {
  return {
    id: marketSkillId('skillhub', slug),
    source: 'skillhub',
    slug,
    name: slug,
    summary: `Summary for ${slug}`,
    downloads: 100,
    tags: ['dev'],
    ...overrides,
  };
}

function makeClawHubCard(slug: string, overrides: Partial<ClawHubSkill> = {}): ClawHubSkill {
  return {
    id: marketSkillId('clawhub', slug),
    source: 'clawhub',
    slug,
    name: slug,
    summary: `Summary for ${slug}`,
    downloads: 200,
    tags: ['tools'],
    ownerHandle: 'demo-owner',
    ...overrides,
  };
}

function makeFakeSkillHub(
  overrides: Partial<Pick<SkillHubClient, 'list' | 'getDetail' | 'listFiles' | 'fetchFile'>> = {},
): Pick<SkillHubClient, 'list' | 'getDetail' | 'listFiles' | 'fetchFile'> {
  return {
    list: async (request) => ({
      source: 'skillhub',
      items: [],
      page: request.page,
      pageSize: request.pageSize,
      total: 0,
    }),
    getDetail: async (slug): Promise<SkillHubSkillDetail> => ({
      ...makeSkillHubCard(slug),
      description: `Docs for ${slug}`,
      files: [{ path: 'SKILL.md', sizeBytes: 42, tooBig: false }],
      totalSizeBytes: 42,
    }),
    listFiles: async () => [{ path: 'SKILL.md', sizeBytes: 42, tooBig: false }],
    fetchFile: async () => ({
      content: '---\nname: sample\ndescription: sample skill\n---\nBody',
      sizeBytes: 51,
    }),
    ...overrides,
  };
}

function makeFakeClawHub(
  overrides: Partial<Pick<ClawHubClient, 'list' | 'getDetail' | 'listFiles' | 'fetchFile'>> = {},
): Pick<ClawHubClient, 'list' | 'getDetail' | 'listFiles' | 'fetchFile'> {
  return {
    list: async () => ({
      source: 'clawhub',
      items: [],
      nextCursor: null,
    }),
    getDetail: async (slug): Promise<ClawHubSkillDetail> => ({
      ...makeClawHubCard(slug),
      description: `Docs for ${slug}`,
      license: 'MIT',
      files: [{ path: 'SKILL.md', sizeBytes: 42, tooBig: false }],
      totalSizeBytes: 42,
    }),
    listFiles: async () => [{ path: 'SKILL.md', sizeBytes: 42, tooBig: false }],
    fetchFile: async () => ({
      content: '---\nname: sample\ndescription: sample skill\n---\nBody',
      sizeBytes: 51,
    }),
    ...overrides,
  };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  while (openDatabases.length > 0) {
    openDatabases.pop()!.close();
  }
  while (tempRoots.length > 0) {
    await rm(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe('SkillHubClient and ClawHubClient protocol behavior', () => {
  it('parses SkillHub page pagination, subCategories tags, and securityReports', async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/skills') {
        expect(url.searchParams.get('page')).toBe('2');
        expect(url.searchParams.get('pageSize')).toBe('12');
        expect(url.searchParams.get('keyword')).toBe('git');
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              total: 30,
              skills: [
                {
                  slug: 'git-helper',
                  name: 'Git Helper',
                  description_zh: 'Git 助手',
                  downloads: 420,
                  version: '1.0.0',
                  verified: true,
                  iconUrl: 'https://example.com/git.png',
                  subCategories: [{ key: 'dev', name: 'DevTools' }],
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.pathname === '/api/v1/skills/git-helper') {
        return new Response(
          JSON.stringify({
            skill: { slug: 'git-helper', name: 'Git Helper', verified: true, stats: { downloads: 450 } },
            latestVersion: { version: '1.1.0' },
            securityReports: {
              keen: { status: 'safe', statusText: 'Safe' },
              sanbu: { status: 'safe', statusText: 'Clean' },
            },
          }),
          { status: 200 },
        );
      }
      if (url.pathname === '/api/v1/skills/git-helper/files') {
        return new Response(JSON.stringify({ files: [{ path: 'SKILL.md', size: 20 }] }), { status: 200 });
      }
      if (url.pathname === '/api/v1/skills/git-helper/file') {
        return new Response('# Git Helper Docs', { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new SkillHubClient();
    const page = await client.list({ source: 'skillhub', query: 'git', page: 2, pageSize: 12 });
    expect(page).toMatchObject({ source: 'skillhub', page: 2, pageSize: 12, total: 30 });
    expect(page.items[0]).toMatchObject({
      slug: 'git-helper',
      verified: true,
      iconUrl: 'https://example.com/git.png',
      tags: ['DevTools'],
    });

    const detail = await client.getDetail('git-helper');
    expect(detail.version).toBe('1.1.0');
    expect(detail.downloads).toBe(450);
    expect(detail.description).toBe('# Git Helper Docs');
    expect(detail.securityNote).toBe('SkillHub (keen: Safe, sanbu: Clean)');
  });

  it('records ClawHub ownerHandle from search/list to avoid 409s and falls back on cold 409', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      requestedUrls.push(url.toString());

      if (url.pathname === '/api/v1/search') {
        return new Response(
          JSON.stringify({
            results: [
              {
                slug: 'known-slug',
                ownerHandle: 'alice',
                displayName: 'Known Skill',
                summary: 'Found via search',
                downloads: 99,
                categories: ['coding'],
                metadata: { skill: { topics: ['agents', 'coding'] } },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.pathname === '/api/v1/skills/known-slug') {
        expect(url.searchParams.get('owner')).toBe('alice');
        return new Response(
          JSON.stringify({
            skill: { slug: 'known-slug', ownerHandle: 'alice', description: '---\nname: x\n---\nBody' },
            latestVersion: { version: '2.0.0', license: 'Apache-2.0' },
          }),
          { status: 200 },
        );
      }
      if (url.pathname === '/api/v1/skills/known-slug/versions/2.0.0') {
        return new Response(
          JSON.stringify({
            version: {
              version: '2.0.0',
              license: 'Apache-2.0',
              files: [{ path: 'SKILL.md', size: 12 }],
              security: { status: 'clean' },
            },
          }),
          { status: 200 },
        );
      }
      if (url.pathname === '/api/v1/skills/ambiguous-slug') {
        if (!url.searchParams.get('owner')) {
          return new Response(
            JSON.stringify({ code: 'AMBIGUOUS_SKILL_SLUG', matches: [{ ownerHandle: 'bob' }] }),
            { status: 409 },
          );
        }
        return new Response(
          JSON.stringify({
            skill: { slug: 'ambiguous-slug', ownerHandle: 'bob', description: 'Resolved' },
          }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new ClawHubClient();
    const searched = await client.list({ source: 'clawhub', query: 'known', limit: 10 });
    expect(searched.nextCursor).toBeNull();
    expect(searched.items[0]).toMatchObject({
      slug: 'known-slug',
      ownerHandle: 'alice',
      tags: ['agents', 'coding'],
    });

    const detail = await client.getDetail('known-slug');
    expect(detail.license).toBe('Apache-2.0');
    expect(detail.securityNote).toBe('ClawHub scan: clean');
    expect(detail.description).toBe('Body');

    const coldDetail = await client.getDetail('ambiguous-slug');
    expect(coldDetail.ownerHandle).toBe('bob');
    expect(requestedUrls.some((entry) => entry.includes('ambiguous-slug?owner=bob'))).toBe(true);
  });
});

describe('SkillService market orchestration and SkillMarketService install safety', () => {
  it('dispatches per-source list/detail/preview, installs via os.tmpdir()+rename into disk+SQLite+memory, and enforces safe uninstalls', async () => {
    const db = openProfileDb();
    const skillsRoot = await makeTempDir('ema-market-orch-');

    // Pre-existing manually placed skill must never be overwritten or uninstalled by market calls.
    await mkdir(join(skillsRoot, 'manual-skill'), { recursive: true });
    await writeFile(
      join(skillsRoot, 'manual-skill', 'SKILL.md'),
      '---\nname: manual-skill\ndescription: user written\n---\n',
      'utf8',
    );

    const skillMd = '---\nname: demo-skill\nversion: 1.0.0\ndescription: Demo from ClawHub\n---\nHi';
    const oversizedPreview = 'x'.repeat(MARKET_LIMITS.previewMaxBytes + 64);
    const files: MarketSkillFile[] = [
      {
        path: 'SKILL.md',
        sizeBytes: Buffer.byteLength(skillMd, 'utf8'),
        sha256: sha256(skillMd),
        tooBig: false,
      },
      {
        path: 'references/guide.md',
        sizeBytes: 5,
        sha256: sha256('guide'),
        tooBig: false,
      },
    ];
    const fileMap: Record<string, string> = {
      'SKILL.md': skillMd,
      'references/guide.md': 'guide',
      'big.txt': oversizedPreview,
    };

    const market = new SkillMarketService({
      skillsRoot,
      skillhub: makeFakeSkillHub({
        list: async (request) => ({
          source: 'skillhub',
          items: [makeSkillHubCard('native-tool', { verified: true })],
          page: request.page,
          pageSize: request.pageSize,
          total: 1,
        }),
      }),
      clawhub: makeFakeClawHub({
        list: async () => ({
          source: 'clawhub',
          items: [makeClawHubCard('demo-skill')],
          nextCursor: 'cursor-2',
        }),
        listFiles: async () => files,
        fetchFile: async (_slug, filePath) => {
          const content = fileMap[filePath]!;
          return { content, sizeBytes: Buffer.byteLength(content, 'utf8') };
        },
      }),
    });

    const events: SkillEvent[] = [];
    const skills = new SkillService(db, {
      skillsRoot,
      market,
      emit: (event) => events.push(event),
    });
    await skills.refreshLocal();
    events.length = 0;

    const hubPage = await skills.listMarketSkills({ source: 'skillhub', page: 1, pageSize: 20 });
    expect(hubPage.source).toBe('skillhub');
    if (hubPage.source === 'skillhub') {
      expect(hubPage.total).toBe(1);
      expect(hubPage.items[0]?.verified).toBe(true);
    }

    const clawPage = await skills.listMarketSkills({ source: 'clawhub', limit: 20 });
    expect(clawPage.source).toBe('clawhub');
    if (clawPage.source === 'clawhub') {
      expect(clawPage.nextCursor).toBe('cursor-2');
      expect(clawPage.items[0]?.ownerHandle).toBe('demo-owner');
    }

    const preview = await skills.getMarketFilePreview('clawhub', 'demo-skill', 'big.txt');
    expect(preview.truncated).toBe(true);
    expect(Buffer.byteLength(preview.content, 'utf8')).toBe(MARKET_LIMITS.previewMaxBytes);

    // Installing over an existing manual directory refuses without overwriting.
    await expect(skills.installMarketSkill('clawhub', 'manual-skill')).rejects.toSatisfy(
      (error: unknown) => isSkillError(error) && error.code === 'skill/market_already_installed',
    );

    const installed = await skills.installMarketSkill('clawhub', 'demo-skill');
    expect(installed.dirName).toBe('demo-skill');
    expect(installed.version).toBe('1.0.0');
    expect(installed.enabled).toBe(true);
    expect(installed.marketSource).toBe('clawhub');
    expect(new SkillsRepo(db).get('demo-skill')?.marketSource).toBe('clawhub');
    expect(events).toEqual([{ type: 'skill_installed', skill: installed }]);

    // No extra staging or dotfiles exist inside skillsRoot after rename.
    expect((await readdir(skillsRoot)).sort()).toEqual(['demo-skill', 'manual-skill']);
    expect((await readdir(join(skillsRoot, 'demo-skill'))).sort()).toEqual(['SKILL.md', 'references']);
    expect((await skills.list()).map((skill) => skill.name).sort()).toEqual(['demo-skill', 'manual-skill']);

    // Cancelling an already-committed/finished install returns false and leaves the skill untouched.
    expect(skills.cancelMarketSkillInstall('clawhub', 'demo-skill')).toBe(false);

    // Re-installing the same folder fails cleanly with skill/market_already_installed.
    await expect(skills.installMarketSkill('clawhub', 'demo-skill')).rejects.toSatisfy(
      (error: unknown) => isSkillError(error) && error.code === 'skill/market_already_installed',
    );

    // Once installed onto disk, deleting goes through the unified SkillService.delete(skill.path).
    events.length = 0;
    await skills.delete(installed.path);
    expect(new SkillsRepo(db).get('demo-skill')).toBeUndefined();
    expect((await skills.list()).map((skill) => skill.name)).toEqual(['manual-skill']);
    expect(events).toEqual([
      { type: 'skill_deleted', path: installed.path, dirName: 'demo-skill' },
    ]);
  });

  it('rejects checksum mismatches, traversal paths, invalid frontmatter, and duplicate installs cleanly', async () => {
    const skillsRoot = await makeTempDir('ema-market-safety-');
    let releaseSlowFetch!: () => void;
    const slowFetchGate = new Promise<void>((resolve) => {
      releaseSlowFetch = resolve;
    });

    const market = new SkillMarketService({
      skillsRoot,
      skillhub: makeFakeSkillHub(),
      clawhub: makeFakeClawHub({
        listFiles: async (slug) => {
          if (slug === 'bad-hash') {
            return [{ path: 'SKILL.md', sizeBytes: 40, sha256: '0'.repeat(64), tooBig: false }];
          }
          if (slug === 'bad-path') {
            return [
              { path: 'SKILL.md', sizeBytes: 40, tooBig: false },
              { path: '../escape.txt', sizeBytes: 5, tooBig: false },
            ];
          }
          return [{ path: 'SKILL.md', sizeBytes: 40, tooBig: false }];
        },
        fetchFile: async (slug) => {
          if (slug === 'bad-frontmatter') {
            return { content: 'not valid frontmatter', sizeBytes: 21 };
          }
          if (slug === 'slow-skill') {
            await slowFetchGate;
          }
          const content = '---\nname: ok-skill\ndescription: ok\n---\n';
          return { content, sizeBytes: Buffer.byteLength(content, 'utf8') };
        },
      }),
    });

    await expect(market.install('clawhub', 'bad-hash')).rejects.toSatisfy(
      (error: unknown) => isSkillError(error) && error.code === 'skill/market_checksum_mismatch',
    );
    await expect(market.install('clawhub', 'bad-path')).rejects.toSatisfy(
      (error: unknown) => isSkillError(error) && error.code === 'skill/market_not_installable',
    );
    await expect(market.install('clawhub', 'bad-frontmatter')).rejects.toSatisfy(
      (error: unknown) => isSkillError(error) && error.code === 'skill/invalid_frontmatter',
    );

    // Same source:slug and cross-market same dirName both fail fast while an install is active.
    const firstInstall = market.install('clawhub', 'slow-skill');
    await Promise.resolve();
    await expect(market.install('clawhub', 'slow-skill')).rejects.toSatisfy(
      (error: unknown) => isSkillError(error) && error.code === 'skill/market_install_in_progress',
    );
    await expect(market.install('skillhub', 'slow-skill')).rejects.toSatisfy(
      (error: unknown) => isSkillError(error) && error.code === 'skill/market_install_in_progress',
    );
    releaseSlowFetch();
    await firstInstall;
    expect(await readdir(skillsRoot)).toEqual(['slow-skill']);
  });

  it('bounds file download concurrency to 6 per skill and global skill installs to 3 at a time', async () => {
    const fileRoot = await makeTempDir('ema-market-files-');

    // Verify per-skill file download concurrency <= 6 across 12 files.
    let activeFileDownloads = 0;
    let maxFileDownloads = 0;
    const twelveFiles: MarketSkillFile[] = [
      { path: 'SKILL.md', sizeBytes: 40, tooBig: false },
      ...Array.from({ length: 11 }, (_, index) => ({
        path: `docs/file-${index}.md`,
        sizeBytes: 10,
        tooBig: false,
      })),
    ];

    const fileMarket = new SkillMarketService({
      skillsRoot: fileRoot,
      skillhub: makeFakeSkillHub({
        listFiles: async () => twelveFiles,
        fetchFile: async (_slug, filePath) => {
          activeFileDownloads += 1;
          maxFileDownloads = Math.max(maxFileDownloads, activeFileDownloads);
          await new Promise((resolve) => setTimeout(resolve, 10));
          activeFileDownloads -= 1;
          if (filePath === 'SKILL.md') {
            const content = '---\nname: multi-file\ndescription: many files\n---\n';
            return { content, sizeBytes: Buffer.byteLength(content, 'utf8') };
          }
          return { content: 'doc body', sizeBytes: 8 };
        },
      }),
      clawhub: makeFakeClawHub(),
    });

    await fileMarket.install('skillhub', 'multi-file');
    expect(maxFileDownloads).toBeGreaterThan(1);
    expect(maxFileDownloads).toBeLessThanOrEqual(6);

    // Verify global skill install concurrency <= 3 across 5 concurrent install calls.
    let activeSkillInstalls = 0;
    let maxSkillInstalls = 0;
    const queueRoot = await makeTempDir('ema-market-queue-');
    const queueMarket = new SkillMarketService({
      skillsRoot: queueRoot,
      skillhub: makeFakeSkillHub(),
      clawhub: makeFakeClawHub({
        listFiles: async () => [{ path: 'SKILL.md', sizeBytes: 40, tooBig: false }],
        fetchFile: async (slug) => {
          activeSkillInstalls += 1;
          maxSkillInstalls = Math.max(maxSkillInstalls, activeSkillInstalls);
          await new Promise((resolve) => setTimeout(resolve, 15));
          activeSkillInstalls -= 1;
          const content = `---\nname: ${slug}\ndescription: queued\n---\n`;
          return { content, sizeBytes: Buffer.byteLength(content, 'utf8') };
        },
      }),
    });

    const slugs = ['skill-a', 'skill-b', 'skill-c', 'skill-d', 'skill-e'];
    const installed = await Promise.all(slugs.map((slug) => queueMarket.install('clawhub', slug)));
    expect(installed.map((skill) => skill.dirName).sort()).toEqual(slugs);
    expect(maxSkillInstalls).toBe(3);
  });

  it('cancels queued installs immediately and aborts running installs before rename without leaving target files', async () => {
    const db = openProfileDb();
    const skillsRoot = await makeTempDir('ema-market-cancel-');

    const gates = new Map<string, () => void>();
    const fetchedSlugs: string[] = [];
    const observedSignals = new Map<string, AbortSignal | undefined>();

    const market = new SkillMarketService({
      skillsRoot,
      skillhub: makeFakeSkillHub(),
      clawhub: makeFakeClawHub({
        listFiles: async (slug) => {
          fetchedSlugs.push(slug);
          return [{ path: 'SKILL.md', sizeBytes: 40, tooBig: false }];
        },
        fetchFile: async (slug, _filePath, signal) => {
          observedSignals.set(slug, signal);
          await new Promise<void>((resolve) => {
            gates.set(slug, resolve);
            signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          const content = `---\nname: ${slug}\ndescription: test\n---\n`;
          return { content, sizeBytes: Buffer.byteLength(content, 'utf8') };
        },
      }),
    });

    const events: SkillEvent[] = [];
    const skills = new SkillService(db, {
      skillsRoot,
      market,
      emit: (event) => events.push(event),
    });
    await skills.refreshLocal();
    events.length = 0;

    // Start 3 active installs to fill all 3 slots, plus 2 queued installs (skill-4 and skill-5).
    const p1 = skills.installMarketSkill('clawhub', 'skill-1');
    const p2 = skills.installMarketSkill('clawhub', 'skill-2');
    const p3 = skills.installMarketSkill('clawhub', 'skill-3');
    const p4 = skills.installMarketSkill('clawhub', 'skill-4');
    const p5 = skills.installMarketSkill('clawhub', 'skill-5');

    // Wait a tick so skill-1..3 enter fetchFile while skill-4..5 sit in waitingInstalls.
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Wrong source returns false and does not cancel skill-4.
    expect(skills.cancelMarketSkillInstall('skillhub', 'skill-4')).toBe(false);

    // Cancelling queued skill-4 rejects immediately without ever starting its download.
    expect(skills.cancelMarketSkillInstall('clawhub', 'skill-4')).toBe(true);
    await expect(p4).rejects.toSatisfy(
      (error: unknown) => isSkillError(error) && error.code === 'skill/market_install_cancelled',
    );
    expect(fetchedSlugs).not.toContain('skill-4');

    // Cancelling active skill-2 aborts its AbortSignal, cleans up, and frees a slot so skill-5 starts.
    expect(skills.cancelMarketSkillInstall('clawhub', 'skill-2')).toBe(true);
    expect(observedSignals.get('skill-2')?.aborted).toBe(true);
    await expect(p2).rejects.toSatisfy(
      (error: unknown) => isSkillError(error) && error.code === 'skill/market_install_cancelled',
    );

    // Wait briefly so skill-5 acquires the freed slot and enters fetchFile, then release remaining installs.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchedSlugs).toContain('skill-5');
    gates.get('skill-1')?.();
    gates.get('skill-3')?.();
    gates.get('skill-5')?.();

    const completed = await Promise.all([p1, p3, p5]);
    expect(completed.map((skill) => skill.dirName).sort()).toEqual(['skill-1', 'skill-3', 'skill-5']);
    expect((await readdir(skillsRoot)).sort()).toEqual(['skill-1', 'skill-3', 'skill-5']);
    expect((await skills.list()).map((skill) => skill.name).sort()).toEqual(['skill-1', 'skill-3', 'skill-5']);
    const repo = new SkillsRepo(db);
    expect(repo.get('skill-2')).toBeUndefined();
    expect(repo.get('skill-4')).toBeUndefined();
  });
});
