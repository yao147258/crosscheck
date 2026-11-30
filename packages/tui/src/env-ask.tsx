import { ProfileNameSchema, type UserEnvironmentInput } from '@crosscheck/core';
import { Box, Text, useInput } from 'ink';
import { useState } from 'react';

export interface EnvAskProps {
  candidates: string[];
  onSubmit: (environments: UserEnvironmentInput[]) => void;
  onCancel: () => void;
  onAbort: () => void;
}

const isHttpUrl = (value: string) => {
  try { const url = new URL(value); return url.protocol === 'http:' || url.protocol === 'https:'; } catch { return false; }
};

/** environments 缺失时的顺序询问：选/输 baseURL → 名称 → 健康检查 → 继续/提交。Esc 跳过，Ctrl+C 中断。 */
export function EnvAskForm({ candidates, onSubmit, onCancel, onAbort }: EnvAskProps) {
  const [stage, setStage] = useState<'url' | 'name' | 'health' | 'more'>('url');
  const [collected, setCollected] = useState<UserEnvironmentInput[]>([]);
  const [baseURL, setBaseURL] = useState('');
  const [name, setName] = useState('localhost');
  const [healthcheck, setHealthcheck] = useState('');
  const [input, setInput] = useState('');
  const [index, setIndex] = useState(0);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string>();
  useInput((value, key) => {
    if (key.ctrl && value === 'c') { onAbort(); return; }
    if (key.escape) { onCancel(); return; }
    const typeChar = (text: string) => { if (key.backspace || key.delete) setInput(text.slice(0, -1)); else if (value && !key.ctrl && !key.meta) setInput(text + value); };
    if (stage === 'url') {
      if (editing) {
        if (key.return) {
          if (!isHttpUrl(input.trim())) { setError('baseURL 必须是 http/https URL'); return; }
          setError(undefined); setBaseURL(input.trim()); setHealthcheck(input.trim()); setInput(''); setEditing(false); setStage('name');
          return;
        }
        typeChar(input); return;
      }
      if (candidates.length && (key.upArrow || key.downArrow)) { setIndex((index + (key.upArrow ? -1 : 1) + candidates.length) % candidates.length); return; }
      if (key.return && candidates.length) { const picked = candidates[index]!; setBaseURL(picked); setHealthcheck(picked); setStage('name'); return; }
      if (value === 'e' || value === 'E') { setEditing(true); setInput(''); return; }
      return;
    }
    if (stage === 'name') {
      if (key.return) {
        const candidate = input.trim() || name;
        if (!ProfileNameSchema.safeParse(candidate).success) { setError('名称只能包含字母、数字、下划线、点和短横线'); return; }
        setError(undefined); setName(candidate); setInput(''); setStage('health'); return;
      }
      typeChar(input); return;
    }
    if (stage === 'health') {
      if (key.return) {
        const candidate = input.trim() || healthcheck;
        if (!isHttpUrl(candidate)) { setError('healthcheck 必须是 http/https URL'); return; }
        setError(undefined); setInput(''); setStage('more'); return;
      }
      typeChar(input); return;
    }
    // more：继续添加或提交
    const current = { name, baseURL, healthcheck: healthcheck || baseURL };
    if (value === 'y' || value === 'Y') {
      setCollected([...collected, current]);
      setBaseURL(''); setName('localhost'); setHealthcheck(''); setInput(''); setIndex(0); setEditing(false); setStage('url');
      return;
    }
    if (key.return || value === 'n' || value === 'N') { onSubmit([...collected, current]); }
  });
  return <Box flexDirection="column" paddingX={1}>
    <Text bold>补充环境信息：environments 为空，无法自动生成（Esc 跳过，Ctrl+C 中断命令）</Text>
    {stage === 'url' && !editing && <Box flexDirection="column">
      <Text>选择 baseURL（↑/↓ 选择，Enter 选用；E 手动输入）：</Text>
      {candidates.map((candidate, i) => <Text key={candidate} bold={i === index} color={i === index ? 'white' : 'gray'}>{`${i === index ? '› ' : '  '}${candidate}`}</Text>)}
    </Box>}
    {stage === 'url' && editing && <Text>baseURL：{input || '（输入 http/https URL 后 Enter）'}</Text>}
    {stage === 'name' && <Text>环境名称：{input || `${name}（Enter 使用默认）`}</Text>}
    {stage === 'health' && <Text>健康检查：{input || `${healthcheck}（Enter 使用默认）`}</Text>}
    {stage === 'more' && <Text>已登记 {name} → {baseURL}；继续添加下一个环境？Y 继续 / N 或 Enter 提交</Text>}
    {error && <Text color="red">{error}</Text>}
  </Box>;
}
