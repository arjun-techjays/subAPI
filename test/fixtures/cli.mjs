#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
const codex = process.argv.includes('exec');
let input = '';
for await (const chunk of process.stdin) input += chunk;
const emit = event => process.stdout.write(JSON.stringify(event) + '\n');
if (input.includes('MOCK_SLOW')) await new Promise(resolve => setTimeout(resolve, 300));
if (input.includes('MOCK_TIMEOUT')) {
  setInterval(() => {}, 1000);
} else if (input.includes('MOCK_BAD_JSON')) {
  console.log('not-json');
} else if (input.includes('MOCK_OVERFLOW')) {
  console.log('x'.repeat(100000));
} else if (input.includes('MOCK_LIMIT')) {
  // Real CLI wording; Claude also reports the window reset (epoch seconds) before the error.
  if (codex) emit({ type: 'turn.failed', error: { message: "You've hit your usage limit. Try again later." } });
  else {
    emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
    emit({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your session limit · resets 5pm" });
  }
} else if (input.includes('MOCK_FAILURE')) {
  if (codex) emit({ type: 'turn.failed', error: { message: 'rate limit reached' } });
  else emit({ type: 'result', subtype: 'error', is_error: true, result: 'rate limit reached' });
} else {
  const jsonMode = input.includes('MOCK_JSON');
  const toolMode = input.includes('MOCK_TOOL') && input.includes('Available application functions:');
  let text = 'Hello 🌍';
  if (jsonMode) text = '{"ok":true}';
  if (toolMode) text = JSON.stringify({ content: null, tool_calls: [{ name: 'weather', arguments: '{"city":"Kochi"}' }] });
  if (input.includes('MOCK_TOOL_RESULT')) text = 'It is sunny in Kochi.';
  if (input.includes('MOCK_INVALID_TOOL')) text = JSON.stringify({ content: null, tool_calls: [{ name: 'not_allowed', arguments: '{}' }] });
  if (codex) {
    const schemaIndex = process.argv.indexOf('--output-schema');
    if (schemaIndex !== -1) JSON.parse(await readFile(process.argv[schemaIndex + 1], 'utf8'));
    emit({ type: 'thread.started', thread_id: 'fixture-thread' });
    emit({ type: 'item.completed', item: { type: 'reasoning', text: 'PRIVATE REASONING' } });
    emit({ type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: 'PRIVATE COMMENTARY' } });
    // Split a multibyte character across stdout chunks to exercise incremental decoding.
    const bytes = Buffer.from(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }) + '\n');
    const offset = bytes.indexOf(Buffer.from('🌍'));
    if (offset >= 0) { process.stdout.write(bytes.subarray(0, offset + 1)); await new Promise(resolve => setTimeout(resolve, 5)); process.stdout.write(bytes.subarray(offset + 1)); }
    else process.stdout.write(bytes);
    emit({ type: 'turn.completed', usage: { input_tokens: 20, cached_input_tokens: 4, output_tokens: 5 } });
  } else {
    if (input.includes('MOCK_OVERAGE')) emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', isUsingOverage: true, overageStatus: 'allowed', resetsAt: Math.floor(Date.now() / 1000) + 600 } });
    else emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: Math.floor(Date.now() / 1000) + 600 } });
    emit({ type: 'stream_event', event: { delta: { type: 'thinking_delta', thinking: 'PRIVATE REASONING' } } });
    for (const part of [text.slice(0, 3), text.slice(3)]) emit({ type: 'stream_event', event: { delta: { type: 'text_delta', text: part } } });
    emit({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    emit({ type: 'result', subtype: 'success', result: text,
      ...(process.argv.includes('--json-schema') ? { structured_output: JSON.parse(text) } : {}),
      usage: { input_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 2, output_tokens: 5 } });
  }
}
