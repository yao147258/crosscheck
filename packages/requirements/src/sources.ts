import {
  ClauseSchema,
  isModuleFileName,
  isModuleName,
  isReservedModuleName,
  normalizeModuleName,
  type Clause,
} from '@crosscheck/core';
import { z } from 'zod';

export interface RequirementDocument {
  file: string;
  text: string;
}

const MEBIBYTE = 1024 * 1024;
const normalizeNewlines = (text: string): string => text.replace(/\r\n/g, '\n');

/** 校验并规范化需求文档来源与内容，供单模块与多模块提取共用。 */
export function prepareRequirementDocuments(documents: RequirementDocument[]): RequirementDocument[] {
  if (!Array.isArray(documents) || documents.length === 0) throw new Error('需求文档不能为空');

  const files = new Set<string>();
  let total = 0;
  return documents.map((document) => {
    if (!document || typeof document.file !== 'string' ||
        document.file.includes('\\') || document.file.includes('\0') ||
        /^[A-Za-z]:/.test(document.file) ||
        document.file.split('/').some((part) => part === '' || part === '.' || part === '..')) {
      throw new Error('文档来源标识不合法');
    }
    if (files.has(document.file)) throw new Error('文档来源标识重复');
    files.add(document.file);
    if (typeof document.text !== 'string' || document.text.length === 0) throw new Error('文档内容不能为空');
    const size = Buffer.byteLength(document.text, 'utf8');
    total += size;
    if (size > MEBIBYTE || total > 2 * MEBIBYTE) throw new Error('文档大小超出限制');
    return { file: document.file, text: normalizeNewlines(document.text) };
  });
}

export function prepareDocuments(module: string, documents: RequirementDocument[]): RequirementDocument[] {
  if (!isModuleName(normalizeModuleName(module))) throw new Error('模块名不合法');
  return prepareRequirementDocuments(documents);
}

/** 校验一组条款的 ID 前缀、唯一性以及来源行与摘录是否与输入文档一致。 */
function addClauseIssues(
  module: string,
  texts: Map<string, string>,
  clauses: Clause[],
  ctx: z.RefinementCtx,
  base: (string | number)[],
): void {
  const seen = new Set<string>();
  clauses.forEach((clause, index) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path: [...base, index, ...path], message });
    if (seen.has(clause.id)) issue(['id'], '条款 ID 重复');
    seen.add(clause.id);
    if (!clause.id.startsWith(`${module}-AC-`)) issue(['id'], '条款 ID 不属于指定模块');
    const { file, line } = clause.source;
    const text = texts.get(file);
    if (text === undefined) { issue(['source', 'file'], '来源文件不在输入文档中'); return; }
    const lines = text.split('\n');
    if (!Number.isInteger(line) || line < 1 || line > lines.length) { issue(['source', 'line'], '来源行号越界'); return; }
    const excerpt = normalizeNewlines(clause.source.excerpt);
    const start = lines.slice(0, line - 1).reduce((offset, value) => offset + value.length + 1, 0);
    const position = excerpt.length ? text.indexOf(excerpt, start) : -1;
    if (position < start || position >= start + lines[line - 1]!.length) issue(['source', 'excerpt'], '摘录必须从指定行内开始并与原文一致');
  });
}

export function clausesForDocuments(module: string, documents: RequirementDocument[]): z.ZodType<Clause[]> {
  const name = normalizeModuleName(module);
  const texts = new Map(prepareDocuments(name, documents).map(({ file, text }) => [file, text]));
  return z.array(ClauseSchema).superRefine((clauses, ctx) => {
    addClauseIssues(name, texts, clauses, ctx, []);
  }).transform((clauses) => clauses.map((clause) => ({
    ...clause,
    source: { ...clause.source, excerpt: normalizeNewlines(clause.source.excerpt) },
  })));
}

export interface ModuleDraft {
  module: string;
  clauses: Clause[];
}

export interface ModuleDrafts {
  modules: ModuleDraft[];
  suggestedRetire?: string[];
}

/** 构造按模块分组的多模块条款输出 schema；模块名严格校验，建议退役的模块名按文件名规则校验。 */
export function modulesForDocuments(documents: RequirementDocument[]): z.ZodType<ModuleDrafts> {
  const prepared = prepareRequirementDocuments(documents);
  const texts = new Map(prepared.map(({ file, text }) => [file, text]));
  return z.object({
    modules: z.array(z.object({ module: z.string(), clauses: z.array(ClauseSchema) })),
    suggestedRetire: z.array(z.string()).optional(),
  }).superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.modules.forEach((entry, index) => {
      const module = normalizeModuleName(entry.module);
      const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path: ['modules', index, ...path], message });
      if (!isModuleName(module) || isReservedModuleName(module)) issue(['module'], `模块名不合法：${entry.module}`);
      else if (seen.has(module)) issue(['module'], `模块名重复：${module}`);
      seen.add(module);
      if (entry.clauses.length === 0) issue(['clauses'], '模块至少需要一条条款');
      addClauseIssues(module, texts, entry.clauses, ctx, ['modules', index, 'clauses']);
    });
    const retire = new Set<string>();
    value.suggestedRetire?.forEach((raw, index) => {
      const module = normalizeModuleName(raw);
      // 历史模块名允许内部连字符，按文件名规则校验；保留字仍不可作为模块名。
      if (!isModuleFileName(module) || isReservedModuleName(module)) ctx.addIssue({ code: 'custom', path: ['suggestedRetire', index], message: `模块名不合法：${raw}` });
      else if (retire.has(module)) ctx.addIssue({ code: 'custom', path: ['suggestedRetire', index], message: `模块名重复：${module}` });
      retire.add(module);
    });
  }).transform((value) => ({
    modules: value.modules.map((entry) => ({
      module: normalizeModuleName(entry.module),
      clauses: entry.clauses.map((clause) => ({ ...clause, source: { ...clause.source, excerpt: normalizeNewlines(clause.source.excerpt) } })),
    })),
    ...(value.suggestedRetire === undefined ? {} : { suggestedRetire: value.suggestedRetire.map(normalizeModuleName) }),
  }));
}
