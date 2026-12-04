import { escapeMarkup as esc } from './junit';
import type { Assertion, CaseResult, ExpectationResult } from '@crosscheck/core';
import type { ReportData, ReportEvidence } from './results';

const pre = (value: unknown) => `<pre>${esc(typeof value === 'string' ? value : JSON.stringify(value, null, 2))}</pre>`;
function renderEvidence({ record, bytes }: ReportEvidence): string {
  // 永不按采集 mime 执行 HTML/SVG；仅 PNG 签名通过后允许静态图片。
  const png = record.type === 'screenshot' && record.mime === 'image/png' && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  return `<details open><summary>${esc(record.time)} · ${esc(record.phase)} · ${esc(record.type)} · ${esc(record.id)}</summary><p>SHA-256 ${esc(record.digest)} · 已验证</p>${png ? `<img alt="${esc(record.id)} 的已保存截图证据" src="data:image/png;base64,${bytes.toString('base64')}">` : pre(bytes.toString('utf8'))}</details>`;
}

const locatorText = (l: { strategy: string; value: string }): string => l.strategy === 'text' || l.strategy === 'testId' || l.strategy === 'role' ? `${l.strategy}:${l.value}` : `${l.strategy}=${l.value}`;

/** scripted 断言的一行人读描述 */
const assertSummary = (a: Assertion): string => {
  const target = a.target.kind === 'element' ? `element ${locatorText(a.target.locator)}`
    : a.target.kind === 'url' ? 'url'
    : a.target.kind === 'http' ? `http ${a.target.request}${a.target.query ? ` ${a.target.query}` : ''}`
    : `db ${a.target.query}${a.target.column ? ` ${a.target.column}` : ''}`;
  return `[${target}] ${a.operator}${a.expected !== undefined ? ` ${String(a.expected)}` : ''}`;
};

/** deterministic 形态的求值明细：引擎裁决 + 说明 + 证据 id + 质量审查提示 */
const deterministicDetail = (e: Extract<ExpectationResult, { determination: 'deterministic' }>): string =>
  `<p>确定性求值 ${esc(e.engine.verdict)}</p>${pre(e.engine.detail)}${e.engine.evidenceIds.length ? `<p>证据 ${esc(e.engine.evidenceIds.join(', '))}</p>` : ''}${e.reviewFinding && (e.reviewFinding.perAssertion.some(a => !a.evidenceSufficient) || e.reviewFinding.scriptConcerns.length) ? `<p>质量提示（审查员意见，不改写确定性结果）</p>${pre({ perAssertion: e.reviewFinding.perAssertion, scriptConcerns: e.reviewFinding.scriptConcerns })}` : ''}`;

/** 用例级判定段：scripted 渲染引擎求值，ai/旧结果保持双方判断 */
const renderJudgements = (c: CaseResult): string => {
  const heading = c.mode === 'scripted' ? '确定性判定' : '双方判断';
  const body = c.expectations.map(e => e.determination === 'deterministic'
    ? `<details open><summary>${esc(e.expectationId)} / ${e.status}</summary>${deterministicDetail(e)}</details>`
    : `<details open><summary>${esc(e.expectationId)} / ${e.status}</summary><p>执行方</p>${pre(e.executor ?? '没有有效判断')}<p>独立复核方</p>${pre(e.reviewer ?? '没有有效判断')}</details>`).join('');
  return `<h3>${heading}</h3>${body}`;
};

export function renderHtml(data: ReportData): string {
  const { result, display, evidence } = data;
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; object-src 'none'"><title>验收卷宗 ${esc(result.manifest.runId)}</title><style>
:root{color-scheme:light;--ground:#eaf0f5;--paper:#fff;--ink:#233646;--muted:#536878;--line:#c7d3dd;--accent:#235987}*{box-sizing:border-box}body{margin:0;background:var(--ground);color:var(--ink);font:16px/1.7 "Segoe UI","Microsoft YaHei",sans-serif;padding:32px 20px}main{max-width:1100px;margin:auto}header{border-left:7px solid var(--accent);padding:8px 24px;margin-bottom:32px}h1{font-size:2rem;margin:0}h2{font-size:1.35rem;margin:0 0 16px}h3{font-size:1.1rem;margin:24px 0 10px}p{margin:8px 0;overflow-wrap:anywhere}.muted{color:var(--muted)}section{background:var(--paper);padding:28px;margin:20px 0;border:1px solid var(--line);border-radius:5px}.status{display:inline-block;padding:2px 12px;border:1px solid currentColor;font-weight:700;border-radius:3px}.PASS{color:#226544}.FAIL{color:#a12232}.DISPUTED,.UNCLEAR,.UNRESOLVED,.ERROR,.BLOCKED{color:#79500d}nav{display:flex;flex-wrap:wrap;gap:12px;margin:20px 0}a{color:var(--accent)}a:focus-visible,summary:focus-visible{outline:3px solid var(--accent);outline-offset:4px}.table{overflow-x:auto}table{border-collapse:collapse;width:100%;text-align:left}th,td{border-bottom:1px solid var(--line);padding:12px;vertical-align:top;min-width:110px}th{background:var(--ground)}pre{white-space:pre-wrap;overflow-wrap:anywhere;max-width:100%;font:13px/1.65 Consolas,monospace;background:var(--ground);padding:16px;border-radius:3px}details{border-top:1px solid var(--line);padding:14px 0}summary{cursor:pointer;overflow-wrap:anywhere}img{max-width:100%;height:auto}dl{display:grid;grid-template-columns:auto 1fr;gap:6px 20px}dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere}@media(max-width:600px){body{padding-block:16px}section{padding:16px}header{padding-left:16px}dl{display:block}dd{margin-bottom:12px}}
</style></head><body><main><header><h1>验收卷宗</h1><p class="muted">本地离线记录，只解释本次保存的历史快照与已验证证据。</p><p><span class="status ${result.status}">${result.status}</span> ${result.status === 'FAIL' ? '疑似 bug，待人工复核' : '保留双方原始判断，不替代人工确认'}</p><p>${esc(result.manifest.runId)}</p></header><section id="overview"><h2>运行总览</h2><dl><dt>环境</dt><dd>${esc(result.manifest.environment)}</dd><dt>运行状态</dt><dd>${esc(result.manifest.status)}</dd><dt>开始 / 结束</dt><dd>${esc(result.manifest.start)} / ${esc(result.manifest.end ?? '尚未结束')}</dd><dt>用例</dt><dd>${result.cases.length} 项${result.cases.length ? '' : '，空选择不是通过'}</dd><dt>用量</dt><dd>输入 ${result.usage.inputTokens} / 输出 ${result.usage.outputTokens} tokens；费用 ${result.usage.pricingKnown ? result.usage.cost : '未知（不是 0）'}</dd><dt>预算消耗</dt><dd>${result.budget.steps} 步 / ${result.budget.tokens} tokens / ${result.budget.elapsedMs} ms</dd></dl><nav>${result.cases.map(c => `<a href="#${esc(c.caseId)}">${esc(c.caseId)} ${c.status}</a>`).join('')}</nav></section>${result.cases.map(c => {
    const tc = display.cases.find(tc => tc.id === c.caseId)!;
    const items = evidence.get(c.caseId) ?? [];
    return `<section id="${esc(c.caseId)}"><h2>${esc(c.caseId)} <span class="status ${c.status}">${c.status}</span></h2><p>尝试 ${c.attempt} · ${c.complete ? '完整提交' : '未完成，恢复将新建尝试'} · ${c.mode === 'scripted' ? '确定性裁决' : '双模型裁决'}</p>${c.status === 'FAIL' ? '<p>疑似 bug，待人工复核；不自动修改需求条款。</p>' : ''}${c.reason ? `<p>${esc(c.reason)}</p>` : ''}${c.stepErrors?.length ? `<h3>步骤失败</h3>${pre(c.stepErrors)}` : ''}<h3>条款 / 预期矩阵</h3><div class="table"><table><thead><tr><th>已确认条款与出处</th><th>预期 / 所需证据</th><th>原状态</th></tr></thead><tbody>${tc.expectations.map(expected => `<tr><td>${tc.covers.map(id => { const clause = display.clauses.find(clause => clause.id === id)!; return `<p>${esc(clause.id)} ${esc(clause.text)}</p><p class="muted">${esc(clause.source.file)}:${clause.source.line} ${esc(clause.source.excerpt)}</p>`; }).join('')}</td><td>${esc(expected.id)} ${esc(expected.text)}<p>${'assert' in expected ? `断言 ${esc(assertSummary(expected.assert))}` : expected.evidence.map(esc).join(', ')}</p></td><td>${esc(c.expectations.find(e => e.expectationId === expected.id)?.status ?? '未完成')}</td></tr>`).join('')}</tbody></table></div>${renderJudgements(c)}<h3>证据时间线</h3>${items.some(item => item.record.type === 'screenshot' && item.record.mime === 'image/png') ? '' : '<p>无截图证据</p>'}<p class="muted">本阶段执行不采集截图，浏览器工具暂缓；历史 PNG 只作已保存证据静态显示。</p>${items.map(item => item.record.type === 'network' ? `<p>${esc(item.record.time)} · ${esc(item.record.phase)} · network · ${esc(item.record.id)} · SHA-256 ${esc(item.record.digest)} · 已验证（正文见请求 / 响应）</p>` : renderEvidence(item)).join('') || '<p>无已保存证据</p>'}<h3>请求 / 响应</h3><p class="muted">已保存 HAR 请求与响应按文本展示，不执行响应 HTML/SVG。</p>${items.filter(item => item.record.type === 'network').map(item => `<details data-network open><summary>${esc(item.record.phase)} · ${esc(item.record.id)}</summary>${pre(item.bytes.toString('utf8'))}</details>`).join('') || '<p>无网络证据</p>'}<h3>用量与低可靠提示</h3><p>费用：${c.usage.pricingKnown ? c.usage.cost : '未知'}；模型尝试 ${c.reliability.attempts} 次</p>${pre(c.reliability.errors.length ? c.reliability.errors : '无已记录低可靠分类，不代表真实厂商质量已验证')}<h3>夹具建议</h3>${pre(c.suggestions.length ? c.suggestions : '无建议')}<h3>漂移提示</h3>${pre(c.drift.length ? c.drift : '无已记录漂移提示')}<p class="muted">漂移不是业务结论，不覆盖 FAIL / DISPUTED。</p></section>`;
  }).join('')}<footer><p>静态离线报告；无脚本、无 CDN、无外部请求。历史快照是脱敏展示，不可作为恢复执行输入。</p></footer></main></body></html>\n`;
}
