import { z } from 'zod';
import { ScriptedExpectationSchema, StepSchema } from './script';
import { CaseIdSchema, ClauseIdSchema, EVIDENCE_TYPES, EvidenceTypeSchema, MODULE_CHARS, SourceRefSchema } from './base';
import type { EvidenceType } from './base';

// 证据类型、条款/用例 ID 与来源引用等基础定义在叶子模块 base.ts 中（profile/evidence/script 反向依赖它，
// 若留在本文件会形成 artifacts → script → profile → artifacts 循环 import）；
// 此处原样 re-export，保持既有导入路径 `./artifacts` 不变。
export { EVIDENCE_TYPES, EvidenceTypeSchema, CaseIdSchema, ClauseIdSchema, SourceRefSchema };
export type { EvidenceType };

/** 模块名允许汉字、英文字母、数字和下划线；UTF-8 编码后最长 200 字节，保证可落到常见文件名限制内。 */
export const MODULE_NAME_MAX_BYTES = 200;
const MODULE_NAME_PATTERN = new RegExp(`^[${MODULE_CHARS}]+$`, 'u');
// 工件文件名只承担路径命名，保留历史行为，额外允许内部连字符；首字符不能是连字符，避免被当作命令行选项。
const MODULE_FILE_NAME_PATTERN = new RegExp(`^[${MODULE_CHARS}][${MODULE_CHARS}-]*$`, 'u');
const MODULE_OF_ID_PATTERN = new RegExp(`^([${MODULE_CHARS}]+)-(?:AC|TC)-\\d+$`, 'u');

/** 子命令中表示“全部模块”的保留关键字，不可用作模块名。 */
export const ALL_MODULES_KEYWORD = '全部';

/** 统一输入与从文件名/ID 解析出的模块名为 NFC，避免同一中文名被视为两个模块。 */
export function normalizeModuleName(name: string): string { return name.normalize('NFC'); }

/** 判定模块名是否为保留字（按 NFC 规范化后比较）。 */
export function isReservedModuleName(name: string): boolean {
  return normalizeModuleName(name) === ALL_MODULES_KEYWORD;
}

function bounded(name: string): boolean {
  return name.length > 0 && Buffer.byteLength(name, 'utf8') <= MODULE_NAME_MAX_BYTES;
}

export function isModuleName(name: string): boolean {
  return bounded(name) && MODULE_NAME_PATTERN.test(name);
}

export function isModuleFileName(name: string): boolean {
  return bounded(name) && MODULE_FILE_NAME_PATTERN.test(name);
}

export const ClauseSchema = z.object({
  id: ClauseIdSchema,
  text: z.string().min(1),
  source: SourceRefSchema,
  status: z.enum(['active', 'unclear', 'removed']).default('active'),
  notes: z.string().default(''),
});
export type Clause = z.infer<typeof ClauseSchema>;

export const ExpectationSchema = z.object({
  id: z.string().regex(/^E\d+$/, '预期 id 形如 E1'),
  text: z.string().min(1),
  evidence: z.array(EvidenceTypeSchema).min(1, '至少声明一种证据类型'),
});
export type Expectation = z.infer<typeof ExpectationSchema>;

/** 数组内 id 唯一性校验 */
function uniqueIds<T extends { id: string }>(items: T[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) ctx.addIssue({ code: 'custom', message: `id 重复：${item.id}` });
    seen.add(item.id);
  }
}

/** ai 形态：现状原样保留；mode 缺省补 'ai'，旧文件零迁移 */
export const AiTestCaseSchema = z.object({
  mode: z.literal('ai').default('ai'),
  id: CaseIdSchema,
  covers: z.array(ClauseIdSchema).min(1),
  fixtures: z.array(z.string().min(1)).default([]),
  actor: z.string().min(1),
  steps: z.array(z.string().min(1)).min(1),
  expectations: z.array(ExpectationSchema).min(1).superRefine(uniqueIds),
});

/** scripted 形态：结构化步骤 + 每条预期恰一条断言 */
export const ScriptedTestCaseSchema = z.object({
  mode: z.literal('scripted'),
  id: CaseIdSchema,
  covers: z.array(ClauseIdSchema).min(1),
  fixtures: z.array(z.string().min(1)).default([]),
  actor: z.string().min(1),
  steps: z.array(StepSchema).min(1),
  expectations: z.array(ScriptedExpectationSchema).min(1).superRefine(uniqueIds),
}).superRefine((tc, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
  const defined = new Map<string, string>(); // 断言 id → 预期 id
  for (const e of tc.expectations) {
    if (defined.has(e.assert.id)) { issue(`断言 id 重复：${e.assert.id}`); continue; }
    defined.set(e.assert.id, e.id);
  }
  const referenced = new Map<string, number>();
  for (const [i, step] of tc.steps.entries()) {
    if (step.kind === 'assert') for (const id of step.assertionIds) {
      if (!defined.has(id)) issue(`第 ${i + 1} 步引用了未定义的断言：${id}`);
      referenced.set(id, (referenced.get(id) ?? 0) + 1);
    }
    if ((step.kind === 'apiRequest' || step.kind === 'dbQuery') && tc.steps.some((s, j) => j < i && (s.kind === 'apiRequest' || s.kind === 'dbQuery') && s.as === step.as)) issue(`步骤引用名重复：${step.as}`);
  }
  for (const [id, count] of referenced) if (count > 1) issue(`断言 ${id} 被恰一个 assert 步引用的要求不满足（当前 ${count} 个）`);
  for (const id of defined.keys()) if (!referenced.has(id)) issue(`断言 ${id} 没有被任何 assert 步引用`);
});

export const TestCaseSchema = z.discriminatedUnion('mode', [AiTestCaseSchema, ScriptedTestCaseSchema]);
export type AiTestCase = z.infer<typeof AiTestCaseSchema>;
export type ScriptedTestCase = z.infer<typeof ScriptedTestCaseSchema>;
export type TestCase = z.infer<typeof TestCaseSchema>;
export function isScriptedCase(tc: TestCase): tc is ScriptedTestCase { return tc.mode === 'scripted'; }

export const ModuleClausesSchema = z.array(ClauseSchema).superRefine(uniqueIds);
export const ModuleCasesSchema = z.array(TestCaseSchema).superRefine(uniqueIds);

/** 从条款或用例 ID 推断模块名，例如 M09-AC-003 → M09 */
export function moduleOfId(id: string): string {
  const match = MODULE_OF_ID_PATTERN.exec(id);
  if (!match) throw new Error(`无法从标识推断模块：${id}`);
  return match[1]!;
}
