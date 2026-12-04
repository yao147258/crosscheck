import type { Assertion } from '../schema/script';
import type { EngineResult, ExpectationStatus, Observation, ObservationAttempt, ReviewFinding } from '../schema/verdict';

/** 极简 jsonpath：仅支持 `$.a.b[0].c` 形态的点/下标路径（DSL 刻意不引入表达式语言） */
export function readJsonPath(value: unknown, path: string): { found: boolean; value: unknown } {
  if (!path.startsWith('$')) return { found: false, value: undefined };
  let current: unknown = value;
  // 两段式解析：先按 `.` 分段，再在段内提取 `[n]` 下标（段形如 `a`、`b[0]`、`b[0][1]`）
  for (const raw of path.slice(1).split('.')) {
    if (raw === '') continue;
    for (const part of raw.split('[').map((p) => p.endsWith(']') ? p.slice(0, -1) : p).filter((p) => p !== '')) {
      if (Array.isArray(current)) {
        const i = Number(part);
        if (!Number.isInteger(i) || i < 0) return { found: false, value: undefined };
        current = current[i];
      } else if (current !== null && typeof current === 'object') {
        current = (current as Record<string, unknown>)[part];
      } else {
        return { found: false, value: undefined };
      }
      if (current === undefined) return { found: false, value: undefined };
    }
  }
  return { found: true, value: current };
}

type CompareOutcome = { verdict: 'PASS' | 'FAIL' | 'UNRESOLVED'; detail: string };

/** 字符串化相等：观测值与期望都经 String() 归一后比较（2 与 '2' 视为相等） */
const looselyEqual = (a: unknown, b: unknown) => String(a) === String(b);

/** 按算子对观察值做纯代码比较；证据不充分返回 UNRESOLVED，绝不靠猜下结论 */
function compare(assertion: Assertion, obs: Observation): CompareOutcome {
  const expected = assertion.expected;
  switch (assertion.operator) {
    case 'exists':
      return { verdict: obs.kind === 'element' && obs.exists ? 'PASS' : 'FAIL', detail: `元素存在=${obs.kind === 'element' ? obs.exists : 'n/a'}` };
    case 'visible':
      return { verdict: obs.kind === 'element' && obs.visible ? 'PASS' : 'FAIL', detail: `元素可见=${obs.kind === 'element' ? obs.visible : 'n/a'}` };
    case 'text_equals':
    case 'text_contains':
    case 'text_matches': {
      // exists/visible 只看布尔；文本算子需要元素文本，缺失即证据不足
      if (obs.kind !== 'element' || obs.text === null) return { verdict: 'UNRESOLVED', detail: '元素文本缺失，无从比较' };
      if (assertion.operator === 'text_equals') {
        const eq = looselyEqual(obs.text, expected);
        return { verdict: eq ? 'PASS' : 'FAIL', detail: `文本「${obs.text}」 ${eq ? '=' : '≠'} 「${expected}」` };
      }
      if (assertion.operator === 'text_contains') {
        const contains = obs.text.includes(String(expected));
        return { verdict: contains ? 'PASS' : 'FAIL', detail: `文本「${obs.text}」${contains ? '含' : '不含'}「${expected}」` };
      }
      const re = new RegExp(String(expected), 'u');
      const matched = re.test(obs.text);
      return { verdict: matched ? 'PASS' : 'FAIL', detail: `文本「${obs.text}」${matched ? '匹配' : '不匹配'} /${expected}/u` };
    }
    case 'url_equals':
    case 'url_contains':
    case 'url_matches': {
      if (obs.kind !== 'url') return { verdict: 'UNRESOLVED', detail: '观察值不是页面地址' };
      const url = obs.url;
      if (assertion.operator === 'url_equals') return { verdict: url === String(expected) ? 'PASS' : 'FAIL', detail: `地址 ${url}` };
      if (assertion.operator === 'url_contains') {
        const contains = url.includes(String(expected));
        return { verdict: contains ? 'PASS' : 'FAIL', detail: `地址 ${url}${contains ? '含' : '不含'}「${expected}」` };
      }
      const re = new RegExp(String(expected), 'u');
      const matched = re.test(url);
      return { verdict: matched ? 'PASS' : 'FAIL', detail: `地址 ${url}${matched ? '匹配' : '不匹配'} /${expected}/u` };
    }
    case 'status_equals': {
      if (obs.kind !== 'http') return { verdict: 'UNRESOLVED', detail: '观察值不是 HTTP 响应' };
      const eq = obs.status === expected;
      return { verdict: eq ? 'PASS' : 'FAIL', detail: `HTTP ${obs.status} ${eq ? '=' : '≠'} ${expected}` };
    }
    case 'json_equals':
    case 'json_contains': {
      if (obs.kind !== 'http') return { verdict: 'UNRESOLVED', detail: '观察值不是 HTTP 响应' };
      // 响应体没有可用 JSON（非 JSON 响应/空体）时无从取值
      if (obs.json === null) return { verdict: 'UNRESOLVED', detail: '响应无可用 JSON' };
      const query = assertion.target.kind === 'http' ? assertion.target.query ?? '$' : '$';
      const found = readJsonPath(obs.json, query);
      if (!found.found) return { verdict: 'UNRESOLVED', detail: `jsonpath 未命中：${query}` };
      if (assertion.operator === 'json_equals') {
        const eq = looselyEqual(found.value, expected);
        return { verdict: eq ? 'PASS' : 'FAIL', detail: `路径取值 ${JSON.stringify(found.value)} ${eq ? '=' : '≠'} ${JSON.stringify(expected)}` };
      }
      const contains = JSON.stringify(found.value)?.includes(String(expected)) ?? false;
      return { verdict: contains ? 'PASS' : 'FAIL', detail: `路径取值${contains ? '含' : '不含'}「${expected}」` };
    }
    case 'row_count_equals': {
      if (obs.kind !== 'db') return { verdict: 'UNRESOLVED', detail: '观察值不是数据库查询' };
      const eq = obs.rows.length === expected;
      return { verdict: eq ? 'PASS' : 'FAIL', detail: `行数 ${obs.rows.length} ${eq ? '=' : '≠'} ${expected}` };
    }
    case 'value_equals': {
      if (obs.kind !== 'db') return { verdict: 'UNRESOLVED', detail: '观察值不是数据库查询' };
      // 截断结果可能丢失目标行，不能用于单元格结论
      if (obs.truncated) return { verdict: 'UNRESOLVED', detail: '查询结果被截断，不能用于单元格结论' };
      const row = obs.rows[assertion.target.kind === 'db' ? assertion.target.row ?? 0 : 0];
      const column = assertion.target.kind === 'db' ? assertion.target.column ?? '' : '';
      const cell = row?.[column];
      if (row === undefined || cell === undefined) return { verdict: 'UNRESOLVED', detail: `单元格 ${column} 缺失` };
      const eq = looselyEqual(cell, expected);
      return { verdict: eq ? 'PASS' : 'FAIL', detail: `单元格 ${column}=${String(cell)} ${eq ? '=' : '≠'} ${String(expected)}` };
    }
  }
}

/**
 * 确定性求值（§5.2）：模型永远不参与。attempt 为 undefined 表示断言的观测点未执行
 * （前序步骤失败被跳过）→ UNRESOLVED；观测动作失败 → ERROR；证据不充分 → UNRESOLVED；
 * 其余为纯代码比较得出的 PASS/FAIL。
 */
export function evaluateAssertion(assertion: Assertion, attempt: ObservationAttempt | undefined, evidenceIds: string[]): EngineResult {
  if (attempt === undefined) return { assertionId: assertion.id, verdict: 'UNRESOLVED', evidenceIds, detail: '观测点未执行（前序步骤失败或被跳过）' };
  if (!attempt.ok) return { assertionId: assertion.id, verdict: 'ERROR', evidenceIds, detail: attempt.reason };
  if (attempt.value.kind !== assertion.target.kind) {
    return { assertionId: assertion.id, verdict: 'UNRESOLVED', evidenceIds, detail: `观察值形态 ${attempt.value.kind} 与断言目标 ${assertion.target.kind} 不匹配` };
  }
  const outcome = compare(assertion, attempt.value);
  return { assertionId: assertion.id, verdict: outcome.verdict, evidenceIds, detail: outcome.detail };
}

/** 状态推导：reviewer 证据不足单向降级为 UNRESOLVED，其余与求值一致（与 run.ts 内联校验规则同义） */
export function deriveDeterministicStatus(engine: EngineResult, reviewFinding?: ReviewFinding): ExpectationStatus {
  const insufficient = reviewFinding?.perAssertion.some((a) => a.assertionId === engine.assertionId && a.evidenceSufficient === false) ?? false;
  return insufficient ? 'UNRESOLVED' : engine.verdict;
}
