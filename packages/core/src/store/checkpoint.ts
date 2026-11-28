import { z } from 'zod';
import type { ArtifactStore } from './artifact-store';

/** 检查点中的对话轨迹只校验角色与对象形状，content 交由宿主回放时由 SDK 解析。 */
export const CheckpointFileSchema = z.object({
  version: z.literal(1),
  time: z.string(),
  checkpointId: z.string().min(1),
  stage: z.string().min(1),
  fingerprint: z.record(z.string(), z.string()),
  failure: z.object({ reason: z.string(), detail: z.string() }),
  state: z.object({
    steps: z.number().int().nonnegative(),
    budgetSnapshot: z.object({ steps: z.number().nonnegative(), tokens: z.number().nonnegative(), elapsedMs: z.number().nonnegative() }),
    messages: z.array(z.looseObject({ role: z.enum(['system', 'user', 'assistant', 'tool']) })),
  }),
});
export type CheckpointFile = z.infer<typeof CheckpointFileSchema>;

/** 检查点存放在 .crosscheck/checkpoints/<checkpointId>.json，经 ArtifactStore 路径安全检查。 */
export class CheckpointStore {
  constructor(private readonly artifacts: ArtifactStore) {}

  async save(record: CheckpointFile): Promise<void> {
    await this.artifacts.writeJson(`checkpoints/${record.checkpointId}.json`, CheckpointFileSchema.parse(record));
  }

  /** 缺失或损坏一律视为无检查点（从头开始），不抛错。 */
  async load(id: string): Promise<CheckpointFile | undefined> {
    const bytes = await this.artifacts.readBytes(`checkpoints/${id}.json`);
    if (!bytes) return undefined;
    let data: unknown;
    try { data = JSON.parse(bytes.toString('utf8')); } catch { return undefined; }
    const parsed = CheckpointFileSchema.safeParse(data);
    return parsed.success ? parsed.data : undefined;
  }

  async clear(id: string): Promise<void> { await this.artifacts.remove(`checkpoints/${id}.json`); }
}
