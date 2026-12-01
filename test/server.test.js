import test, { after } from 'node:test';
import http from 'node:http';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { createServer } from '../src/server.js';
import { runProvider } from '../src/providers.js';
import { createHttpClient } from './http-client.js';

const fixture = fileURLToPath(new URL('./fixtures/cli.mjs', import.meta.url));
await chmod(fixture, 0o755);
const sandboxDir = await mkdtemp(join(tmpdir(), 'subapi-test-'));
after(() => rm(sandboxDir, { recursive: true, force: true }));
const baseConfig = await loadConfig({ SUBAPI_PORT: '0', SUBAPI_CODEX_BIN: fixture, SUBAPI_CLAUDE_BIN: fixture, SUBAPI_SANDBOX_DIR: sandboxDir });
const tools = [{ type: 'function', function: { name: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }];

async function setup(t, overrides = {}, options = {}) {
  const logs = [];
  const app = createServer({ ...baseConfig, ...overrides }, { logger: entry => logs.push(entry), ...options });
  const tcp = process.env.SUBAPI_TEST_TRANSPORT === 'tcp';
  const address = tcp ? await app.listen() : { port: 8787 };
  t.after(() => app.close());
  const base = `http://127.0.0.1:${address.port}`;
  const fetch = tcp ? globalThis.fetch : createHttpClient(app.server);
  const post = (body, extra = {}) => fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(overrides.apiKey ? { Authorization: `Bearer ${overrides.apiKey}` } : {}) },
    body: JSON.stringify({ model: 'codex', messages: [{ role: 'user', content: 'hi' }], ...body }), ...extra,
  });
  return { app, base, post, logs, fetch };
}
const events = text => text.split('\n').filter(l => l.startsWith('data: ')).map(l => l.slice(6)).filter(l => l !== '[DONE]').map(JSON.parse);

for (const provider of ['codex', 'claude']) {
  test(`${provider}: real subprocess -> non-streaming HTTP response`, async t => {
    const { post, logs } = await setup(t);
    const response = await post({ model: provider });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.choices[0].message.content, 'Hello 🌍');
    assert.equal(body.choices[0].finish_reason, 'stop');
    assert.equal(body.usage.total_tokens, provider === 'codex' ? 25 : 21);
    assert.doesNotMatch(JSON.stringify(body), /PRIVATE/);
    assert.doesNotMatch(JSON.stringify(logs), /Hello|hi|PRIVATE/);
  });

  test(`${provider}: SSE output has stable IDs, no duplication, usage, and DONE`, async t => {
    const { post } = await setup(t);
    const response = await post({ model: provider, stream: true, stream_options: { include_usage: true } });
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const text = await response.text();
    const chunks = events(text);
    assert.equal(chunks.map(c => c.choices?.[0]?.delta?.content ?? '').join(''), 'Hello 🌍');
    assert.equal(new Set(chunks.map(c => c.id)).size, 1);
    assert.equal(chunks.at(-2).choices[0].finish_reason, 'stop');
    assert.equal(chunks.at(-1).choices.length, 0);
    assert.ok(chunks.at(-1).usage.total_tokens > 0);
    assert.ok(text.endsWith('data: [DONE]\n\n'));
  });

  test(`${provider}: structured output is buffered and parsed`, async t => {
    const { post } = await setup(t);
    const response = await post({ model: provider, stream: true, messages: [{ role: 'user', content: 'MOCK_JSON' }], response_format: { type: 'json_schema', json_schema: { name: 'result', schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false } } } });
    const content = events(await response.text()).map(c => c.choices?.[0]?.delta?.content ?? '').join('');
    assert.deepEqual(JSON.parse(content), { ok: true });
  });

  test(`${provider}: application function calls and results round trip`, async t => {
    const { post } = await setup(t);
    const first = await (await post({ model: provider, tools, tool_choice: 'required', messages: [{ role: 'user', content: 'MOCK_TOOL' }] })).json();
    assert.equal(first.choices[0].finish_reason, 'tool_calls');
    const message = first.choices[0].message;
    assert.equal(message.tool_calls[0].function.name, 'weather');
    const second = await (await post({ model: provider, messages: [{ role: 'user', content: 'Weather?' }, message, { role: 'tool', tool_call_id: message.tool_calls[0].id, content: 'MOCK_TOOL_RESULT sunny' }] })).json();
    assert.equal(second.choices[0].message.content, 'It is sunny in Kochi.');
  });

  test(`${provider}: rate-limit errors do not become successful completions`, async t => {
    const { post } = await setup(t);
    const response = await post({ model: provider, messages: [{ role: 'user', content: 'MOCK_FAILURE' }] });
    assert.equal(response.status, 429);
    assert.equal((await response.json()).error.code, 'provider_rate_limit');
    const unpaused = await setup(t, { limitPauseMs: 0 });
    const streamed = await unpaused.post({ model: provider, stream: true, messages: [{ role: 'user', content: 'MOCK_FAILURE' }] });
    assert.ok(events(await streamed.text()).some(e => e.error?.code === 'provider_rate_limit'));
  });

  test(`${provider}: a usage limit pauses the provider until reset without launching more CLIs`, async t => {
    let launches = 0;
    const { post, logs, fetch, base } = await setup(t, {}, { provider: async (...args) => { launches++; return runProvider(...args); } });
    const first = await post({ model: provider, messages: [{ role: 'user', content: 'MOCK_LIMIT' }] });
    assert.equal(first.status, 429);
    assert.equal((await first.json()).error.code, 'provider_rate_limit');
    for (const body of [{}, { stream: true }]) {
      const paused = await post({ model: provider, ...body });
      assert.equal(paused.status, 429);
      const retryAfter = Number(paused.headers.get('retry-after'));
      // Claude reports the reset (~1h); Codex falls back to SUBAPI_LIMIT_PAUSE_MS (15 min).
      if (provider === 'claude') assert.ok(retryAfter > 3500 && retryAfter <= 3606, String(retryAfter));
      else assert.ok(retryAfter > 890 && retryAfter <= 900, String(retryAfter));
      assert.match((await paused.json()).error.message, /paused until/);
    }
    assert.equal(launches, 1);
    const other = provider === 'claude' ? 'codex' : 'claude';
    assert.equal((await post({ model: other })).status, 200); // only the limited provider pauses
    const health = await (await fetch(`${base}/health`)).json();
    assert.ok(health.paused_providers[provider].paused_until);
    assert.equal(health.paused_providers[other], undefined);
    assert.ok(logs.some(l => l.event === 'provider_paused' && l.provider === provider));
  });
}

test('a request billed to extra usage pauses Claude unless SUBAPI_ALLOW_EXTRA_USAGE is set', async t => {
  const { post } = await setup(t);
  const billed = await post({ model: 'claude', messages: [{ role: 'user', content: 'MOCK_OVERAGE' }] });
  assert.equal(billed.status, 200); // already billed; the answer is still returned
  const paused = await post({ model: 'claude' });
  assert.equal(paused.status, 429);
  assert.match((await paused.json()).error.message, /extra usage/);
  const allowed = await setup(t, { allowExtraUsage: true });
  assert.equal((await allowed.post({ model: 'claude', messages: [{ role: 'user', content: 'MOCK_OVERAGE' }] })).status, 200);
  assert.equal((await allowed.post({ model: 'claude' })).status, 200);
});

test('switching the CLI to another account lifts the pause automatically', async t => {
  let account = 'old-account';
  const { post, logs } = await setup(t, {}, { identify: async () => account, identityTtlMs: 0 });
  assert.equal((await post({ model: 'claude', messages: [{ role: 'user', content: 'MOCK_LIMIT' }] })).status, 429);
  await new Promise(resolve => setImmediate(resolve)); // let the pause record the account
  assert.equal((await post({ model: 'claude' })).status, 429); // same account: still paused
  account = 'new-account';
  assert.equal((await post({ model: 'claude' })).status, 200);
  assert.ok(logs.some(l => l.event === 'provider_resumed' && l.reason === 'account_changed'));
});

test('an unknown account never lifts the pause; POST /admin/resume does', async t => {
  let account = 'old-account';
  const { post, fetch, base } = await setup(t, {}, { identify: async () => account, identityTtlMs: 0 });
  assert.equal((await post({ model: 'claude', messages: [{ role: 'user', content: 'MOCK_LIMIT' }] })).status, 429);
  await new Promise(resolve => setImmediate(resolve));
  account = undefined; // e.g. logged out or auth status failed
  assert.equal((await post({ model: 'claude' })).status, 429);
  assert.equal((await fetch(`${base}/admin/resume?provider=bogus`, { method: 'POST' })).status, 400);
  assert.equal((await fetch(`${base}/admin/resume`)).status, 405);
  const resumed = await (await fetch(`${base}/admin/resume?provider=claude`, { method: 'POST' })).json();
  assert.deepEqual(resumed.resumed, ['claude']);
  assert.deepEqual(resumed.paused_providers, {});
  assert.equal((await post({ model: 'claude' })).status, 200);
});

test('the pause expires and the next request probes the CLI again', async t => {
  const { post } = await setup(t, { limitPauseMs: 50 });
  assert.equal((await post({ model: 'codex', messages: [{ role: 'user', content: 'MOCK_LIMIT' }] })).status, 429);
  assert.equal((await post({ model: 'codex' })).status, 429);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal((await post({ model: 'codex' })).status, 200);
});

test('auth, model listing, CORS, Host checks, and unsupported routes', async t => {
  const { base, fetch } = await setup(t, { apiKey: 'a'.repeat(32), corsOrigins: ['http://localhost:3000'] });
  assert.equal((await fetch(`${base}/v1/models`)).status, 401);
  const headers = { Authorization: `Bearer ${'a'.repeat(32)}` };
  assert.equal((await (await fetch(`${base}/v1/models`, { headers })).json()).data.length, 3);
  assert.equal((await fetch(`${base}/v1/responses`, { headers })).status, 501);
  assert.equal((await fetch(`${base}/health`, { headers: { ...headers, Origin: 'http://evil.test' } })).status, 403);
  const preflight = await fetch(`${base}/v1/chat/completions`, { method: 'OPTIONS', headers: { Origin: 'http://localhost:3000' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:3000');
  const local = await setup(t);
  // fetch() over a real socket always sends the true Host header, so use node:http for a forged one.
  const forgedHost = process.env.SUBAPI_TEST_TRANSPORT === 'tcp'
    ? await new Promise((resolve, reject) => http.get(`${local.base}/health`, { headers: { Host: 'evil.test' } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject))
    : (await local.fetch(`${local.base}/health`, { headers: { Host: 'evil.test' } })).status;
  assert.equal(forgedHost, 403);
});

test('invalid JSON, oversized bodies, and unsupported parameters fail before launching a CLI', async t => {
  let calls = 0;
  const { post } = await setup(t, { maxBodyBytes: 256 }, { provider: async () => { calls++; } });
  assert.equal((await post({}, { body: '{bad' })).status, 400);
  assert.equal((await post({ temperature: 0 })).status, 400);
  assert.equal((await post({ messages: [{ role: 'user', content: 'x'.repeat(500) }] })).status, 413);
  assert.equal((await post({}, { headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal(calls, 0);
});

test('missing executable, malformed events, output limit, and timeout return useful errors', async t => {
  const missing = await setup(t, { binaries: { codex: '/nonexistent/subapi-fixture' } });
  assert.equal((await missing.post({})).status, 503);
  const normal = await setup(t, { timeoutMs: 200, maxOutputBytes: 2048 });
  for (const [marker, code] of [['MOCK_BAD_JSON', 'invalid_provider_output'], ['MOCK_OVERFLOW', 'output_limit'], ['MOCK_TIMEOUT', 'provider_timeout']]) {
    const response = await normal.post({ messages: [{ role: 'user', content: marker }] });
    assert.equal((await response.json()).error.code, code);
  }
  assert.equal((await normal.post({})).status, 200, 'slot released after errors');
});

test('concurrency rejects extra requests and disconnect cancels the child', async t => {
  const { post } = await setup(t, { maxConcurrency: 1, maxQueue: 0, timeoutMs: 5000 });
  const controller = new AbortController();
  const first = await post({ stream: true, messages: [{ role: 'user', content: 'MOCK_TIMEOUT' }] }, { signal: controller.signal });
  assert.equal(first.status, 200);
  assert.equal((await post({})).status, 429);
  controller.abort();
  await assert.rejects(first.text());
  // Wait for the OS to deliver SIGTERM and close the process; bound retries to 1s.
  let response;
  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    response = await post({});
    if (response.status !== 429) break;
    await response.text();
  }
  assert.equal(response.status, 200);
  await response.text();
});

test('tool SSE returns indexed calls without leaking its JSON envelope', async t => {
  const { post } = await setup(t);
  const response = await post({ model: 'claude', stream: true, tools, messages: [{ role: 'user', content: 'MOCK_TOOL' }] });
  const chunks = events(await response.text());
  assert.equal(chunks.map(c => c.choices?.[0]?.delta?.content ?? '').join(''), '');
  const call = chunks.find(c => c.choices?.[0]?.delta?.tool_calls)?.choices[0].delta.tool_calls[0];
  assert.equal(call.index, 0);
  assert.equal(call.function.name, 'weather');
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls');
});

test('compatibility opt-in advertises exactly which tuning parameters were ignored', async t => {
  const { post } = await setup(t, { ignoreUnsupported: true });
  const response = await post({ temperature: 0, max_tokens: 12 });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-subapi-ignored-params'), 'temperature,max_tokens');
  await response.text();
});

const slow = { messages: [{ role: 'user', content: 'MOCK_SLOW' }] };
const hold = (post, controller) => post({ stream: true, messages: [{ role: 'user', content: 'MOCK_TIMEOUT' }] }, { signal: controller.signal });
const until = async check => { for (let i = 0; i < 40 && !(await check()); i++) await new Promise(r => setTimeout(r, 25)); };

test('requests over the slot limit wait in the queue instead of failing', async t => {
  const { post, logs } = await setup(t, { maxConcurrency: 1 });
  const responses = await Promise.all([post(slow), post(slow)]);
  assert.deepEqual(responses.map(r => r.status), [200, 200]);
  await Promise.all(responses.map(r => r.text()));
  const queued = logs.map(l => l.queued_ms).sort((a, b) => a - b);
  assert.ok(queued[0] < 100 && queued[1] >= 200, `queued_ms ${queued}`);
  assert.deepEqual(await readdir(join(sandboxDir, 'work')), []);
});

test('a full queue returns 429 and a disconnected waiter frees its place', async t => {
  const { post, fetch, base } = await setup(t, { maxConcurrency: 1, maxQueue: 1, timeoutMs: 5000 });
  const holder = new AbortController();
  assert.equal((await hold(post, holder)).status, 200);
  const leaver = new AbortController();
  const left = post({}, { signal: leaver.signal });
  const health = async () => (await (await fetch(`${base}/health`)).json()).queued_requests;
  await until(async () => (await health()) === 1);
  const full = await post({});
  assert.equal(full.status, 429);
  assert.equal((await full.json()).error.code, 'concurrency_limit');
  leaver.abort();
  await assert.rejects(left);
  await until(async () => (await health()) === 0);
  assert.equal(await health(), 0);
  const waiting = post({});
  await until(async () => (await health()) === 1);
  holder.abort();
  assert.equal((await waiting).status, 200);
});

test('waiting longer than the queue timeout returns 429 queue_timeout', async t => {
  const { post } = await setup(t, { maxConcurrency: 1, queueTimeoutMs: 100, timeoutMs: 5000 });
  const holder = new AbortController();
  assert.equal((await hold(post, holder)).status, 200);
  const response = await post({});
  assert.equal(response.status, 429);
  assert.ok(response.headers.get('retry-after'));
  assert.equal((await response.json()).error.code, 'queue_timeout');
  holder.abort();
});

test('startup removes leftover work dirs and the logger persists entries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'subapi-sandbox-'));
  after(() => rm(dir, { recursive: true, force: true }));
  const { mkdir, readFile } = await import('node:fs/promises');
  const { prepareSandbox, sandboxLogger } = await import('../src/sandbox.js');
  await mkdir(join(dir, 'work', 'req-orphan'), { recursive: true });
  assert.equal(await prepareSandbox(dir), 1);
  assert.deepEqual(await readdir(join(dir, 'work')), []);
  const printed = [];
  sandboxLogger(dir, line => printed.push(line))({ request_id: 'req_1', status: 200 });
  const [file] = await readdir(join(dir, 'logs'));
  assert.match(file, /^gateway-\d{4}-\d{2}-\d{2}\.jsonl$/);
  const saved = JSON.parse(await readFile(join(dir, 'logs', file), 'utf8'));
  assert.equal(saved.request_id, 'req_1');
  assert.equal(printed.length, 1);
});
