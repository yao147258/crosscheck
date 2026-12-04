import { z } from 'zod';

/**
 * 基础 schema 叶子模块：只依赖 zod，不依赖任何其他 schema 文件。
 * artifacts（用例/条款）、profile、evidence、script 都要引用这里的定义；
 * 保持本模块无反向依赖，才能避免 artifacts → script → profile → artifacts 循环 import。
 */

/** 判定可以引用的证据类型 */
export const EVIDENCE_TYPES = ['screenshot', 'dom', 'network', 'console', 'db'] as const;
export const EvidenceTypeSchema = z.enum(EVIDENCE_TYPES);
export type EvidenceType = z.infer<typeof EvidenceTypeSchema>;

// 模块名允许汉字、英文字母、数字和下划线；条款/用例 ID 以模块名为前缀，连字符是 ID 分隔符，因此模块标识本身不允许连字符。
export const MODULE_CHARS = '\\p{Script=Han}A-Za-z0-9_';

export const ClauseIdSchema = z.string().regex(new RegExp(`^[${MODULE_CHARS}]+-AC-\\d+$`, 'u'), '条款 id 形如 M09-AC-003');
export const CaseIdSchema = z.string().regex(new RegExp(`^[${MODULE_CHARS}]+-TC-\\d+$`, 'u'), '用例 id 形如 M09-TC-007');

export const SourceRefSchema = z.object({
  file: z.string().min(1),
  line: z.number().int().positive(),
  excerpt: z.string(),
});
