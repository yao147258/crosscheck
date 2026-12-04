import { z } from 'zod';
import { JsonValueSchema } from './profile';
export { EvidenceRecordSchema, type EvidenceRecord } from './evidence';

export const JudgementSchema = z.object({
  expectationId: z.string().min(1),
  verdict: z.enum(['pass', 'fail', 'unclear']),
  evidenceIds: z.array(z.string()),
  reasoning: z.string(),
});
export type Judgement = z.infer<typeof JudgementSchema>;

/** scripted 路径四态（§5.2）：PASS/FAIL/ERROR/UNRESOLVED */
export const EngineVerdictSchema = z.enum(['PASS', 'FAIL', 'ERROR', 'UNRESOLVED']);
export type EngineVerdict = z.infer<typeof EngineVerdictSchema>;

/** 断言求值用的原始观察值；由 runner 观测能力采集 */
export const ObservationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('element'), exists: z.boolean(), visible: z.boolean(), text: z.string().nullable() }),
  z.strictObject({ kind: z.literal('url'), url: z.string() }),
  z.strictObject({ kind: z.literal('http'), status: z.number().int(), json: JsonValueSchema.nullable() }),
  z.strictObject({ kind: z.literal('db'), rows: z.array(z.record(z.string(), JsonValueSchema)), truncated: z.boolean() }),
]);
export type Observation = z.infer<typeof ObservationSchema>;

/** 观测尝试：ok=false 表示观测动作本身失败（宿主/工具异常 → ERROR） */
export const ObservationAttemptSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), value: ObservationSchema }),
  z.strictObject({ ok: z.literal(false), reason: z.string().min(1) }),
]);
export type ObservationAttempt = z.infer<typeof ObservationAttemptSchema>;

export const EngineResultSchema = z.strictObject({
  assertionId: z.string().regex(/^A\d+$/, '断言 id 形如 A1'),
  verdict: EngineVerdictSchema,
  evidenceIds: z.array(z.string()),
  detail: z.string(), // 人读说明（观测值摘要 + 比较结果），落盘前经脱敏
});
export type EngineResult = z.infer<typeof EngineResultSchema>;

export const AssertionReviewSchema = z.strictObject({
  assertionId: z.string().regex(/^A\d+$/),
  evidenceSufficient: z.boolean(),
  concern: z.string().optional(),
});
export const ReviewFindingSchema = z.strictObject({
  perAssertion: z.array(AssertionReviewSchema),
  scriptConcerns: z.array(z.string()),
});
export type ReviewFinding = z.infer<typeof ReviewFindingSchema>;

export const EXPECTATION_STATUSES = ['PASS', 'FAIL', 'DISPUTED', 'UNCLEAR', 'UNRESOLVED', 'ERROR', 'BLOCKED'] as const;
export type ExpectationStatus = (typeof EXPECTATION_STATUSES)[number];

export const ExpectationStatusSchema = z.enum(EXPECTATION_STATUSES);
