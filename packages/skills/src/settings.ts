import { defineSetting } from '@ema-agent/settings/define';
import { z } from 'zod';
import { PROJECT_SKILL_SOURCES, type ProjectSkillSource } from './types.js';

/**
 * Project skill ecosystem names disabled globally across all projects.
 * Empty array means every whitelisted project skill source is enabled; changes take effect on the next Turn.
 */
export const disabledProjectSourcesSetting = defineSetting({
  key: 'skill.disabledProjectSources',
  apply: 'nextTurn',
  defaultValue: [] as ProjectSkillSource[],
  schema: z
    .array(z.enum(PROJECT_SKILL_SOURCES))
    .max(64)
    .transform((sources) => [...new Set(sources)]),
});
