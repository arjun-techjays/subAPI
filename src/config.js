import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { ApiError } from './errors.js';

export const isLoopback = host => ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host);
export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Cheap defaults for subscription use; a request's explicit model / reasoning_effort wins.
export const CLAUDE_DEFAULT_MODEL = 'sonnet';
export const CLAUDE_DEFAULT_EFFORT = 'low';
const validModel = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(value);

export async function loadConfig(env = process.env) {
  const number = (key, fallback, min, max) => {
    const value = env[key] === undefined ? fallback : Number(env[key]);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${key} must be an integer from ${min} to ${max}.`);
    return value;
  };
  const host = env.SUBAPI_HOST || '127.0.0.1';
  const apiKey = env.SUBAPI_API_KEY || '';
  if (!isLoopback(host) && apiKey.length < 24) throw new Error('Non-loopback access requires SUBAPI_API_KEY with at least 24 characters.');
  const defaultProvider = env.SUBAPI_DEFAULT_PROVIDER || 'codex';
  if (!['codex', 'claude'].includes(defaultProvider)) throw new Error('SUBAPI_DEFAULT_PROVIDER must be codex or claude.');
  const aliases = env.SUBAPI_MODELS_FILE ? JSON.parse(await readFile(env.SUBAPI_MODELS_FILE, 'utf8')) : {};
  if (!aliases || Array.isArray(aliases) || typeof aliases !== 'object') throw new Error('Models file must be an object of aliases.');
  for (const [name, target] of Object.entries(aliases)) {
    if (!validModel(name) || ['codex', 'claude', 'local'].includes(name) || /^(codex|claude)\//.test(name) || !target || !['codex', 'claude'].includes(target.provider) || (target.model !== undefined && !validModel(target.model))) {
      throw new Error(`Invalid model alias: ${name}`);
    }
  }
  const defaultModels = { codex: env.SUBAPI_CODEX_MODEL || undefined, claude: env.SUBAPI_CLAUDE_MODEL || CLAUDE_DEFAULT_MODEL };
  for (const value of Object.values(defaultModels)) if (value && !validModel(value)) throw new Error('Invalid default model name.');
  if (env.SUBAPI_CLAUDE_EFFORT && !CLAUDE_EFFORTS.includes(env.SUBAPI_CLAUDE_EFFORT)) throw new Error(`SUBAPI_CLAUDE_EFFORT must be one of ${CLAUDE_EFFORTS.join(', ')}.`);
  if (env.SUBAPI_ALLOW_EXTRA_USAGE && !['true', 'false'].includes(env.SUBAPI_ALLOW_EXTRA_USAGE)) throw new Error('SUBAPI_ALLOW_EXTRA_USAGE must be true or false.');
  if (env.SUBAPI_IGNORE_UNSUPPORTED_PARAMS && !['true', 'false'].includes(env.SUBAPI_IGNORE_UNSUPPORTED_PARAMS)) throw new Error('SUBAPI_IGNORE_UNSUPPORTED_PARAMS must be true or false.');
  return {
    host, apiKey, defaultProvider, defaultModels, aliases,
    claudeEffort: env.SUBAPI_CLAUDE_EFFORT || CLAUDE_DEFAULT_EFFORT,
    port: number('SUBAPI_PORT', 8787, 0, 65535),
    maxConcurrency: number('SUBAPI_MAX_CONCURRENCY', 2, 1, 32),
    maxQueue: number('SUBAPI_MAX_QUEUE', 100, 0, 10000),
    queueTimeoutMs: number('SUBAPI_QUEUE_TIMEOUT_MS', 300000, 0, 3600000),
    timeoutMs: number('SUBAPI_TIMEOUT_MS', 120000, 100, 3600000),
    maxBodyBytes: number('SUBAPI_MAX_BODY_BYTES', 1048576, 1, 16777216),
    maxOutputBytes: number('SUBAPI_MAX_OUTPUT_BYTES', 8388608, 1024, 67108864),
    binaries: { codex: env.SUBAPI_CODEX_BIN || 'codex', claude: env.SUBAPI_CLAUDE_BIN || 'claude' },
    corsOrigins: (env.SUBAPI_CORS_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean),
    ignoreUnsupported: env.SUBAPI_IGNORE_UNSUPPORTED_PARAMS === 'true',
    // Pause length after a usage limit when the CLI gives no reset time. 0 disables pausing.
    limitPauseMs: number('SUBAPI_LIMIT_PAUSE_MS', 900000, 0, 86400000),
    allowExtraUsage: env.SUBAPI_ALLOW_EXTRA_USAGE === 'true',
    sandboxDir: env.SUBAPI_SANDBOX_DIR ? resolve(env.SUBAPI_SANDBOX_DIR) : fileURLToPath(new URL('../sandbox', import.meta.url)),
  };
}

export function resolveModel(name, config) {
  if (!validModel(name)) throw new ApiError(400, 'model must be a valid model name.', 'invalid_model', 'model');
  let target;
  if (Object.hasOwn(config.aliases, name)) target = config.aliases[name];
  else if (name === 'local') target = { provider: config.defaultProvider };
  else if (['codex', 'claude'].includes(name)) target = { provider: name };
  else if (/^(codex|claude)\/.+/.test(name)) {
    const slash = name.indexOf('/');
    target = { provider: name.slice(0, slash), model: name.slice(slash + 1) };
  } else if (name.startsWith('claude-')) target = { provider: 'claude', model: name };
  else throw new ApiError(404, 'Unknown model. Use codex, claude, provider/model, or a configured alias.', 'model_not_found', 'model');
  if (target.model && !validModel(target.model)) throw new ApiError(400, 'Invalid provider model name.', 'invalid_model', 'model');
  return { ...target, model: target.model || config.defaultModels[target.provider] };
}

export function modelList(config) {
  return { object: 'list', data: ['local', 'codex', 'claude', ...Object.keys(config.aliases)].map(id => ({ id, object: 'model', created: 0, owned_by: resolveModel(id, config).provider })) };
}
