import { createServer } from 'node:http';

export async function startMockApi() {
  const state = { requests: [], chats: [], operations: new Map() };
  let counter = 0;
  const model = {
    id: 'zuv-test',
    object: 'model',
    owned_by: 'ninetwos-test',
    pricing: {
      currency: 'USD',
      input_per_million_tokens: '1.00',
      output_per_million_tokens: '2.00',
    },
    capabilities: {
      version: '1',
      limits: {
        context_window: { profile: 1000, serving: 1000, effective: 1000 },
        max_output_tokens: { profile: 321, serving: 321, effective: 321, recommended: 321 },
      },
      features: {
        streaming: true,
        cancellation: true,
        execution_lookup: true,
        tool_calls: false,
        reasoning_effort: null,
      },
    },
  };
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString('utf8');
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    state.requests.push({ method: request.method, path: url.pathname, body });
    const send = (status, value, headers = {}) => {
      const text = JSON.stringify(value);
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(text);
    };
    if (request.method === 'GET' && url.pathname === '/v1/models') {
      send(200, { object: 'list', data: [model] });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/v1/usage') {
      const records = [...state.operations.values()].map((entry) => ({
        id: `meter-${entry.completion.id}`,
        execution_id: entry.completion.id,
        model: { id: 'zuv-test', name: 'Zuv Test' },
        usage: { input_tokens: entry.completion.usage.prompt_tokens, output_tokens: entry.completion.usage.completion_tokens, total_tokens: entry.completion.usage.total_tokens },
        finish_reason: 'stop',
        outcome: 'completed',
        price: model.pricing,
        evidence: {
          digest: 'digest',
          model_revision: 'model-rev',
          tokenizer_revision: 'tokenizer-rev',
          price_revision: 'price-rev',
        },
        created_at: new Date().toISOString(),
      }));
      send(200, {
        object: 'list',
        summary: {
          requests: records.length,
          input_tokens: 12 * records.length,
          output_tokens: 7 * records.length,
          measured: records.length,
          errors: 0,
          completed: records.length,
          cancelled: 0,
          infrastructure_failures: 0,
        },
        data: records,
      });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const key = String(request.headers['idempotency-key'] ?? '');
      const existing = state.operations.get(key);
      if (existing) {
        if (existing.body !== body) {
          send(409, { error: { code: 'idempotency_conflict', message: 'conflict' } });
          return;
        }
        send(200, existing.completion, { 'x-request-id': existing.completion.id });
        return;
      }
      counter += 1;
      const id = `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
      const completion = {
        id,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'zuv-test',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: JSON.stringify({
                summary: 'Built artifact review.',
                findings: [
                  {
                    severity: 'medium',
                    title: 'Built finding',
                    file: 'src/a.ts',
                    start_line: 1,
                    end_line: 1,
                    confidence: 'high',
                    evidence: 'Built evidence.',
                    remediation: 'Built remediation.',
                  },
                ],
              }),
            },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
      };
      state.operations.set(key, { body, completion });
      state.chats.push({ key, body });
      send(200, completion, { 'x-request-id': id });
      return;
    }
    send(404, { error: { code: 'not_found', message: 'not found' } });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export function parseGithubOutput(text) {
  const output = {};
  const pattern = /^([^<\n]+)<<([^\n]+)\n([\s\S]*?)\n\2$/gm;
  for (const match of text.matchAll(pattern)) output[match[1]] = match[3];
  return output;
}
