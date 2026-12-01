import { Box, Text, useInput } from 'ink';

export interface StepFailedProps {
  /** 失败阶段的标题，如“画像合成（auth.yaml）”。 */
  title: string;
  reason: string;
  detail: string;
  /** 多步骤合成才有跳过语义；单任务不渲染 S 选项。 */
  allowSkip: boolean;
  onDecision: (decision: 'retry' | 'skip' | 'abort') => void;
}

/** 模型阶段失败询问：红色显示失败原因（含 HTTP 状态码），R 重试 / S 跳过 / Esc 或 Ctrl+C 中断。 */
export function StepFailedForm({ title, reason, detail, allowSkip, onDecision }: StepFailedProps) {
  useInput((value, key) => {
    if (key.ctrl && value === 'c') { onDecision('abort'); return; }
    if (key.escape) { onDecision('abort'); return; }
    if (value === 'r' || value === 'R') onDecision('retry');
    if (allowSkip && (value === 's' || value === 'S')) onDecision('skip');
  });
  return <Box flexDirection="column" paddingX={1}>
    <Text bold>{title}未完成：</Text>
    <Text color="red">{reason}：{detail}</Text>
    <Text>{allowSkip ? 'R 重试该步骤 / S 跳过继续 / Esc 或 Ctrl+C 中断命令' : 'R 重试 / Esc 或 Ctrl+C 中断命令'}</Text>
  </Box>;
}
