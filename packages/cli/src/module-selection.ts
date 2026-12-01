import type { ArtifactStore } from '@crosscheck/core';

/** 返回模块选择错误文案；模块存在或未指定时返回 undefined。 */
export async function moduleSelectionError(
  artifacts: ArtifactStore, kind: 'requirements' | 'cases', module: string | undefined,
): Promise<string | undefined> {
  if (module === undefined) return undefined;
  const available = await artifacts.listModules(kind);
  if (available.includes(module)) return undefined;
  return `模块不存在：${module}${available.length ? `；可选模块：${available.join('、')}` : '；当前没有模块'}`;
}
