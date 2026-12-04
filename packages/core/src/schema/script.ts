import { z } from 'zod';
import { EnvRefSchema, JsonValueSchema } from './profile';
import { TraceLocatorSchema } from './evidence';

/** apiRequest/dbQuery 步的观测引用名，供断言 target 反向引用 */
export const ScriptVarNameSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/, '引用名以小写字母开头，只含小写字母、数字、下划线和短横线');

export const AssertionOperatorSchema = z.enum([
  'exists', 'visible', 'text_equals', 'text_contains', 'text_matches',
  'url_equals', 'url_contains', 'url_matches',
  'status_equals', 'json_equals', 'json_contains',
  'row_count_equals', 'value_equals',
]);
export type AssertionOperator = z.infer<typeof AssertionOperatorSchema>;

const elementTarget = z.strictObject({ kind: z.literal('element'), locator: TraceLocatorSchema });
const urlTarget = z.strictObject({ kind: z.literal('url') });
const httpTarget = z.strictObject({ kind: z.literal('http'), request: ScriptVarNameSchema, query: z.string().min(1).optional() });
const dbTarget = z.strictObject({ kind: z.literal('db'), query: ScriptVarNameSchema, column: z.string().min(1).optional(), row: z.number().int().nonnegative().optional() });

export const AssertionTargetSchema = z.discriminatedUnion('kind', [elementTarget, urlTarget, httpTarget, dbTarget]);
export type AssertionTarget = z.infer<typeof AssertionTargetSchema>;

const ExpectedSchema = z.union([z.string(), z.number(), z.boolean()]);

/** 算子与 target.kind、expected 形态、query/column 的匹配表（确定性校验，不做语义解释） */
const OPERATOR_RULES: Record<AssertionOperator, { kinds: string[]; expected?: 'string' | 'number' | 'none'; needs?: 'query' | 'column' | 'regex' }> = {
  exists: { kinds: ['element'], expected: 'none' },
  visible: { kinds: ['element'], expected: 'none' },
  text_equals: { kinds: ['element'], expected: 'string' },
  text_contains: { kinds: ['element'], expected: 'string' },
  text_matches: { kinds: ['element'], expected: 'string', needs: 'regex' },
  url_equals: { kinds: ['url'], expected: 'string' },
  url_contains: { kinds: ['url'], expected: 'string' },
  url_matches: { kinds: ['url'], expected: 'string', needs: 'regex' },
  status_equals: { kinds: ['http'], expected: 'number' },
  json_equals: { kinds: ['http'], expected: 'string', needs: 'query' },
  json_contains: { kinds: ['http'], expected: 'string', needs: 'query' },
  row_count_equals: { kinds: ['db'], expected: 'number' },
  value_equals: { kinds: ['db'], expected: 'string', needs: 'column' },
};

export const AssertionSchema = z.strictObject({
  id: z.string().regex(/^A\d+$/, '断言 id 形如 A1'),
  target: AssertionTargetSchema,
  operator: AssertionOperatorSchema,
  expected: ExpectedSchema.optional(),
  timeoutMs: z.number().int().positive().max(60000).optional(),
}).superRefine((value, ctx) => {
  const rule = OPERATOR_RULES[value.operator];
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (!rule.kinds.includes(value.target.kind)) { issue(`算子 ${value.operator} 不适用于 target.kind=${value.target.kind}`); return; }
  if (rule.expected === 'none' && value.expected !== undefined) issue(`算子 ${value.operator} 不能带 expected`);
  if (rule.expected && rule.expected !== 'none') {
    if (value.expected === undefined) { issue(`算子 ${value.operator} 必须带 expected`); return; }
    if (rule.expected === 'string' && typeof value.expected !== 'string') issue(`算子 ${value.operator} 的 expected 必须是字符串`);
    if (rule.expected === 'number' && typeof value.expected !== 'number') issue(`算子 ${value.operator} 的 expected 必须是数字`);
  }
  if (rule.needs === 'query' && !(value.target.kind === 'http' && value.target.query)) issue('该算子要求 target.query（jsonpath）');
  if (rule.needs === 'column' && !(value.target.kind === 'db' && value.target.column)) issue('该算子要求 target.column');
  if (rule.needs === 'regex' && typeof value.expected === 'string') { try { new RegExp(value.expected, 'u'); } catch { issue('expected 不是合法正则'); } }
});
export type Assertion = z.infer<typeof AssertionSchema>;

export const ScriptedExpectationSchema = z.strictObject({
  id: z.string().regex(/^E\d+$/, '预期 id 形如 E1'),
  text: z.string().min(1),
  assert: AssertionSchema,
});
export type ScriptedExpectation = z.infer<typeof ScriptedExpectationSchema>;

const locatorStep = { locator: TraceLocatorSchema };
export const StepSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('navigate'), url: z.string().min(1).max(8192) }),
  z.strictObject({ kind: z.literal('click'), ...locatorStep }),
  z.strictObject({ kind: z.literal('fill'), ...locatorStep, value: z.string().max(65536).optional(), env: EnvRefSchema.optional() })
    .refine(a => (a.value !== undefined) !== (a.env !== undefined), 'fill 必须且只能指定 value 或 env'),
  z.strictObject({ kind: z.literal('wait'), locator: TraceLocatorSchema.optional(), ms: z.number().int().positive().max(60000).optional() })
    .refine(a => (a.locator !== undefined) !== (a.ms !== undefined), 'wait 必须且只能指定 locator 或 ms'),
  // operation 是人读的 API 目录名（可为中文），不是路径标识，因此不能用 ProfileNameSchema
  z.strictObject({ kind: z.literal('apiRequest'), operation: z.string().min(1).optional(), url: z.string().min(1).max(8192).optional(), method: z.string().regex(/^[A-Z]+$/).optional(), body: JsonValueSchema.optional(), as: ScriptVarNameSchema })
    .refine(a => (a.operation !== undefined) !== (a.url !== undefined), 'apiRequest 必须且只能指定 operation 或 url'),
  z.strictObject({ kind: z.literal('dbQuery'), sql: z.string().min(1), as: ScriptVarNameSchema }),
  z.strictObject({ kind: z.literal('assert'), assertionIds: z.array(z.string().regex(/^A\d+$/)).min(1) }),
]);
export type Step = z.infer<typeof StepSchema>;
