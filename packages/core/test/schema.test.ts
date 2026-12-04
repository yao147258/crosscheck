import { describe, expect, it } from 'vitest';
import {
  ClauseSchema,
  ConfigSchema,
  GuardrailsSchema,
  HttpUrlSchema,
  JudgementSchema,
  ModuleCasesSchema,
  ModuleClausesSchema,
  TestCaseSchema,
  ALL_MODULES_KEYWORD,
  isModuleFileName,
  isModuleName,
  isReservedModuleName,
  moduleOfId,
} from '../src/index';

const clause = {
  id: 'M09-AC-003',
  text: '"为什么是 X 票？"正确列出成员身份',
  source: { file: 'doc/M09.md', line: 439, excerpt: '原文' },
};

const testCase = {
  mode: 'ai' as const,
  id: 'M09-TC-007',
  covers: ['M09-AC-003'],
  fixtures: ['reset'],
  actor: 'member',
  steps: ['打开投票中提案详情页'],
  expectations: [{ id: 'E1', text: '列出成员身份', evidence: ['screenshot', 'dom'] }],
};

describe('ClauseSchema', () => {
  it('补全默认的 status 与 notes', () => {
    const c = ClauseSchema.parse(clause);
    expect(c.status).toBe('active');
    expect(c.notes).toBe('');
  });

  it('拒绝不合规的 id', () => {
    expect(ClauseSchema.safeParse({ ...clause, id: 'AC3' }).success).toBe(false);
  });

  it('接受中文模块前缀的条款 id', () => {
    expect(ClauseSchema.safeParse({ ...clause, id: '登录-AC-001' }).success).toBe(true);
  });

  it('拒绝模块名中的空格、斜杠与连字符', () => {
    for (const id of ['登 录-AC-1', '登录/模块-AC-1', '登录-模块-AC-1']) {
      expect(ClauseSchema.safeParse({ ...clause, id }).success).toBe(false);
    }
  });

  it('模块内 id 重复时报错', () => {
    expect(ModuleClausesSchema.safeParse([clause, clause]).success).toBe(false);
  });
});

describe('TestCaseSchema', () => {
  it('解析合法用例', () => {
    const parsed = TestCaseSchema.parse(testCase);
    if (parsed.mode !== 'ai') throw new Error('ai 形态用例应解析为 ai');
    expect(parsed.expectations[0]?.evidence).toEqual(['screenshot', 'dom']);
  });

  it('预期必须声明至少一种证据类型', () => {
    const bad = { ...testCase, expectations: [{ id: 'E1', text: 'x', evidence: [] }] };
    expect(TestCaseSchema.safeParse(bad).success).toBe(false);
  });

  it('未知证据类型被拒绝', () => {
    const bad = { ...testCase, expectations: [{ id: 'E1', text: 'x', evidence: ['video'] }] };
    expect(TestCaseSchema.safeParse(bad).success).toBe(false);
  });

  it('模块内用例 id 重复时报错', () => {
    expect(ModuleCasesSchema.safeParse([testCase, testCase]).success).toBe(false);
  });

  it('接受中文模块前缀的用例 id', () => {
    expect(TestCaseSchema.safeParse({ ...testCase, id: '登录-TC-1', covers: ['登录-AC-001'] }).success).toBe(true);
  });
});

describe('moduleOfId', () => {
  it('从中文模块 id 推断模块名', () => {
    expect(moduleOfId('登录-AC-001')).toBe('登录');
    expect(moduleOfId('登录-TC-007')).toBe('登录');
  });
});

describe('isModuleName', () => {
  it('按 UTF-8 编码字节限制模块名长度', () => {
    expect(isModuleName('M'.repeat(200))).toBe(true);
    expect(isModuleName('M'.repeat(201))).toBe(false);
    expect(isModuleName('登'.repeat(66))).toBe(true);
    expect(isModuleName('登'.repeat(67))).toBe(false);
  });
});

describe('模块名选择规则', () => {
  it('文件名模块名允许内部连字符，但禁止以连字符开头', () => {
    expect(isModuleFileName('M-1')).toBe(true);
    expect(isModuleFileName('-M')).toBe(false);
    expect(isModuleFileName('登录')).toBe(true);
  });

  it('“全部”是保留字', () => {
    expect(ALL_MODULES_KEYWORD).toBe('全部');
    expect(isReservedModuleName('全部')).toBe(true);
    expect(isReservedModuleName('登录')).toBe(false);
  });
});

describe('ConfigSchema', () => {
  const models = {
    extractor: 'anthropic:claude-sonnet-4-6',
    planner: 'deepseek:deepseek-chat',
    executor: 'openai:gpt-5.4',
    reviewer: 'qwen:qwen-max',
  };

  it('补全预算默认值', () => {
    const cfg = ConfigSchema.parse({ models });
    expect(cfg.budget.perCase).toEqual({ steps: 60, tokens: 400000, minutes: 10 });
    expect(cfg.models.fallback).toEqual({});
    expect(cfg.providers).toEqual({});
  });

  it('budget 为空对象时补全 perCase 默认值', () => {
    const cfg = ConfigSchema.parse({ models, budget: {} });
    expect(cfg.budget.perCase).toEqual({ steps: 60, tokens: 400000, minutes: 10 });
  });

  it('budget.perCase 部分字段时补全其他字段', () => {
    const cfg = ConfigSchema.parse({ models, budget: { perCase: { steps: 5 } } });
    expect(cfg.budget.perCase).toEqual({ steps: 5, tokens: 400000, minutes: 10 });
  });

  it('模型引用必须是 provider:model 形式', () => {
    expect(ConfigSchema.safeParse({ models: { ...models, executor: 'gpt-5.4' } }).success).toBe(false);
  });

  it('公开 provider 配置不保留秘密或旧环境变量名', () => {
    const cfg = ConfigSchema.parse({
      models,
      providers: {
        qwen: {
          type: 'openai',
          baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          apiKeyEnv: 'DASHSCOPE_API_KEY',
        },
      },
    });
    expect(cfg.providers.qwen).not.toHaveProperty('apiKeyEnv');
  });
});

describe('GuardrailsSchema', () => {
  it('白名单不能为空', () => {
    expect(GuardrailsSchema.safeParse({ allowedHosts: [] }).success).toBe(false);
  });

  it('补全默认值', () => {
    const g = GuardrailsSchema.parse({ allowedHosts: ['localhost:3000'] });
    expect(g.forbidden).toEqual([]);
    expect(g.redactFields).toEqual([]);
  });
});

describe('JudgementSchema', () => {
  it('verdict 只能是 pass/fail/unclear', () => {
    const j = { expectationId: 'E1', verdict: 'ok', evidenceIds: [], reasoning: 'x' };
    expect(JudgementSchema.safeParse(j).success).toBe(false);
  });
});

describe('HttpUrlSchema', () => {
  it('不可解析字符串 safeParse 安全失败而不抛异常', () => {
    // zod 4 中 refine 先于 .url() 执行，refine 内必须先判可解析，否则异常穿透 safeParse
    expect(() => HttpUrlSchema.safeParse('[REDACTED]')).not.toThrow();
    expect(HttpUrlSchema.safeParse('[REDACTED]').success).toBe(false);
    expect(() => HttpUrlSchema.safeParse('not a url')).not.toThrow();
    expect(HttpUrlSchema.safeParse('not a url').success).toBe(false);
  });

  it('http://[REDACTED]/x 同样安全失败', () => {
    expect(() => HttpUrlSchema.safeParse('http://[REDACTED]/x')).not.toThrow();
    expect(HttpUrlSchema.safeParse('http://[REDACTED]/x').success).toBe(false);
  });
});
