import { checkpointResumeMessage, type AgentCheckpointEvent, type ModelMessage, type RunAgentCheckpoint } from '@crosscheck/agent';
import type { CheckpointStore } from '@crosscheck/core';

export type StageFingerprint = Record<string, string>;

export interface StageCheckpointContext {
  store: CheckpointStore;
  id: string;
  stage: string;
  /** 惰性计算：无检查点时不付出哈希成本。 */
  fingerprint: () => StageFingerprint | Promise<StageFingerprint>;
  log: (line: string) => void;
}

export interface StageResume {
  messages: ModelMessage[];
  budgetSnapshot: { steps: number; tokens: number; elapsedMs: number };
}

/** 载入检查点：无检查点返回 undefined；指纹不匹配清除并从头开始，清理失败也从头开始。 */
export async function loadStageCheckpoint(ctx: StageCheckpointContext): Promise<StageResume | undefined> {
  const saved = await ctx.store.load(ctx.id, (id) => ctx.log(`检查点 ${id} 损坏，忽略`));
  if (!saved) return undefined;
  const fingerprint = await ctx.fingerprint();
  const changed = [...new Set([...Object.keys(saved.fingerprint), ...Object.keys(fingerprint)])].filter((key) => saved.fingerprint[key] !== fingerprint[key]);
  if (changed.length) {
    try { await ctx.store.clear(ctx.id); } catch { ctx.log('检查点清理失败，从头开始'); }
    ctx.log(`检查点失效（${changed.join('、')} 已变化），从头开始`);
    return undefined;
  }
  ctx.log(`从上次中断处继续（已完成 ${saved.state.steps} 轮）`);
  // 存档只校验角色与对象形状，content 交由回放时 SDK 解析，故此处需要类型收窄。
  return { messages: [...(saved.state.messages as ModelMessage[]), checkpointResumeMessage(saved.state.steps, saved.failure.detail)], budgetSnapshot: saved.state.budgetSnapshot };
}

/** blocked 保存、done 清除；保存/清除失败只记日志，不影响主流程。 */
export function stageCheckpointHooks(ctx: StageCheckpointContext): RunAgentCheckpoint {
  return {
    save: async (event: AgentCheckpointEvent) => {
      try {
        await ctx.store.save({
          version: 1, time: new Date().toISOString(), checkpointId: ctx.id, stage: ctx.stage,
          fingerprint: await ctx.fingerprint(), failure: { reason: event.reason, detail: event.detail },
          state: { steps: event.steps, budgetSnapshot: event.budgetSnapshot, messages: event.messages },
        });
      } catch (error) { ctx.log(`检查点保存失败：${error instanceof Error ? error.message : String(error)}`); }
    },
    clear: async () => { try { await ctx.store.clear(ctx.id); } catch { /* 清理失败不影响结果 */ } },
  };
}
