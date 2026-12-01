import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { ApiError, errorBody } from './errors.js';
import { isLoopback, modelList } from './config.js';
import { normalizeRequest, toMessage } from './protocol.js';
import { runProvider, accountFingerprint } from './providers.js';
import { createLimiter } from './limits.js';

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0, chunks = [], failed = false;
    const fail = error => { if (!failed) { failed = true; chunks = []; reject(error); } };
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) fail(new ApiError(413, 'Request body exceeds the configured limit.', 'body_too_large'));
      else if (!failed) chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { fail(new ApiError(400, 'Request body must be valid JSON.', 'invalid_json')); }
    });
    req.on('error', () => fail(new ApiError(400, 'Request body interrupted.', 'invalid_request')));
    req.on('aborted', () => fail(new ApiError(499, 'Request cancelled.', 'cancelled')));
  });
}

function authorize(req, res, config) {
  if (!config.apiKey) {
    let host;
    try { host = new URL(`http://${req.headers.host}`).hostname; } catch { /* rejected below */ }
    if (!isLoopback(host)) throw new ApiError(403, 'Unrecognized Host. Configure SUBAPI_API_KEY for remote access.', 'invalid_host');
  }
  const origin = req.headers.origin;
  if (origin) {
    if (!config.corsOrigins.includes(origin)) throw new ApiError(403, 'Browser origin is not allowed.', 'origin_not_allowed');
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id, X-SubAPI-Ignored-Params, X-SubAPI-Provider');
  }
  if (req.method === 'OPTIONS' && origin) return;
  if (config.apiKey) {
    const supplied = Buffer.from(req.headers.authorization || '');
    const expected = Buffer.from(`Bearer ${config.apiKey}`);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new ApiError(401, 'Invalid gateway API key.', 'invalid_api_key');
  }
}

export function createServer(config, { provider = runProvider, identify = name => accountFingerprint(name, config), identityTtlMs, logger = entry => console.log(JSON.stringify(entry)) } = {}) {
  const controllers = new Set();
  const pending = new Set();
  const waiters = [];
  let active = 0, stopping = false;
  const limiter = createLimiter(config, { logger, identify, identityTtlMs });
  // FIFO slot queue: requests over maxConcurrency wait instead of failing, up to maxQueue.
  function acquire(signal) {
    if (signal.aborted) return Promise.reject(new ApiError(499, 'Request cancelled.', 'cancelled'));
    if (active < config.maxConcurrency && !waiters.length) { active++; return Promise.resolve(); }
    if (waiters.length >= config.maxQueue) return Promise.reject(new ApiError(429, 'All local CLI slots are busy. Retry shortly.', 'concurrency_limit'));
    return new Promise((resolve, reject) => {
      const waiter = {};
      const detach = () => { clearTimeout(waiter.timer); signal.removeEventListener('abort', waiter.cancel); };
      waiter.fail = error => {
        const index = waiters.indexOf(waiter);
        if (index !== -1) waiters.splice(index, 1);
        detach(); reject(error);
      };
      waiter.grant = () => { detach(); resolve(); };
      waiter.cancel = () => waiter.fail(new ApiError(499, 'Request cancelled.', 'cancelled'));
      if (config.queueTimeoutMs) {
        waiter.timer = setTimeout(() => waiter.fail(new ApiError(429, 'Timed out waiting for a local CLI slot. Retry shortly.', 'queue_timeout')), config.queueTimeoutMs);
        waiter.timer.unref();
      }
      signal.addEventListener('abort', waiter.cancel, { once: true });
      waiters.push(waiter);
    });
  }
  function release() {
    const next = waiters.shift();
    if (next) next.grant(); // hand the slot straight to the next waiter
    else active--;
  }
  async function handle(req, res) {
    const started = Date.now();
    const requestId = `req_${randomUUID()}`;
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    let controller, heartbeat, acquired = false, providerName, failureCode, queuedMs;
    try {
      authorize(req, res, config);
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      const path = new URL(req.url, 'http://localhost').pathname;
      if (req.method === 'GET' && path === '/health') return json(res, 200, { status: stopping ? 'stopping' : 'ok', active_requests: active, queued_requests: waiters.length, paused_providers: limiter.status() });
      if (req.method === 'GET' && path === '/v1/models') return json(res, 200, modelList(config));
      if (path === '/admin/resume') {
        if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); throw new ApiError(405, 'Use POST to resume a paused provider.', 'method_not_allowed'); }
        const name = new URL(req.url, 'http://localhost').searchParams.get('provider') || undefined;
        if (name !== undefined && !['codex', 'claude'].includes(name)) throw new ApiError(400, 'provider must be codex or claude.', 'invalid_request', 'provider');
        return json(res, 200, { resumed: limiter.resume(name), paused_providers: limiter.status() });
      }
      if (path === '/v1/responses') throw new ApiError(501, 'Responses API is not implemented. Configure your client to use /v1/chat/completions.', 'unsupported_endpoint');
      if (path !== '/v1/chat/completions') throw new ApiError(404, 'Endpoint not found.', 'not_found');
      if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); throw new ApiError(405, 'Use POST for chat completions.', 'method_not_allowed'); }
      if (stopping) throw new ApiError(503, 'Server is shutting down.', 'server_stopping');
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw new ApiError(415, 'Content-Type must be application/json.', 'unsupported_media_type');
      if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') throw new ApiError(415, 'Compressed request bodies are not supported.', 'unsupported_media_type');
      if (Number(req.headers['content-length']) > config.maxBodyBytes) { res.setHeader('Connection', 'close'); throw new ApiError(413, 'Request body exceeds the configured limit.', 'body_too_large'); }
      const request = normalizeRequest(await readBody(req, config.maxBodyBytes), config);
      if (res.destroyed || req.aborted) return;
      providerName = request.target.provider;
      await limiter.check(providerName); // paused after a usage limit: fail fast, don't queue
      controller = new AbortController(); controllers.add(controller);
      res.once('close', () => { if (!res.writableEnded) controller.abort(); });
      const waitStarted = Date.now();
      await acquire(controller.signal);
      acquired = true; queuedMs = Date.now() - waitStarted;
      if (controller.signal.aborted || res.destroyed) return;
      await limiter.check(providerName); // the limit may have been hit while this request was queued
      res.setHeader('X-SubAPI-Provider', providerName);
      if (request.ignored.length) res.setHeader('X-SubAPI-Ignored-Params', request.ignored.join(','));
      const base = { id: `chatcmpl-${randomUUID()}`, object: request.stream ? 'chat.completion.chunk' : 'chat.completion', created: Math.floor(Date.now() / 1000), model: request.model };
      const send = value => {
        if (res.destroyed || controller.signal.aborted) throw new ApiError(499, 'Request cancelled.', 'cancelled');
        if (res.writableLength > 1048576) { controller.abort(); throw new ApiError(499, 'Client is not consuming the stream.', 'slow_client'); }
        res.write(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`);
      };
      const chunk = (delta, finish_reason = null) => ({ ...base, choices: [{ index: 0, delta, finish_reason }], ...(request.includeUsage ? { usage: null } : {}) });
      let emitted = '';
      if (request.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
        send(chunk({ role: 'assistant', content: '' }));
        heartbeat = setInterval(() => {
          if (res.destroyed || res.writableLength > 1048576) controller.abort();
          else res.write(': keep-alive\n\n');
        }, 15000);
        heartbeat.unref();
      }
      let result;
      try {
        result = await provider(request, config, { signal: controller.signal, onText: delta => {
          if (request.stream && !request.toolMode && request.format.type === 'text') { emitted += delta; send(chunk({ content: delta })); }
        } });
      } catch (error) { limiter.observe(providerName, { error }); throw error; }
      limiter.observe(providerName, { rateLimit: result.rateLimit });
      if (controller.signal.aborted || res.destroyed) return;
      const message = toMessage(request, result.text);
      const finish = message.tool_calls?.length ? 'tool_calls' : result.finishReason || 'stop';
      if (!request.stream) return json(res, 200, { ...base, choices: [{ index: 0, message, finish_reason: finish }], usage: result.usage ?? null });
      if (message.content !== null && message.content.length > emitted.length) send(chunk({ content: message.content.slice(emitted.length) }));
      if (message.tool_calls) send(chunk({ tool_calls: message.tool_calls.map((call, index) => ({ index, ...call })) }));
      send(chunk({}, finish));
      if (request.includeUsage) send({ ...base, choices: [], usage: result.usage ?? null });
      send('[DONE]'); res.end();
    } catch (error) {
      failureCode = error instanceof ApiError ? error.code : 'internal_error';
      if (!res.destroyed && !res.writableEnded) {
        if (error.status === 429 && !res.headersSent) res.setHeader('Retry-After', String(error.retryAfter ?? 5));
        if (res.headersSent) { res.write(`data: ${JSON.stringify(errorBody(error))}\n\n`); res.end('data: [DONE]\n\n'); }
        else json(res, error instanceof ApiError ? error.status : 500, errorBody(error));
      }
    } finally {
      clearInterval(heartbeat);
      if (controller) controllers.delete(controller);
      if (acquired) release();
      // No bodies, prompts, credentials, CLI stderr, or model output in logs.
      logger({ request_id: requestId, method: req.method, status: res.statusCode, provider: providerName, error: failureCode, queued_ms: queuedMs, duration_ms: Date.now() - started });
    }
  }
  const server = http.createServer((req, res) => {
    const job = handle(req, res);
    pending.add(job);
    job.finally(() => pending.delete(job)).catch(() => res.destroy());
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => { server.off('error', reject); resolve(server.address()); });
    }),
    async close() {
      stopping = true;
      for (const waiter of [...waiters]) waiter.fail(new ApiError(503, 'Server is shutting down.', 'server_stopping'));
      for (const controller of controllers) controller.abort();
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await Promise.allSettled([...pending]);
      await closed;
    },
  };
}
