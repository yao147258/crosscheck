import type { BudgetLimits, BudgetTracker } from '@crosscheck/core';
import { atGenerateBoundary, callWithFallback, createUsageObservationScope, outputTokenLimitForEstimate, reportProgress, reportToolCall, summarizeInput, usageOf, type ModelCandidate, type ResilienceOptions, type TokenUsage, type UsageObservationScope, type UsageObserver } from '@crosscheck/models';
import { APICallError, generateText, jsonSchema, tool, type ModelMessage, type ToolSet } from 'ai';
import { z } from 'zod';

export type { ModelMessage };
import { applyCacheBreakpoints } from './cache';
import { grantTools, type Stage } from './grants';
import { defineTool, type AgentTool } from './tool';
import { type ContextPolicy, type EvidencePresenter, type EvidencePresentedEvent } from './context';
import { ContextManager, type ContextReport, type PreparedContext } from './context-manager';
import { createModelSummarizer } from './summarizer';
import { selectSubAgentTools, spawnSubAgent, SUBAGENT_NOTICE, type ParentContext, type SubAgentFinishedEvent } from './subagent';

export const FINISH_TOOL = 'finish';
export const REPORT_BLOCKED_TOOL = 'report_blocked';
const STAGE_LABELS: Record<Stage, string> = { extract: '分析', plan: '规划', prepare: '准备', execute: '执行', review: '复核', repair: '修复' };
const ReportBlockedInput = z.object({ reason: z.string().min(1) });

export type BlockReason = 'budget' | 'invalid-output' | 'reported' | 'interrupted' | 'model-error';
export type OutputValidation = { ok: true } | { ok: false; error: string };

export interface ToolCallEvent {
  name: string;
  input: unknown;
  ok: boolean;
  output?: unknown;
  error?: string;
  agentId?: string;
  parentId?: string;
}

export type ContextPreparedEvent = ContextReport & { agentId?: string; parentId?: string };

export interface DelegateTemplate {
  name: string;
  description: string;
  /** 只能从本阶段已授予的工具中选 */
  tools: readonly string[];
  cap?: Partial<BudgetLimits>;
}
const DelegateInput = z.object({ task: z.string().min(1), context: z.unknown().optional() });

export interface AgentCheckpointEvent {
  reason: 'model-error' | 'interrupted' | 'budget';
  detail: string;
  steps: number;
  budgetSnapshot: { steps: number; tokens: number; elapsedMs: number };
  messages: ModelMessage[];
}

/** blocked(model-error|interrupted|budget) 保存、done 清除；实现必须自行消化异常，不得向循环传播。 */
export interface RunAgentCheckpoint {
  save: (event: AgentCheckpointEvent) => Promise<void>;
  clear: () => Promise<void>;
}

export interface RunAgentOptions<O> {
  stage: Stage;
  /** 主模型在前，备用模型在后 */
  models: ModelCandidate[];
  system: string;
  messages: ModelMessage[];
  tools: AgentTool[];
  /** 本地运行时校验，支持异步 refinement；不会代替宿主语义校验。 */
  output: z.ZodType<O>;
  /** 可表示的基础结构，仅用于生成 SDK JSON Schema；省略时使用 output。 */
  outputSchema?: z.ZodType;
  /** 本地语义校验，与运行时结构校验共用累计 invalid 额度；异常直接传播。 */
  validateOutput?: (value: O) => OutputValidation | Promise<OutputValidation>;
  budget: BudgetTracker;
  signal?: AbortSignal;
  evidencePresenter?: EvidencePresenter;
  /** 每个真实候选请求装配后 await，列表仅含最终附件；宿主必须替换而非累计 shown。异常不做 provider 重试。 */
  onEvidencePresented?: (event: EvidencePresentedEvent) => void | Promise<void>;
  contextPolicy?: ContextPolicy;
  /** 由宿主决定判定必需证据；默认所有已知证据都必须完整呈现。 */
  requiredEvidenceIds?: readonly string[];
  /** 可提前停止，但不能将累计额度放宽到三次以上。 */
  maxInvalidOutputs?: number;
  resilience?: ResilienceOptions;
  onUsage?: (ref: string, usage: AttemptUsage) => void | Promise<void>;
  /** 记录真实模型调用；业务结束后通知观察者，异常不传播。 */
  usageObserver?: UsageObserver;
  /** 省略时由 runAgent 在结束后排空；共享预算的宿主可传入范围并自行排空。 */
  usageObservationScope?: UsageObservationScope;
  /** 每次真实 provider 调用终结后立即 await；宿主异常原样传播，不触发 provider 重试。 */
  onModelAttempt?: (attempt: ModelAttempt) => void | Promise<void>;
  /** 内存审计通知，未经清洗不能直接持久化为轨迹；异常传播，不允许继续 PASS。 */
  onToolCall?: (e: ToolCallEvent) => void | Promise<void>;
  /** 省略时按 stage 构造；摘要权限由阶段决定 */
  contextManager?: ContextManager;
  /** 每个真实候选装配后 await；异常按宿主故障传播。 */
  onContextPrepared?: (event: ContextPreparedEvent) => void | Promise<void>;
  /** 宿主提供时所有事件附带；子代理由 spawnSubAgent 设置 */
  agentId?: string;
  parentId?: string;
  /** 模型可调用的子代理委派工具；子代理中不可配置。 */
  delegates?: DelegateTemplate[];
  /** 核验子代理回传的证据 ID 真实存在 */
  verifyEvidenceIds?: (ids: readonly string[]) => Promise<readonly string[]>;
  onSubAgentFinished?: (event: SubAgentFinishedEvent) => void | Promise<void>;
  /** 顶层循环检查点；子代理不继承。宿主实现自行消化异常。 */
  checkpoint?: RunAgentCheckpoint;
}

export type AttemptUsage = { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };
/** purpose 仅在压缩摘要调用时出现；agentId/parentId 仅在宿主提供 agentId 或子代理中出现。 */
export type ModelAttempt = ({ ref: string; status: 'error'; usage: null } | { ref: string; status: 'success'; usage: AttemptUsage })
  & { purpose?: 'compact'; agentId?: string; parentId?: string };

interface RunInfo {
  steps: number;
  /** 实际模型调用次数，独立于外层代理轮次；失败无 usage 时不推测 token。 */
  attempts: number;
  modelAttempts: ModelAttempt[];
  retried: boolean;
  messages: ModelMessage[];
}

export type AgentResult<O> =
  | ({ status: 'done'; output: O } & RunInfo)
  | ({ status: 'blocked'; reason: BlockReason; detail: string } & RunInfo);

type ToolResultOutput = { type: 'json'; value: any } | { type: 'error-text'; value: string };

function toJsonValue(v: unknown): unknown {
  return v === undefined ? null : JSON.parse(JSON.stringify(v));
}

function schemaOf(s: z.ZodType) {
  // SDK 只接收可表示的 JSON Schema，所有运行时校验由宿主执行。
  return jsonSchema(z.toJSONSchema(s, { io: 'input' }) as Parameters<typeof jsonSchema>[0]);
}

function buildSdkTools(granted: AgentTool[], output: z.ZodType, delegates: readonly DelegateTemplate[]): ToolSet {
  const set: ToolSet = Object.create(null);
  for (const t of granted) set[t.name] = tool({ description: t.description, inputSchema: schemaOf(t.input) });
  for (const d of delegates) set[d.name] = tool({ description: d.description, inputSchema: schemaOf(DelegateInput) });
  set[FINISH_TOOL] = tool({ description: '提交最终结果。参数必须完全符合给定结构。', inputSchema: schemaOf(output) });
  set[REPORT_BLOCKED_TOOL] = tool({
    description: '遇到无法自行解决的障碍时调用并说明原因。不要尝试绕过障碍。',
    inputSchema: schemaOf(ReportBlockedInput),
  });
  return set;
}

/** 自研代理循环：一轮一次生成；统一补齐调用结果，再检查终结条件。 */
export async function runAgent<O>(opts: RunAgentOptions<O>): Promise<AgentResult<O>> {
  const scope = opts.usageObservationScope ?? createUsageObservationScope();
  try { return await runAgentLoop(opts, scope); }
  finally { if (!opts.usageObservationScope) await scope.flush(); }
}

/** 回放续跑时追加在存档轨迹末尾的用户消息。 */
export function checkpointResumeMessage(steps: number, detail: string): ModelMessage {
  return { role: 'user', content: `上次运行在第 ${steps} 轮因 ${detail} 中断，从中断处继续；已有的工具结果仍适用，不必重复读取。` };
}

async function runAgentLoop<O>(opts: RunAgentOptions<O>, scope: UsageObservationScope): Promise<AgentResult<O>> {
  const { stage, models, system, output, budget, signal, resilience, onUsage } = opts;
  const maxInvalidOutputs = Math.min(opts.maxInvalidOutputs ?? 3, 3);
  if (!Number.isInteger(maxInvalidOutputs) || maxInvalidOutputs < 1) throw new Error('invalid 额度必须为 1 到 3');
  const names = new Set<string>();
  // 对全部工具预检，包括本阶段不授予的工具，拒绝发生在模型调用等副作用之前。
  for (const t of opts.tools) {
    defineTool(t);
    if (t.name === FINISH_TOOL || t.name === REPORT_BLOCKED_TOOL) throw new Error(`工具名与内置工具冲突：${t.name}`);
    if (names.has(t.name)) throw new Error(`工具名重复：${t.name}`);
    names.add(t.name);
  }
  const { granted } = grantTools(stage, opts.tools);
  const toolMap = new Map(granted.map((t) => [t.name, t]));
  // 提前定义：委派父上下文需要持有同一个中断信号。
  const abortSignal = signal ?? new AbortController().signal;
  const delegateList = opts.delegates ?? [];
  if (delegateList.length && opts.parentId) throw new Error('子代理不能再派生子代理');
  const parent: ParentContext = {
    stage, models, tools: granted, budget, signal: abortSignal, agentId: opts.agentId ?? 'root', resilience,
    evidencePresenter: opts.evidencePresenter, verifyEvidenceIds: opts.verifyEvidenceIds, usageObserver: opts.usageObserver, usageObservationScope: scope,
    onModelAttempt: opts.onModelAttempt, onToolCall: opts.onToolCall, onContextPrepared: opts.onContextPrepared, onSubAgentFinished: opts.onSubAgentFinished,
  };
  const delegates = new Map<string, DelegateTemplate>();
  for (const d of delegateList) {
    defineTool({ name: d.name, category: 'profile', description: d.description, input: DelegateInput, execute: async () => null });
    if (names.has(d.name) || d.name === FINISH_TOOL || d.name === REPORT_BLOCKED_TOOL) throw new Error(`工具名重复：${d.name}`);
    names.add(d.name);
    // 越权在任何模型调用前拒绝。
    selectSubAgentTools(parent, d);
    delegates.set(d.name, d);
  }
  const sdkTools = buildSdkTools(granted, opts.outputSchema ?? output, delegateList);
  // 工具定义同样占用上下文窗口，参与输出上限的输入估算。
  const toolSchemas = [...granted.map((t) => z.toJSONSchema(t.input, { io: 'input' })), ...delegateList.map(() => z.toJSONSchema(DelegateInput, { io: 'input' })), z.toJSONSchema(opts.outputSchema ?? output, { io: 'input' })];
  const messages: ModelMessage[] = [...opts.messages];
  let steps = 0;
  let attempts = 0;
  let retried = false;
  let invalid = 0;
  let lastInvalidTruncated = false;
  const modelAttempts: ModelAttempt[] = [];
  const tag = opts.agentId ? { agentId: opts.agentId, ...(opts.parentId ? { parentId: opts.parentId } : {}) } : {};
  const onToolCall = opts.onToolCall && ((e: ToolCallEvent) => opts.onToolCall!({ ...e, ...tag }));
  // 宿主故障状态需被摘要审计（发生在 manager.prepare 内）共享，故提升到循环外，每轮开始时重置。
  let hostError: unknown;
  let hostFailed = false;
  const record = async (attempt: ModelAttempt) => {
    const tagged = { ...attempt, ...tag } as ModelAttempt;
    modelAttempts.push(tagged);
    try { await opts.onModelAttempt?.(tagged); }
    catch (error) {
      hostError = error; hostFailed = true;
      throw Object.assign(new Error('宿主模型审计失败'), { name: 'AbortError' });
    }
  };
  const manager = opts.contextManager ?? new ContextManager({
    stage, policy: opts.contextPolicy, presenter: opts.evidencePresenter, requiredEvidenceIds: opts.requiredEvidenceIds,
    // 摘要调用也是真实模型调用：计入预算、attempts 与审计。
    summarize: createModelSummarizer({ budget, onAttempt: async attempt => { attempts++; await record(attempt); } }),
  });
  // 摘要权限按管理器自身阶段判定；阶段不一致会让判定阶段借用 plan/extract 的摘要权限，须在模型调用前拒绝。
  if (manager.stage !== stage) throw new Error(`注入的 contextManager 阶段（${manager.stage}）与 runAgent 的 stage（${stage}）不一致`);
  const info = (): RunInfo => ({ steps, attempts, modelAttempts, retried, messages });
  const blocked = async (reason: BlockReason, detail: string): Promise<AgentResult<O>> => {
    if (opts.checkpoint && (reason === 'model-error' || reason === 'interrupted' || reason === 'budget')) {
      await opts.checkpoint.save({ reason, detail, steps, budgetSnapshot: budget.snapshot(), messages });
    }
    return { status: 'blocked', reason, detail, ...info() };
  };
  // 面向用户的执行提示，按阶段加前缀，便于区分并行的多个代理。
  const progress = (text: string) => reportProgress(`[${STAGE_LABELS[stage]}] ${text}`);
  // 有限但超过 2^31-1 毫秒的剩余时长同样跳过：AbortSignal.timeout 对超过 2^31-1 的延迟抛 RangeError，视为不可调度。
  const boundedSignal = () => {
    const remainingMs = budget.remainingMs();
    return Number.isFinite(remainingMs) && remainingMs <= 2_147_483_647 ? AbortSignal.any([abortSignal, AbortSignal.timeout(remainingMs)]) : abortSignal;
  };
  const stop = (bounded?: AbortSignal): { reason: 'interrupted' | 'budget'; detail: string } | undefined => {
    if (abortSignal.aborted) return { reason: 'interrupted', detail: '执行被中断' };
    const overrun = budget.overrun();
    if (overrun || bounded?.aborted || budget.remainingMs() === 0) return { reason: 'budget', detail: overrun ?? '时长预算耗尽' };
  };

  while (true) {
    const stopped = stop();
    if (stopped) return blocked(stopped.reason, stopped.detail);
    const exhausted = budget.exhausted();
    if (exhausted) return blocked('budget', exhausted);

    let res: Awaited<ReturnType<typeof generateText>>;
    let ref: string;
    const genSignal = boundedSignal();
    let roundAttempts = 0;
    let modelRequestFailed = false;
    let incompleteEvidenceIds: readonly string[] = [];
    // 原为每轮新建的局部状态，提升后按轮重置以保持语义。
    hostError = undefined;
    hostFailed = false;
    try {
      const r = await callWithFallback(
        models,
        async (model, ref, candidate) => {
          modelRequestFailed = false;
          // 宿主读取失败不是厂商错误，不得重试/备用后吞掉继续 PASS。
          if (hostFailed) throw hostError;
          const stopped = stop(genSignal);
          if (stopped) throw Object.assign(new Error(stopped.detail), { name: 'AbortError' });
          let prepared: PreparedContext;
          try {
            prepared = await manager.prepare(messages, { candidate, system, toolSchemas, signal: genSignal, usageObserver: opts.usageObserver, usageObservationScope: scope });
            await opts.onEvidencePresented?.({ ref, evidence: prepared.presentedEvidence });
            await opts.onContextPrepared?.({ ...prepared.report, ...tag });
          } catch (error) {
            // 摘要审计回调失败时已登记宿主故障，保留其原错误。
            if (hostFailed) throw error;
            // 只识别明确取消来源；同时abort的真实磁盘/verify错误仍为宿主原错。
            if (genSignal.aborted && (error === genSignal.reason || error instanceof Error && error.name === 'AbortError')) throw error;
            hostError = error; hostFailed = true;
            throw Object.assign(new Error('宿主证据装配失败'), { name: 'AbortError' });
          }
          incompleteEvidenceIds = prepared.incompleteEvidenceIds;
          const afterPresentation = stop(genSignal);
          if (afterPresentation) throw Object.assign(new Error(afterPresentation.detail), { name: 'AbortError' });
          // 输入超出窗口时抛出不可重试错误，不计为真实模型调用。
          const maxOutputTokens = outputTokenLimitForEstimate(candidate.contextWindow, prepared.estimatedInputTokens);
          const request = applyCacheBreakpoints(system, prepared.messages, prepared.historyLength, candidate.providerType);
          // 明确的本地空消息守卫：不进入 SDK，也不产生尝试、审计或容错。
          if (request.messages.length === 0) {
            throw Object.assign(new Error('Invalid prompt: messages must not be empty'), { name: 'AbortError' });
          }
          let value: Awaited<ReturnType<typeof generateText>>;
          progress(`第 ${steps + 1} 轮：请求模型 ${ref} 思考下一步`);
          // 进度监听器也可能发出取消；进入模型调用前不计尝试。
          genSignal.throwIfAborted();
          let started = false;
          let receipt: TokenUsage | null = null;
          // 严格审计与旧计数以 SDK 调用为边界；账本才要求实际请求。
          attempts++;
          roundAttempts++;
          if (roundAttempts > 1) retried = true;
          try {
            const trackedModel = atGenerateBoundary(model, () => { started = true; }, usage => { receipt = usage; });
            value = await generateText({ model: trackedModel, system: request.system, messages: request.messages, tools: sdkTools, maxOutputTokens, maxRetries: 0, abortSignal: genSignal });
          } catch (error) {
            modelRequestFailed = started;
            if (started && opts.usageObserver) scope.enqueue(opts.usageObserver, { ref, purpose: 'request', status: genSignal.aborted ? 'cancelled' : 'error', usage: receipt });
            await record({ ref, status: 'error', usage: null });
            throw error;
          }
          if (started && opts.usageObserver) scope.enqueue(opts.usageObserver, { ref, purpose: 'request', status: 'success', usage: receipt });
          manager.observe(ref, prepared.estimatedInputTokens, value.usage.inputTokens);
          // 回调位于 provider catch 之外，不能把宿主失败计成额外模型调用。
          await record({ ref, status: 'success', usage: usageOf(value.usage) });
          return value;
        },
        { ...resilience, signal: genSignal, onAttemptError: event => { if (modelRequestFailed) resilience?.onAttemptError?.(event); } },
      );
      res = r.value;
      ref = r.ref;
    } catch (err) {
      // 已确认的宿主故障优先于同时发生的取消/预算，保留原错误对象。
      if (hostFailed) throw hostError;
      const stopped = stop(genSignal);
      if (stopped) return blocked(stopped.reason, stopped.detail);
      // APICallError 带上 HTTP 状态码，便于用户与上游错误对照（如过载 529）。
      const prefix = APICallError.isInstance(err) && typeof err.statusCode === 'number' ? `HTTP ${err.statusCode}：` : '';
      return blocked('model-error', `${prefix}${err instanceof Error ? err.message : String(err)}`);
    }

    steps++;
    budget.recordStep();
    budget.recordTokens((res.usage.inputTokens ?? 0) + (res.usage.outputTokens ?? 0));
    // 不接收 SDK 自动错误结果，保证每个调用恰有一条本地结果。
    messages.push(...res.responseMessages.filter((m) => m.role !== 'tool'));
    const calls = res.toolCalls;
    // 达到 maxOutputTokens 时调用参数可能不完整，即使恰好通过校验也不能采信。
    const truncated = res.finishReason === 'length';
    const results: Array<{ type: 'tool-result'; toolCallId: string; toolName: string; output: ToolResultOutput }> = [];
    let finished: { value: O } | undefined;
    let reported: string | undefined;
    let terminal = stop(genSignal);
    let invalidRound = false;
    const hasReportBlocked = calls.some((c) => c.toolName === REPORT_BLOCKED_TOOL);
    const finishMustBeAlone = !hasReportBlocked && calls.some((c) => c.toolName === FINISH_TOOL) && calls.length > 1;

    try {
      await onUsage?.(ref, usageOf(res.usage));
      terminal ??= stop(genSignal);
      for (const call of calls) {
        const reply = (out: ToolResultOutput) => results.push({ type: 'tool-result', toolCallId: call.toolCallId, toolName: call.toolName, output: out });
        const fail = async (error: string) => {
          reply({ type: 'error-text', value: error });
          progress(`${call.toolName} 未成功：${error.split('\n')[0]!.slice(0, 80)}`);
          await onToolCall?.({ name: call.toolName, input: call.input, ok: false, error });
        };
        terminal ??= stop();
        if (terminal) { await fail(`未执行：${terminal.detail}`); continue; }
        if (hasReportBlocked && call.toolName !== REPORT_BLOCKED_TOOL) { await fail('未执行：本轮已上报障碍'); continue; }
        if (finishMustBeAlone) {
          invalidRound = true;
          await fail('finish 必须单独调用：请观察工具结果后再提交。');
          continue;
        }
        if (call.invalid && (toolMap.has(call.toolName) || call.toolName === FINISH_TOOL || call.toolName === REPORT_BLOCKED_TOOL)) {
          invalidRound = true;
          await fail('工具输入不合法：无法解析 JSON，请提交有效 JSON 参数。');
          continue;
        }
        if (call.toolName === FINISH_TOOL) {
          const parsed = await output.safeParseAsync(call.input);
          const validation = incompleteEvidenceIds.length ? { ok: false as const, error: `必需证据未完整呈现（truncated 或缺失）：${incompleteEvidenceIds.join(',')}` }
            : truncated ? { ok: false as const, error: '输出达到 token 上限被截断，结果可能不完整' }
            : parsed.success ? await opts.validateOutput?.(parsed.data) : undefined;
          if (parsed.success && (!validation || validation.ok)) {
            finished = { value: parsed.data };
            reply({ type: 'json', value: '已收到' });
            progress('提交最终结果');
            await onToolCall?.({ name: FINISH_TOOL, input: call.input, ok: true, output: parsed.data });
          } else {
            invalidRound = true;
            const error = parsed.success ? (validation as { ok: false; error: string }).error : z.prettifyError(parsed.error);
            await fail(`结果不合格，请修正后重新调用 ${FINISH_TOOL}：\n${error}`);
          }
          terminal ??= stop();
          continue;
        }
        if (call.toolName === REPORT_BLOCKED_TOOL) {
          const parsed = ReportBlockedInput.safeParse(call.input);
          reported ??= parsed.success ? parsed.data.reason : '代理上报障碍但未说明原因';
          reply({ type: 'json', value: '已记录' });
          progress(`上报障碍：${reported.slice(0, 80)}`);
          await onToolCall?.({ name: REPORT_BLOCKED_TOOL, input: call.input, ok: true, output: reported });
          continue;
        }
        const delegate = delegates.get(call.toolName);
        if (delegate) {
          const parsed = DelegateInput.safeParse(call.input);
          if (!parsed.success) { await fail(`工具 ${delegate.name} 的输入不合法：\n${z.prettifyError(parsed.error)}`); continue; }
          terminal ??= stop();
          if (terminal) { await fail(`未执行：${terminal.detail}`); continue; }
          const delegateSummary = summarizeInput(parsed.data);
          reportToolCall({ phase: 'start', name: delegate.name, category: 'delegate', summary: delegateSummary, ok: false });
          // 宿主异常不转为工具错误，原样上抛；finally 会为本轮剩余调用补齐结果。
          const sub = await spawnSubAgent({ ...parent, signal: boundedSignal() }, { name: delegate.name, task: parsed.data.task, context: parsed.data.context, tools: delegate.tools, cap: delegate.cap });
          terminal ??= stop();
          if (sub.status === 'blocked') { reportToolCall({ phase: 'end', name: delegate.name, category: 'delegate', summary: delegateSummary, ok: false }); await fail(`子代理 ${delegate.name} 未完成（${sub.reason}）：${sub.detail}`); continue; }
          reportToolCall({ phase: 'end', name: delegate.name, category: 'delegate', summary: delegateSummary, ok: true });
          // notice 放在输出展开之后，子代理输出中的同名键不能覆盖"非实测证据"标记。
          const out = {
            ...(toJsonValue(sub.output) as object), notice: SUBAGENT_NOTICE, evidenceIds: sub.evidenceIds,
            ...(sub.droppedEvidenceIds.length ? { dropped: `[已丢弃无效证据ID: ${sub.droppedEvidenceIds.join(',')}]` } : {}),
          };
          reply({ type: 'json', value: out });
          await onToolCall?.({ name: delegate.name, input: parsed.data, ok: true, output: out });
          continue;
        }
        const t = toolMap.get(call.toolName);
        if (!t) { await fail(`工具 ${call.toolName} 在 ${stage} 阶段未授予`); continue; }
        const parsed = await t.input.safeParseAsync(call.input);
        if (!parsed.success) { await fail(`工具 ${t.name} 的输入不合法：\n${z.prettifyError(parsed.error)}`); continue; }
        terminal ??= stop();
        if (terminal) { await fail(`未执行：${terminal.detail}`); continue; }
        const execSignal = boundedSignal();
        const summary = summarizeInput(parsed.data);
        progress(`调用工具 ${t.name}${summary ? `（${summary}）` : ''}：${t.description.split(/[。\n]/)[0]!.slice(0, 40)}`);
        reportToolCall({ phase: 'start', name: t.name, category: t.category, summary, ok: false });
        let raw: unknown;
        try {
          raw = await t.execute(parsed.data, { signal: execSignal });
        } catch (err) {
          terminal ??= stop(execSignal);
          reportToolCall({ phase: 'end', name: t.name, category: t.category, summary, ok: false });
          await fail(`工具 ${t.name} 执行失败：${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        // 真实工具完成后立即检查，不启动后续工具；不能通过只竞速 Promise 声称工具已停止。
        terminal ??= stop(execSignal);
        let out: unknown;
        try { out = toJsonValue(raw); }
        catch (err) {
          const error = `工具 ${t.name} 已执行，但结果无法序列化：${err instanceof Error ? err.message : String(err)}`;
          reply({ type: 'error-text', value: error });
          reportToolCall({ phase: 'end', name: t.name, category: t.category, summary, ok: false });
          await onToolCall?.({ name: t.name, input: parsed.data, ok: true, error });
          continue;
        }
        reply({ type: 'json', value: out });
        reportToolCall({ phase: 'end', name: t.name, category: t.category, summary, ok: true });
        // 回调不放进序列化或 execute 的 catch，宿主异常不可伪装成普通工具错误后继续 PASS。
        await onToolCall?.({ name: t.name, input: parsed.data, ok: true, output: out });
      }
    } finally {
      // 即使中断、预算或宿主回调抛错，也为已经追加的整轮 assistant 调用补齐结果。
      for (const call of calls.slice(results.length)) results.push({ type: 'tool-result', toolCallId: call.toolCallId, toolName: call.toolName, output: { type: 'error-text', value: '未执行：本轮已停止' } });
      if (results.length) messages.push({ role: 'tool', content: results });
    }
    terminal ??= stop(genSignal);
    if (terminal) return blocked(terminal.reason, terminal.detail);
    if (reported !== undefined) return blocked('reported', reported);
    if (finished) {
      if (opts.checkpoint) await opts.checkpoint.clear();
      return { status: 'done', output: finished.value, ...info() };
    }
    if (!calls.length) {
      invalidRound = true;
      messages.push({ role: 'user', content: `你必须调用工具：完成时调用 ${FINISH_TOOL} 提交结果，无法继续时调用 ${REPORT_BLOCKED_TOOL}。` });
    }
    if (invalidRound && truncated) messages.push({ role: 'user', content: '上一轮输出达到 token 上限被截断，请精简内容后重新提交。' });
    if (invalidRound) { invalid++; lastInvalidTruncated = truncated; }
    if (invalid >= maxInvalidOutputs) return blocked('invalid-output', `结果累计 ${invalid} 次不合格${lastInvalidTruncated ? '（最近一次输出达到 token 上限被截断）' : ''}`);
  }
}
