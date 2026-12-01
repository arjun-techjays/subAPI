import { ApiError } from './errors.js';

/** Converts a CLI reset timestamp (epoch seconds, or ms) to ms, or undefined if absent/past. */
export function resetTimeMs(value, now = Date.now()) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  const ms = value > 1e12 ? value : value * 1000;
  return ms > now ? ms : undefined;
}

/**
 * Per-provider pause after a subscription usage limit. While a provider is paused, requests
 * for it get 429 provider_rate_limit with Retry-After immediately, without launching a CLI,
 * so client retries cost nothing. The pause lasts until the CLI-reported reset time, or
 * config.limitPauseMs when the reset time is unknown; the first request after that probes again.
 */
export function createLimiter(config, { logger = () => {}, now = Date.now, identify = async () => undefined, identityTtlMs = 10000 } = {}) {
  const paused = new Map();
  const identities = new Map(); // provider -> { at, promise }, so bursts share one CLI lookup

  // Account fingerprint of the CLI's current login (hash; never the raw identity). Undefined if unknown.
  function account(provider) {
    const cached = identities.get(provider);
    if (cached && now() - cached.at < identityTtlMs) return cached.promise;
    const promise = Promise.resolve().then(() => identify(provider)).catch(() => undefined);
    identities.set(provider, { at: now(), promise });
    return promise;
  }

  function resume(provider, reason) {
    if (!paused.delete(provider)) return false;
    identities.delete(provider);
    logger({ time: new Date(now()).toISOString(), event: 'provider_resumed', provider, reason });
    return true;
  }

  function active(provider) {
    const entry = paused.get(provider);
    if (entry && entry.until <= now()) { paused.delete(provider); return undefined; }
    return entry;
  }

  function pause(provider, { resetsAt, reason }) {
    if (!config.limitPauseMs) return;
    // 5s margin so the first probe after a known reset does not land just before it.
    const until = resetsAt ? resetsAt + 5000 : now() + config.limitPauseMs;
    const current = active(provider);
    if (current && current.until >= until) return;
    const entry = { until, reason, known_reset: Boolean(resetsAt), account: undefined };
    paused.set(provider, entry);
    identities.delete(provider); // look up the account that just hit the limit, not a cached one
    account(provider).then(id => { entry.account = id; });
    logger({ time: new Date(now()).toISOString(), event: 'provider_paused', provider, reason, paused_until: new Date(until).toISOString(), known_reset: Boolean(resetsAt) });
  }

  return {
    pause,
    /** Clears the pause for one provider, or all when provider is omitted. Returns resumed names. */
    resume(provider, reason = 'manual') {
      return (provider ? [provider] : [...paused.keys()]).filter(name => resume(name, reason));
    },
    /** Throws a 429 if the provider is paused, unless the CLI is now logged in to another account. */
    async check(provider) {
      let entry = active(provider);
      if (!entry) return;
      if (entry.account !== undefined) {
        const current = await account(provider);
        if (current !== undefined && current !== entry.account && paused.get(provider) === entry) resume(provider, 'account_changed');
        entry = active(provider);
        if (!entry) return;
      }
      const retryAfter = Math.max(1, Math.ceil((entry.until - now()) / 1000));
      const until = new Date(entry.until).toISOString();
      const message = entry.reason === 'extra_usage'
        ? `${provider} plan limit reached; paused until ${until} to avoid spending extra usage. Set SUBAPI_ALLOW_EXTRA_USAGE=true to continue on extra usage.`
        : `${provider} usage limit reached; paused until ${until}${entry.known_reset ? ' (CLI-reported reset)' : ' (reset time unknown; will retry then)'}. Switching the CLI to another account lifts the pause${provider === 'claude' ? ' automatically' : ''}; POST /admin/resume retries now.`;
      const error = new ApiError(429, message, 'provider_rate_limit');
      error.retryAfter = retryAfter;
      throw error;
    },
    /** Inspects a finished (or failed) provider run and pauses when needed. */
    observe(provider, { error, rateLimit } = {}) {
      if (error?.code === 'provider_rate_limit') return pause(provider, { resetsAt: error.resetsAt, reason: 'usage_limit' });
      // The request succeeded but was billed to paid extra usage: the plan window is exhausted.
      if (!error && rateLimit?.isUsingOverage === true && !config.allowExtraUsage) {
        pause(provider, { resetsAt: resetTimeMs(rateLimit.resetsAt, now()), reason: 'extra_usage' });
      }
    },
    status() {
      const out = {};
      for (const provider of [...paused.keys()]) {
        const entry = active(provider);
        if (entry) out[provider] = { paused_until: new Date(entry.until).toISOString(), reason: entry.reason, known_reset: entry.known_reset };
      }
      return out;
    },
  };
}
