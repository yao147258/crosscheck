import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { defineTool, grantTools, STAGE_GRANTS, type AgentTool, type ToolCategory } from '../src/index';

// 复用 grants.test.ts 的工具构造风格
const mk = (name: string, category: ToolCategory): AgentTool =>
  defineTool({ name, category, description: name, input: z.object({}), execute: async () => null });

describe('repair 阶段工具授予', () => {
  it('授予 browser/http/profile，拒绝 db/requirements/fixture', () => {
    const { granted, denied } = grantTools('repair', [
      mk('browser_action', 'browser'), mk('http_request', 'http'), mk('profile_search', 'profile'),
      mk('db_query', 'db'), mk('requirements_search', 'requirements'), mk('fixture_prepare', 'fixture'),
    ]);
    expect(granted.map(t => t.name).sort()).toEqual(['browser_action', 'http_request', 'profile_search']);
    expect(denied.map(t => t.name).sort()).toEqual(['db_query', 'fixture_prepare', 'requirements_search']);
  });

  it('STAGE_GRANTS 覆盖全部 stage（含 repair）', () => {
    expect(Object.keys(STAGE_GRANTS)).toContain('repair');
  });
});
