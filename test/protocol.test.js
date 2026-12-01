import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, resolveModel } from '../src/config.js';
import { buildPrompt, normalizeRequest, toMessage, usageFor } from '../src/protocol.js';
import { childEnvironment, commandFor, INSTRUCTIONS } from '../src/providers.js';
import { upstreamError } from '../src/errors.js';
import { resetTimeMs } from '../src/limits.js';

const config = await loadConfig({});
const request = (extra = {}) => normalizeRequest({ model: 'codex', messages: [{ role: 'user', content: 'hi' }], ...extra }, config);
const tools = [{ type: 'function', function: { name: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }];

test('configuration defaults to localhost and protects remote binds', async () => {
  assert.equal(config.host, '127.0.0.1');
  await assert.rejects(loadConfig({ SUBAPI_HOST: '0.0.0.0' }), /requires SUBAPI_API_KEY/);
  await assert.rejects(loadConfig({ SUBAPI_MAX_CONCURRENCY: '0' }), /integer/);
  await assert.rejects(loadConfig({ SUBAPI_CLAUDE_EFFORT: 'extreme' }), /SUBAPI_CLAUDE_EFFORT/);
  assert.equal((await loadConfig({ SUBAPI_CLAUDE_EFFORT: 'medium' })).claudeEffort, 'medium');
  assert.equal(config.claudeEffort, 'low');
  assert.equal(config.limitPauseMs, 900000);
  assert.equal(config.allowExtraUsage, false);
  await assert.rejects(loadConfig({ SUBAPI_ALLOW_EXTRA_USAGE: 'yes' }), /SUBAPI_ALLOW_EXTRA_USAGE/);
  assert.equal(config.defaultModels.claude, 'sonnet');
  assert.equal((await loadConfig({ SUBAPI_CLAUDE_MODEL: 'opus' })).defaultModels.claude, 'opus');
  assert.equal((await loadConfig({ SUBAPI_HOST: '0.0.0.0', SUBAPI_API_KEY: 'a'.repeat(32) })).host, '0.0.0.0');
});

test('routing supports providers, explicit models, and configured aliases without guessing GPT names', () => {
  assert.deepEqual(resolveModel('claude/sonnet', config), { provider: 'claude', model: 'sonnet' });
  assert.deepEqual(resolveModel('local', config), { provider: 'codex', model: undefined });
  assert.deepEqual(resolveModel('claude', config), { provider: 'claude', model: 'sonnet' });
  assert.deepEqual(resolveModel('claude/opus', config), { provider: 'claude', model: 'opus' });
  assert.deepEqual(resolveModel('claude-opus-5-5', config), { provider: 'claude', model: 'claude-opus-5-5' });
  assert.deepEqual(resolveModel('production-model', { ...config, aliases: { 'production-model': { provider: 'claude', model: 'sonnet' } } }), { provider: 'claude', model: 'sonnet' });
  assert.throws(() => resolveModel('gpt-imaginary', config), /Unknown model/);
  assert.throws(() => resolveModel('codex/--bad', config), /Invalid provider/);
  assert.throws(() => resolveModel('$(touch bad)', config), /valid model/);
});

test('reasoning_effort overrides the Claude default effort and is validated', () => {
  const claude = extra => normalizeRequest({ model: 'claude', messages: [{ role: 'user', content: 'hi' }], ...extra }, config);
  assert.equal(claude({}).effort, undefined);
  assert.equal(claude({ reasoning_effort: 'high' }).effort, 'high');
  assert.equal(claude({ reasoning_effort: 'minimal' }).effort, 'low');
  assert.equal(claude({ reasoning_effort: null }).effort, undefined);
  assert.throws(() => claude({ reasoning_effort: 'extreme' }), /reasoning_effort/);
  assert.throws(() => request({ reasoning_effort: 'high' }), /reasoning_effort/);
  assert.deepEqual(normalizeRequest({ model: 'codex', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' }, { ...config, ignoreUnsupported: true }).ignored, ['reasoning_effort']);
});

test('real CLI limit wording is classified as a usage limit, not a generic CLI failure', () => {
  for (const detail of ["You've hit your session limit · resets 5pm", "You've hit your weekly limit", "You've hit your limit", "You've hit your usage limit. Upgrade to Pro", 'Claude AI usage limit reached|1764340000', 'Your organization is out of usage credits.'])
    assert.equal(upstreamError('claude', detail).code, 'provider_rate_limit', detail);
  assert.equal(upstreamError('claude', 'API Error', { rateLimit: { status: 'rejected' } }).code, 'provider_rate_limit');
  assert.equal(upstreamError('claude', 'Please run /login').code, 'provider_authentication');
  assert.equal(upstreamError('claude', 'API overloaded').code, 'provider_error');
  assert.equal(resetTimeMs(2000000000, 0), 2000000000000);
  assert.equal(resetTimeMs(1, Date.now()), undefined);
  assert.equal(resetTimeMs('soon'), undefined);
});

test('text content parts and roles survive serialization', () => {
  const r = request({ messages: [{ role: 'system', content: 'Be brief' }, { role: 'user', content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] }] });
  assert.equal(r.messages[1].content, 'one\ntwo');
  assert.match(buildPrompt(r).prompt, /Be brief/);
  assert.throws(() => request({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }] }), /Only text/);
});

test('unsupported options fail explicitly or are reported in opt-in compatibility mode', () => {
  for (const extra of [{ temperature: 0 }, { n: 2 }, { store: true }, { stream: 'true' }, { stream_options: { include_usage: 'yes' } }, { messages: [] }]) assert.throws(() => request(extra));
  const r = normalizeRequest({ messages: [{ role: 'user', content: 'hi' }], temperature: 0, max_tokens: 10 }, { ...config, ignoreUnsupported: true });
  assert.deepEqual(r.ignored, ['temperature', 'max_tokens']);
  assert.throws(() => normalizeRequest({ messages: [{ role: 'user', content: 'hi' }], audio: {} }, { ...config, ignoreUnsupported: true }));
});

test('tool call transcript round trips and rejects missing or unknown tool results', () => {
  const r = request({ tools });
  const message = toMessage(r, '{"content":null,"tool_calls":[{"name":"weather","arguments":"{\\"city\\":\\"Kochi\\"}"}]}');
  assert.equal(message.tool_calls[0].function.name, 'weather');
  const messages = [...r.messages, message, { role: 'tool', tool_call_id: message.tool_calls[0].id, content: 'Sunny' }];
  assert.equal(request({ messages }).messages[2].content, 'Sunny');
  assert.throws(() => request({ messages: messages.slice(0, 2) }), /Missing tool/);
  assert.throws(() => request({ messages: [{ role: 'tool', tool_call_id: 'missing', content: 'Sunny' }] }), /pending/);
});

test('tool output enforces function names, choice, JSON arguments, and parallel setting', () => {
  const r = request({ tools, tool_choice: 'required', parallel_tool_calls: false });
  for (const output of [
    '{"content":"hello","tool_calls":[]}',
    '{"content":null,"tool_calls":[{"name":"wrong","arguments":"{}"}]}',
    '{"content":null,"tool_calls":[{"name":"weather","arguments":"[]"}]}',
    '{"content":null,"tool_calls":[{"name":"weather","arguments":"{}"},{"name":"weather","arguments":"{}"}]}',
  ]) assert.throws(() => toMessage(r, output), /invalid function/);
  assert.throws(() => request({ tools, tool_choice: { type: 'function', function: { name: 'missing' } } }), /tool_choice/);
  assert.throws(() => request({ tools, response_format: { type: 'json_object' } }), /Combining/);
  assert.throws(() => request({ tools: [{ type: 'function', function: { name: 'weather', strict: true } }] }), /Strict native/);
  const lenient = normalizeRequest({ model: 'codex', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'weather', strict: true } }, { type: 'function', function: { name: 'news', strict: true } }] }, { ...config, ignoreUnsupported: true });
  assert.equal(lenient.toolMode, true);
  assert.deepEqual(lenient.ignored, ['tools.function.strict']);
  assert.throws(() => request({ tools: [{ type: 'function', function: { name: 123 } }] }), /uniquely named/);
  assert.equal(request({ tools, tool_choice: 'none' }).toolMode, false);
});

test('JSON output is parsed before returning it', () => {
  const r = request({ response_format: { type: 'json_object' } });
  assert.match(buildPrompt(r).prompt, /do not wrap it in a chat message envelope/);
  assert.equal(toMessage(r, ' { "ok":true } ').content, '{"ok":true}');
  assert.throws(() => toMessage(r, '```json\n{}\n```'), /valid JSON/);
  assert.throws(() => toMessage(r, '[]'), /JSON object/);
});

test('provider token accounting includes Claude cache tokens once', () => {
  assert.equal(usageFor('claude', { input_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 2, output_tokens: 5 }).total_tokens, 21);
  assert.equal(usageFor('codex', { input_tokens: 20, cached_input_tokens: 4, output_tokens: 5 }).total_tokens, 25);
  assert.equal(usageFor('codex'), null);
});

test('child environment excludes gateway secrets, API billing, and recursion endpoints', () => {
  const env = childEnvironment({ PATH: '/bin', HOME: '/home/a', SUBAPI_API_KEY: 'secret', OPENAI_API_KEY: 'key', CODEX_API_KEY: 'key', ANTHROPIC_API_KEY: 'key', OPENAI_BASE_URL: 'http://localhost', CLAUDE_CODE_OAUTH_TOKEN: 'official-token' });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/home/a', CLAUDE_CODE_OAUTH_TOKEN: 'official-token', NO_COLOR: '1' });
});

test('commands retain subscription auth and disable customizations and executable tools', () => {
  const claude = commandFor('claude', {});
  assert.equal(claude.includes('--bare'), false);
  assert.equal(claude[claude.indexOf('--tools') + 1], '');
  assert.ok(claude.includes('--safe-mode'));
  assert.equal(claude[claude.indexOf('--system-prompt') + 1], INSTRUCTIONS);
  const codex = commandFor('codex', { instructionsPath: '/tmp/i' });
  assert.ok(codex.includes('--ignore-user-config'));
  assert.ok(codex.includes('forced_login_method="chatgpt"'));
  assert.ok(codex.includes('read-only'));
  assert.equal(codex.at(-1), '-');
  assert.equal(codex.includes('--system-prompt'), false);
  const tuned = commandFor('claude', { model: 'opus', effort: 'medium' });
  assert.equal(tuned[tuned.indexOf('--model') + 1], 'opus');
  assert.equal(tuned[tuned.indexOf('--effort') + 1], 'medium');
  assert.equal(claude.includes('--effort'), false);
});
