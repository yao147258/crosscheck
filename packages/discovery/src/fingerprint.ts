import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isSafeProjectPath } from './files';
import type { FileEntry } from './walk';

export interface FileFingerprint { path: string; bytes: number; hash: string }

/** 对登记文件逐个取内容 sha256，按路径排序保证稳定。 */
/** 不安全、符号链接或不可读的文件跳过：两次运行一致地跳过，不影响指纹比较。 */
export async function projectFileFingerprints(projectRoot: string, files: FileEntry[], signal?: AbortSignal): Promise<FileFingerprint[]> {
  const root = await realpath(projectRoot);
  const out: FileFingerprint[] = [];
  for (const file of [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
    signal?.throwIfAborted();
    if (!isSafeProjectPath(file.path)) continue;
    try {
      const abs = path.resolve(root, file.path.replaceAll('\\', '/'));
      const stat = await lstat(abs);
      if (stat.isSymbolicLink()) continue;
      const bytes = await readFile(abs);
      out.push({ path: file.path, bytes: bytes.byteLength, hash: createHash('sha256').update(bytes).digest('hex') });
    } catch { continue; }
  }
  return out;
}
