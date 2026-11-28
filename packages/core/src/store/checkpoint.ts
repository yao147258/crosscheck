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

  /** Windows 文件名不允许 ':'，id 中的 ':' 统一写成 '_'；记录体内保留原始 id。 */
  private rel(id: string): string { return `checkpoints/${id.replaceAll(':', '_')}.json`; }

  async save(record: CheckpointFile): Promise<void> {
    // 检查点含完整模型对话轨迹，POSIX 下仅属主可读写；Windows 忽略该位。
    await this.artifacts.writeJson(this.rel(record.checkpointId), CheckpointFileSchema.parse(record), { mode: 0o600 });
  }

  /** 缺失或损坏一律视为无检查点（从头开始），不抛错；损坏时回调 onCorrupt 供宿主记录诊断。 */
  async load(id: string, onCorrupt?: (id: string) => void): Promise<CheckpointFile | undefined> {
    const bytes = await this.artifacts.readBytes(this.rel(id));
    if (!bytes) return undefined;
    let data: unknown;
    try { data = JSON.parse(bytes.toString('utf8')); } catch { onCorrupt?.(id); return undefined; }
    const parsed = CheckpointFileSchema.safeParse(data);
    if (!parsed.success) { onCorrupt?.(id); return undefined; }
    return parsed.data;
  }

  async clear(id: string): Promise<void> { await this.artifacts.remove(this.rel(id)); }
}
