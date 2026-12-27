// Local OpenAI-compatible stream for the real Pi CLI. No external API calls.
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { splitAttachmentPrompt } from '../../packages/protocol/dist/index.js';

const model = 'test-attachments';
export const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function firstFile(messages) {
  const content = messages.find(m => m.role === 'user')?.content;
  const text = typeof content === 'string' ? content : content?.find(part => part.text)?.text;
  return splitAttachmentPrompt(text ?? '').files[0]?.path;
}

export function createAttachmentModel({ pauseThirdRequest = false } = {}) {
  const requests = [];
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const server = createServer((req, res) => {
    respond(req, res).catch(error => {
      if (res.headersSent) res.destroy(error);
      else res.writeHead(500).end('Fixture error: ' + error.message);
    });
  });

  async function respond(req, res) {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { messages, tools = [] } = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(messages);
    const read = requests.length === 1;
    const path = read ? firstFile(messages) : undefined;
    if (read && !path) throw new Error('Missing local test attachment');
    let action = read && { name: 'read', arguments: JSON.stringify({ path, limit: 1 }) };
    if (pauseThirdRequest && [4, 6].includes(requests.length)) {
      const names = tools.map(t => t.function.name);
      if (!names.includes('read_session')) throw new Error('Missing read_session in ' + names.join(', '));
      const sessionId = JSON.stringify(messages.filter(m => m.role === 'user').at(-1)).match(/sess-[\w-]+/)?.[0];
      if (!sessionId) throw new Error('No session ID');
      action = { name: 'read_session', arguments: JSON.stringify({ sessionId }) };
    }
    const turn = action ? { tool_calls: [{ index: 0, id: 'call_' + requests.length, type: 'function',
      function: action }] } : { content: 'received' };
    const paused = pauseThirdRequest && requests.length === 3;
    const parts = paused ? [{ content: 'before-break' }, { content: '-after-reconnect' }] : [turn];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const delta of [{ role: 'assistant' }, ...parts, {}]) {
      if (paused && delta === parts[1]) await wait;
      const final = !Object.keys(delta).length;
      const response = {
        id: 'test', model, created: Math.floor(Date.now() / 1000), object: 'chat.completion.chunk',
        ...(final ? { usage: {
          prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 40 }
        } } : {}),
        choices: [{ index: 0, delta, finish_reason: final ? (action ? 'tool_calls' : 'stop') : null }]
      };
      res.write('data: ' + JSON.stringify(response) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  }

  async function start(agentDir, { defaultTools } = {}) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
      providers: { loopback: {
        api: 'openai-completions', apiKey: 'local-only', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
        models: [{ id: model, name: model, reasoning: false, input: ['text', 'image'], contextWindow: 65536, maxTokens: 512,
          cost: { input: 2, output: 4, cacheRead: 1, cacheWrite: 2 } }]
      } }
    }));
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: 'loopback', defaultModel: model, defaultThinkingLevel: 'off', defaultTools,
      retry: { enabled: false }, images: { autoResize: false }
    }));
  }

  return {
    requests, release, start,
    stop() {
      release();
      server.close();
      server.closeAllConnections();
    }
  };
}
