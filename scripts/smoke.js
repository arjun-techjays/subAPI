import { loadConfig } from '../src/config.js';

const config = await loadConfig();
const base = process.env.SUBAPI_TEST_URL || `http://127.0.0.1:${config.port}`;
const model = process.argv[2] || 'local';
try {
  const response = await fetch(`${base.replace(/\/$/, '')}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}) },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with exactly: subapi-ok' }] }),
    signal: AbortSignal.timeout(config.timeoutMs + 5000),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error?.message || `HTTP ${response.status}`);
  if (!body.choices?.[0]?.message?.content?.includes('subapi-ok')) throw new Error('Model response did not contain the expected marker.');
  console.log(`${model}: end-to-end request passed.`, body.usage ?? '(usage unavailable)');
} catch (error) { console.error(`Smoke test failed: ${error.message}`); process.exitCode = 1; }
