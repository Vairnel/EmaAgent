import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Database, SkillsRepo } from '@ema-agent/storage';
import {
  assertPortableRelativePath,
  isSkillError,
  parseSkillMarkdown,
  renderSkillListing,
  SKILL_FILE_PREVIEW_MAX_BYTES,
  SKILL_LISTING_BUDGET_BYTES,
  SkillService,
  type GlobalSkill,
  type SkillEvent,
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

async function writeSkill(
  skillDir: string,
  frontmatter: { name: string; version?: string; description?: string },
  body = 'Follow these steps.',
): Promise<string> {
  await mkdir(skillDir, { recursive: true });
  const lines = ['---', `name: ${frontmatter.name}`];
  if (frontmatter.version !== undefined) lines.push(`version: ${frontmatter.version}`);
  if (frontmatter.description !== undefined) lines.push(`description: ${frontmatter.description}`);
  lines.push('---', '', body);
  const filePath = join(skillDir, 'SKILL.md');
  await writeFile(filePath, lines.join('\n'), 'utf8');
  return filePath;
}

afterEach(async () => {
  while (openDatabases.length > 0) {
    openDatabases.pop()!.close();
  }
  while (tempRoots.length > 0) {
    await rm(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe('SkillService and local filesystem contracts', () => {
  it('scans global skills, repairs unquoted YAML colons, preserves disabled toggles across relocation, and prunes vanished dirs', async () => {
    const db = openProfileDb();
    const repo = new SkillsRepo(db);
    const rootA = await makeTempDir('ema-skills-root-a-');
    const events: SkillEvent[] = [];

    await writeSkill(join(rootA, 'aws-ecs'), {
      name: 'aws-ecs',
      version: '1.2.0',
      description: 'Build for AWS: ECS deployments',
    });
    await writeSkill(join(rootA, 'notes'), {
      name: 'notes',
      description: 'Quick note taker',
    });
    // Broken SKILL.md should emit a warning but preserve any persisted toggle for its folder.
    await mkdir(join(rootA, 'broken'), { recursive: true });
    await writeFile(join(rootA, 'broken', 'SKILL.md'), '---\ndescription: missing name\n---\n', 'utf8');
    repo.upsert({ dirName: 'broken', enabled: false, marketSource: null });
    repo.upsert({ dirName: 'vanished', enabled: false, marketSource: 'clawhub' });
    // Hidden directories under skillsRoot must always be skipped during scans.
    await writeSkill(join(rootA, '.hidden-skill'), {
      name: 'hidden-skill',
      description: 'Should not appear',
    });

    const serviceA = new SkillService(db, {
      skillsRoot: rootA,
      emit: (event) => events.push(event),
    });
    await serviceA.refreshLocal();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'skills_reloaded', scope: 'global' });

    const listed = await serviceA.list();
    const globalList = listed.filter((skill): skill is GlobalSkill => skill.scope === 'global');
    expect(globalList.map((skill) => skill.dirName).sort()).toEqual(['aws-ecs', 'notes']);
    const awsSkill = globalList.find((skill) => skill.dirName === 'aws-ecs')!;
    expect(awsSkill.version).toBe('1.2.0');
    expect(awsSkill.description).toBe('Build for AWS: ECS deployments');
    expect(awsSkill.sizeBytes).toBeGreaterThan(0);

    // Vanished dir row is pruned, while existing broken dir preserves its disabled row.
    expect(repo.get('vanished')).toBeUndefined();
    expect(repo.get('broken')?.enabled).toBe(false);

    // Toggling persists by portable dir_name, updates GlobalSkill.enabled, emits skill_enabled_changed, and survives relocating skillsRoot.
    events.length = 0;
    serviceA.setEnabled(awsSkill.path, false);
    const updatedAws = await serviceA.getByPath(awsSkill.path);
    expect(updatedAws?.scope === 'global' && updatedAws.enabled).toBe(false);
    expect(events).toEqual([
      {
        type: 'skill_enabled_changed',
        path: awsSkill.path,
        dirName: 'aws-ecs',
        enabled: false,
      },
    ]);

    const rootB = await makeTempDir('ema-skills-root-b-');
    await writeSkill(join(rootB, 'aws-ecs'), {
      name: 'aws-ecs',
      description: 'Relocated copy',
    });
    const serviceB = new SkillService(db, { skillsRoot: rootB });
    // Overlapping refreshLocal() calls share the active scan promise.
    const firstRefresh = serviceB.refreshLocal();
    const secondRefresh = serviceB.refreshLocal();
    expect(secondRefresh).toBe(firstRefresh);
    await firstRefresh;

    const relocated = (await serviceB.list())[0]!;
    expect(relocated.scope).toBe('global');
    if (relocated.scope === 'global') {
      expect(relocated.dirName).toBe('aws-ecs');
      expect(relocated.enabled).toBe(false);
    }
  });

  it('lists and previews local skill files safely, rejects traversal or symlink escapes, and deletes cleanly', async () => {
    const db = openProfileDb();
    const root = await makeTempDir('ema-skills-ops-');
    const outsideDir = await makeTempDir('ema-skills-outside-');
    await writeFile(join(outsideDir, 'secret.txt'), 'top-secret', 'utf8');

    const skillDir = join(root, 'helper');
    await writeSkill(skillDir, { name: 'helper', version: '2.0.0', description: 'Helper skill' });
    await writeFile(join(skillDir, '.hidden'), 'skip-me', 'utf8');
    await writeFile(join(skillDir, 'guide.md'), 'hello world', 'utf8');
    await writeFile(join(skillDir, 'large.txt'), 'a'.repeat(SKILL_FILE_PREVIEW_MAX_BYTES + 128), 'utf8');

    const service = new SkillService(db, { skillsRoot: root });
    await service.refreshLocal();

    const installed = (await service.list())[0]!;
    expect(installed.scope).toBe('global');

    // File listing hides dotfiles and file preview truncates oversized files safely.
    const files = await service.listFiles(installed.path);
    expect(files.map((file) => file.path).sort()).toEqual(['SKILL.md', 'guide.md', 'large.txt']);

    const preview = await service.readFilePreview(installed.path, 'large.txt');
    expect(preview.truncated).toBe(true);
    expect(Buffer.byteLength(preview.content, 'utf8')).toBe(SKILL_FILE_PREVIEW_MAX_BYTES);

    // Path traversal and invalid portable paths fail with skill/invalid_path.
    for (const badPath of ['', '../secret.txt', 'a\\b.md', '/etc/passwd', 'CON', 'a/./b']) {
      expect(() => assertPortableRelativePath(badPath)).toThrowError(/Skill file path/);
    }
    await expect(service.readFilePreview(installed.path, '../outside.txt')).rejects.toSatisfy(
      (error: unknown) => isSkillError(error) && error.code === 'skill/invalid_path',
    );

    // Symlink escape check (skipped cleanly on platforms without symlink permission).
    let symlinkCreated = false;
    try {
      await symlink(join(outsideDir, 'secret.txt'), join(skillDir, 'escape.txt'));
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      await expect(service.readFilePreview(installed.path, 'escape.txt')).rejects.toSatisfy(
        (error: unknown) => isSkillError(error) && error.code === 'skill/invalid_path',
      );
    }

    // Deleting removes disk directory, SQLite row, and memory cache immediately.
    service.setEnabled(installed.path, false);
    await service.delete(installed.path);
    expect(await service.list()).toEqual([]);
    expect(await service.getByPath(installed.path)).toBeUndefined();
  });

  it('scans project ecosystems with per-folder cache, dedupe, source filtering, read-only delete guard, and listing budget', async () => {
    const db = openProfileDb();
    const globalRoot = await makeTempDir('ema-skills-global-');
    const projectA = await makeTempDir('ema-skills-proj-a-');
    const projectB = await makeTempDir('ema-skills-proj-b-');

    await writeSkill(join(globalRoot, 'global-one'), {
      name: 'global-one',
      description: 'Global skill',
    });
    await writeSkill(join(projectA, '.claude', 'skills', 'reviewer'), {
      name: 'reviewer',
      description: 'Claude project skill',
    });
    await writeSkill(join(projectA, '.claude', 'skills', '.hidden-dir', 'secret'), {
      name: 'hidden',
      description: 'Must be skipped',
    });
    await writeSkill(join(projectB, '.codex', 'skills', 'planner'), {
      name: 'planner',
      description: 'Codex project skill',
    });

    const events: SkillEvent[] = [];
    const service = new SkillService(db, {
      skillsRoot: globalRoot,
      emit: (event) => events.push(event),
    });
    await service.refreshLocal();
    events.length = 0;
    await service.refreshProjectFolders([projectA]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'skills_reloaded',
      scope: 'project',
      folderPath: projectA,
    });

    // Passing duplicate folder paths deduplicates skills cleanly and caches per single folder.
    const listed = await service.list([projectA, projectB, projectA]);
    expect(listed.map((skill) => `${skill.scope}:${skill.name}`).sort()).toEqual([
      'global:global-one',
      'project:planner',
      'project:reviewer',
    ]);

    const reviewer = listed.find((skill) => skill.name === 'reviewer')!;
    expect(reviewer.scope).toBe('project');
    if (reviewer.scope === 'project') {
      expect(reviewer.projectSource).toBe('claude');
      expect(reviewer.sourceFolderPath).toBe(projectA);
    }

    // Project skills are read-only and refuse deletion.
    await expect(service.delete(reviewer.path)).rejects.toSatisfy(
      (error: unknown) => isSkillError(error) && error.code === 'skill/not_deletable',
    );

    // getEnabledSkills returns a sorted ReadonlyMap snapshot respecting disabledProjectSources.
    const enabledMap = await service.getEnabledSkills({
      folderPaths: [projectA, projectB],
      disabledProjectSources: ['claude'],
    });
    expect([...enabledMap.values()].map((skill) => skill.name)).toEqual(['global-one', 'planner']);
    expect(enabledMap.get(reviewer.path)).toBeUndefined();

    // Prompt listing enforces SKILL_LISTING_BUDGET_BYTES and appends English omission count.
    const manySkills: GlobalSkill[] = Array.from({ length: 80 }, (_, index) => ({
      name: `skill-${String(index).padStart(2, '0')}`,
      path: `/skills/skill-${index}/SKILL.md`,
      dirName: `skill-${index}`,
      enabled: true,
      description: 'x'.repeat(240),
      scope: 'global',
      sizeBytes: 100,
    }));
    const rendered = renderSkillListing(manySkills);
    expect(rendered).toContain('more skills (omitted due to listing budget)');
    const bodyWithoutNotice = rendered.split('\n').slice(0, -1).join('\n');
    expect(Buffer.byteLength(bodyWithoutNotice, 'utf8')).toBeLessThanOrEqual(
      SKILL_LISTING_BUDGET_BYTES + 200,
    );

    expect(() => parseSkillMarkdown('no frontmatter at all')).toThrowError(/Invalid SKILL\.md frontmatter/);
  });
});
