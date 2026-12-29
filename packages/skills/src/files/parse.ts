import matter from 'gray-matter';
import { z } from 'zod';
import { SkillError } from '../errors.js';

export const SkillNameSchema = z.string()
  .trim()
  .min(1)
  .max(128)
  .refine(
    (name) => !/[\\/\u0000-\u001f]/u.test(name),
    'Skill name contains path separators or control characters',
  )
  .refine(
    (name) => /[\p{L}\p{N}]/u.test(name),
    'Skill name must contain at least one letter or number',
  );

export const SkillFrontmatterSchema = z.object({
  name: SkillNameSchema,
  version: z.string().optional(),
  description: z.string().default(''),
});

export type SkillFrontmatter = z.infer<typeof SkillFrontmatterSchema>;

export interface ParsedSkill {
  readonly name: string;
  readonly version?: string;
  readonly description: string;
}

/**
 * Parses and validates YAML frontmatter from raw SKILL.md text.
 * Retries once with line-oriented quoting if third-party YAML uses unquoted colons in scalar values.
 */
export function parseSkillMarkdown(rawMarkdown: string): ParsedSkill {
  let data: Record<string, unknown>;
  try {
    data = matter(rawMarkdown).data;
  } catch (originalError) {
    const repaired = repairFrontmatterBlock(rawMarkdown);
    if (!repaired) {
      throw new SkillError(
        'skill/invalid_frontmatter',
        `Invalid SKILL.md YAML frontmatter: ${originalError instanceof Error ? originalError.message : String(originalError)}`,
        { cause: originalError },
      );
    }
    try {
      data = matter(repaired).data;
    } catch {
      throw new SkillError(
        'skill/invalid_frontmatter',
        `Invalid SKILL.md YAML frontmatter: ${originalError instanceof Error ? originalError.message : String(originalError)}`,
        { cause: originalError },
      );
    }
  }

  const parsed = SkillFrontmatterSchema.safeParse(data);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'frontmatter'}: ${issue.message}`)
      .join('; ');
    throw new SkillError(
      'skill/invalid_frontmatter',
      `Invalid SKILL.md frontmatter: ${issues}`,
      { cause: parsed.error },
    );
  }

  const frontmatter = parsed.data;
  return {
    name: frontmatter.name,
    ...(frontmatter.version !== undefined ? { version: frontmatter.version } : {}),
    description: frontmatter.description,
  };
}

/**
 * Repairs unquoted scalar lines containing ": " inside a YAML frontmatter block
 * (for example `description: Build for AWS: ECS`), leaving block scalars and quoted strings intact.
 */
function repairFrontmatterBlock(rawMarkdown: string): string | null {
  const normalized = rawMarkdown.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return null;
  const closingIndex = normalized.indexOf('\n---', 4);
  if (closingIndex < 0) return null;

  const frontmatter = normalized.slice(4, closingIndex);
  const remainder = normalized.slice(closingIndex);

  let changed = false;
  let blockScalarIndent: number | null = null;
  const repairedLines: string[] = [];

  for (const line of frontmatter.split('\n')) {
    const indent = line.length - line.trimStart().length;
    if (blockScalarIndent !== null) {
      if (line.trim().length === 0 || indent > blockScalarIndent) {
        repairedLines.push(line);
        continue;
      }
      blockScalarIndent = null;
    }

    const colonIndex = line.indexOf(':');
    if (colonIndex <= 0) {
      repairedLines.push(line);
      continue;
    }
    const key = line.slice(0, colonIndex);
    const value = line.slice(colonIndex + 1);
    if (key.trim().length === 0 || (value.length > 0 && !/^\s/.test(value))) {
      repairedLines.push(line);
      continue;
    }

    const trimmedStart = value.trimStart();
    const leadingWhitespace = value.slice(0, value.length - trimmedStart.length);
    const scalar = trimmedStart.trimEnd();
    if (scalar.length === 0) {
      repairedLines.push(line);
      continue;
    }

    const firstChar = scalar[0];
    if (firstChar === '|' || firstChar === '>') {
      blockScalarIndent = indent;
      repairedLines.push(line);
      continue;
    }
    if (firstChar === '\'' || firstChar === '"') {
      repairedLines.push(line);
      continue;
    }
    if (!/:\s/.test(scalar)) {
      repairedLines.push(line);
      continue;
    }

    const quoted = `'${scalar.replace(/'/g, '\'\'')}'`;
    repairedLines.push(`${key}:${leadingWhitespace}${quoted}`);
    changed = true;
  }

  return changed ? `---\n${repairedLines.join('\n')}${remainder}` : null;
}
