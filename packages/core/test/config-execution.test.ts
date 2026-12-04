import { describe, expect, it } from 'vitest';
import { ConfigSchema, ProjectConfigSchema } from '../src/schema/config';

describe('execution.repairEpisodes 配置', () => {
  it('缺省为 2', () => {
    expect(ConfigSchema.parse({ models: { extractor: 'a:b', planner: 'a:b', executor: 'a:b', reviewer: 'a:b' } }).execution.repairEpisodes).toBe(2);
  });
  it('范围限制为 1–10 的整数', () => {
    expect(() => ConfigSchema.parse({ models: { extractor: 'a:b', planner: 'a:b', executor: 'a:b', reviewer: 'a:b' }, execution: { repairEpisodes: 0 } })).toThrow();
    expect(() => ConfigSchema.parse({ models: { extractor: 'a:b', planner: 'a:b', executor: 'a:b', reviewer: 'a:b' }, execution: { repairEpisodes: 11 } })).toThrow();
  });
  it('项目配置包含 execution', () => {
    expect(ProjectConfigSchema.parse({}).execution.repairEpisodes).toBe(2);
  });
});
