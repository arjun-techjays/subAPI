import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { ApiError, upstreamError } from './errors.js';
import { buildPrompt, usageFor } from './protocol.js';
import { resetTimeMs } from './limits.js';

// Replaces each CLI's default agent system prompt (~2.4k tokens for Claude Code).
export const INSTRUCTIONS = 'You are a text assistant serving an API request. Follow the provided conversation and return only the requested assistant answer. Never inspect files, invoke host tools, or operate on the environment.';

export function childEnvironment(env = process.env) {
  const copy = { ...env };
  // Subscription mode: don't accidentally pick up API billing or point the CLI at this gateway.
  for (const key of Object.keys(copy)) {
    if (/^SUBAPI_/.test(key) || /^(OPENAI_API_KEY|OPENAI_BASE_URL|CODEX_API_KEY|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|CLAUDE_CODE_USE_BEDROCK|CLAUDE_CODE_USE_VERTEX|CLAUDE_CODE_USE_FOUNDRY|CLAUDECODE)$/.test(key)) delete copy[key];
  }
  copy.NO_COLOR = '1';
  return copy;
}

export function commandFor(provider, { model, effort, schemaPath, schema, instructionsPath }) {
  if (provider === 'claude') return [
    '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--no-session-persistence', '--tools', '', '--permission-mode', 'dontAsk',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--setting-sources', '',
    '--disable-slash-commands', '--no-chrome', '--safe-mode', '--system-prompt', INSTRUCTIONS,
    ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), ...(schema ? ['--json-schema', JSON.stringify(schema)] : []),
  ];
  return [
    'exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules',
    '--skip-git-repo-check', '--sandbox', 'read-only', '--color', 'never',
    '-c', 'approval_policy="never"', '-c', 'forced_login_method="chatgpt"',
    '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0',
    '-c', `model_instructions_file=${JSON.stringify(instructionsPath)}`,
    ...['shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'browser_use', 'computer_use', 'image_generation', 'multi_agent', 'multi_agent_v2', 'memories'].flatMap(feature => ['--disable', feature]),
    ...(model ? ['--model', model] : []), ...(schemaPath ? ['--output-schema', schemaPath] : []), '-',
  ];
}

/** Fingerprint of the account the CLI is logged in to, used to lift a usage-limit pause when the
 * account changes. Claude only: `claude auth status` uses no allowance. Codex reports no identity. */
export function accountFingerprint(provider, config) {
  if (provider !== 'claude') return Promise.resolve(undefined);
  return new Promise(resolve => {
    execFile(config.binaries.claude, ['auth', 'status', '--json'], { env: childEnvironment(), timeout: 5000, maxBuffer: 65536 }, (error, stdout) => {
      try {
        const status = JSON.parse(stdout);
        if (error || !status.loggedIn || (!status.email && !status.orgId)) return resolve(undefined);
        resolve(createHash('sha256').update(`${status.email ?? ''}|${status.orgId ?? ''}`).digest('hex').slice(0, 16));
      } catch { resolve(undefined); }
    });
  });
}

/** Runs one child without a shell. Waits for close even after cancellation, so the slot
 * and temporary directory are not released while the process can still access them. */
export function runProcess(binary, args, { cwd, input, signal, timeoutMs, maxOutputBytes, onEvent, env = childEnvironment() }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ApiError(499, 'Request cancelled.', 'cancelled'));
    const child = spawn(binary, args, { cwd, env, shell: false, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    let failure, stderr = '', buffer = '', size = 0, closed = false, killTimer;
    const decoder = new StringDecoder('utf8');
    const kill = sig => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch (error) { if (error.code !== 'ESRCH') child.kill(sig); }
    };
    const stop = error => {
      if (failure || closed) return;
      failure = error;
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 1000);
      killTimer.unref();
    };
    const abort = () => stop(new ApiError(499, 'Request cancelled.', 'cancelled'));
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => stop(new ApiError(504, 'CLI request timed out.', 'provider_timeout')), timeoutMs);
    const parse = line => {
      if (!line.trim() || failure) return;
      try { onEvent(JSON.parse(line)); }
      catch (error) { stop(error instanceof ApiError ? error : new ApiError(502, 'CLI returned invalid JSON events.', 'invalid_provider_output')); }
    };
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > maxOutputBytes) return stop(new ApiError(502, 'CLI output exceeded the configured limit.', 'output_limit'));
      buffer += decoder.write(chunk);
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    });
    child.stderr.on('data', chunk => {
      size += chunk.length;
      stderr = (stderr + chunk.toString('utf8')).slice(-16384);
      if (size > maxOutputBytes) stop(new ApiError(502, 'CLI output exceeded the configured limit.', 'output_limit'));
    });
    child.on('error', error => {
      failure = new ApiError(503, error.code === 'ENOENT' ? 'CLI executable not found. Check SUBAPI_CODEX_BIN / SUBAPI_CLAUDE_BIN.' : 'Unable to start CLI executable.', 'cli_unavailable');
    });
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') stop(new ApiError(502, 'Could not write to CLI stdin.', 'provider_error')); });
    child.on('close', (code, exitSignal) => {
      buffer += decoder.end();
      if (buffer.trim()) parse(buffer);
      closed = true;
      clearTimeout(timer); clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else resolve({ code, exitSignal, stderr });
    });
    child.stdin.end(input);
  });
}

export async function runProvider(request, config, { signal, onText = () => {} } = {}) {
  const provider = request.target.provider;
  const { prompt, schema } = buildPrompt(request);
  const workRoot = join(config.sandboxDir, 'work');
  await mkdir(workRoot, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(workRoot, 'req-'));
  const schemaPath = schema ? join(directory, 'response-schema.json') : undefined;
  const instructionsPath = join(directory, 'instructions.txt');
  try {
    await writeFile(instructionsPath, INSTRUCTIONS, { mode: 0o600 });
    if (schema) await writeFile(schemaPath, JSON.stringify(schema), { mode: 0o600 });
    const args = commandFor(provider, { model: request.target.model, effort: provider === 'claude' ? (request.effort ?? config.claudeEffort) : undefined, schemaPath, schema, instructionsPath });
    let text = '', streamed = '', usage, completed = false, finishReason = 'stop', rateLimit;
    // Reset time comes from Claude's rate_limit_event (epoch seconds); unknown for Codex.
    const limitInfo = () => ({ rateLimit, resetsAt: resetTimeMs(rateLimit?.resetsAt) });
    const bufferOutput = request.toolMode || request.format.type !== 'text';
    const result = await runProcess(config.binaries[provider], args, {
      cwd: directory, input: prompt, signal, timeoutMs: config.timeoutMs, maxOutputBytes: config.maxOutputBytes,
      onEvent(event) {
        if (provider === 'codex') {
          if (event.type === 'turn.failed') throw upstreamError(provider, event.error?.message, limitInfo());
          // Codex can emit recoverable transport errors before a successful retry.
          // A failed exit / missing turn.completed is handled after the process closes.
          if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item.phase !== 'commentary') text = event.item.text ?? '';
          if (event.type === 'turn.completed') { completed = true; usage = event.usage; }
        } else {
          if (event.type === 'rate_limit_event') { if (event.rate_limit_info && typeof event.rate_limit_info === 'object') rateLimit = event.rate_limit_info; return; }
          if (event.parent_tool_use_id) return;
          if (event.type === 'stream_event' && event.event?.delta?.type === 'text_delta' && !bufferOutput) {
            const delta = event.event.delta.text;
            if (typeof delta !== 'string') throw new ApiError(502, 'Invalid CLI text delta.', 'invalid_provider_output');
            streamed += delta; onText(delta);
          }
          if (event.type === 'result') {
            if (event.is_error || (event.subtype && event.subtype !== 'success')) throw upstreamError(provider, [event.result, ...(event.errors ?? [])].join(' '), limitInfo());
            completed = true; usage = event.usage;
            text = event.structured_output !== undefined ? JSON.stringify(event.structured_output) : (event.result ?? '');
            if (event.stop_reason === 'max_tokens') finishReason = 'length';
          }
        }
      },
    });
    if (result.code !== 0 || !completed) throw upstreamError(provider, result.stderr, limitInfo());
    if (typeof text !== 'string' || (!text && !streamed)) throw new ApiError(502, 'CLI returned no assistant response.', 'empty_provider_output');
    if (!bufferOutput) {
      if (streamed && !text.startsWith(streamed)) throw new ApiError(502, 'CLI final output differs from its streamed output.', 'invalid_provider_output');
      if (text.length > streamed.length) onText(text.slice(streamed.length));
    }
    return { text: text || streamed, usage: usageFor(provider, usage), finishReason, rateLimit };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
