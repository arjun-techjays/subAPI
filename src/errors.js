export class ApiError extends Error {
  constructor(status, message, code = 'invalid_request', param = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.param = param;
  }
}

export function errorBody(error) {
  const known = error instanceof ApiError;
  return { error: {
    message: known ? error.message : 'Internal server error.',
    type: known && error.status < 500 ? 'invalid_request_error' : 'server_error',
    param: known ? error.param : null,
    code: known ? error.code : 'internal_error',
  } };
}

export const invalid = (message, param) => new ApiError(400, message, 'invalid_request', param);

// Matches the CLIs' limit wording, e.g. Claude "You've hit your session limit", Codex "You've hit your usage limit".
const LIMIT_PATTERN = /rate.?limit|quota|usage limit|too many requests|limit reached|hit your\b.{0,30}\blimit|(session|weekly|5-hour|five.hour) limit|out of (usage )?credits/i;

export function upstreamError(provider, detail = '', { rateLimit, resetsAt } = {}) {
  // Classify privately; never send raw CLI output (which may echo prompts) to clients.
  // A failed run right after the CLI reported a rejected rate-limit window is a limit, whatever the wording.
  if (LIMIT_PATTERN.test(detail) || rateLimit?.status === 'rejected') {
    const error = new ApiError(429, `${provider} usage limit reached. Check the CLI account and retry later.`, 'provider_rate_limit');
    error.resetsAt = resetsAt;
    return error;
  }
  if (/not logged|authentication|unauthorized|login|log in|sign in|oauth|401/i.test(detail)) {
    return new ApiError(503, `${provider} authentication failed. Run npm run doctor and sign in to the CLI.`, 'provider_authentication');
  }
  return new ApiError(502, `${provider} CLI failed. Run npm run doctor; check model access and CLI compatibility.`, 'provider_error');
}
