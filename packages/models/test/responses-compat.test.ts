import { generateText } from 'ai';
import { describe, expect, it } from 'vitest';
import { builtinFactories } from '../src/index';

/** 模拟 GLM 等兼容端点：Responses 响应的 output_text 省略 annotations 字段。 */
function glmStyleResponse(): Response {
  return Response.json({
    id: 'resp_1',
    created_at: 1795862464,
    model: 'glm-test',
    object: 'response',
    output: [{
      type: 'message', role: 'assistant', id: 'msg_1',
      content: [{ type: 'output_text', text: '好的' }],
    }],
    status: 'completed',
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  }, { headers: { 'content-type': 'application/json' } });
}

describe('OpenAI 兼容端点 Responses 响应规范化', () => {
  it('output_text 缺少 annotations 时仍可解析（补空数组）', async () => {
    const model = builtinFactories.openai({
      name: 'glm', modelId: 'glm-test', apiKey: 'test-key',
      baseURL: 'https://open.bigmodel.example/api/paas/v4',
      fetch: async () => glmStyleResponse(),
    });
    const result = await generateText({ model, prompt: 'hi' });
    expect(result.text).toBe('好的');
  });
});
