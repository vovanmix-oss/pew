/**
 * Distinguish LLM transport / API failures (retries, hard fallback) from logical agent errors.
 */

const INFRA_SUBSTRINGS = [
  "rate limit",
  "too many requests",
  "overloaded",
  "over capacity",
  "service unavailable",
  "unavailable: overload",
  "overloaded_error",
  "overloaded, please try",
  "high demand",
  "timeout",
  "timed out",
  "fetch failed",
  "econn",
  "etimedout",
  "eai_again",
  "socket",
  "network",
  "bad gateway",
] as const;

const INFRA_CODES = new Set([
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ERR_HTTP2_PING_FAILED",
  "EAI_AGAIN",
]);

const INFRA_STATUS = new Set([408, 429, 500, 501, 502, 503, 504, 524, 529]);

/**
 * Thrown when the model API is unavailable after transparent retries, so the harness
 * can respond without re-invoking the model.
 */
export class LlmInfrastructureError extends Error {
  override readonly name = "LlmInfrastructureError";
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { cause: options?.cause });
  }
}

/** HTTP-style status codes in provider error strings (word boundaries avoid matching inside larger numbers). */
const INFRA_HTTP_CODE_RE = /\b(408|429|500|501|502|503|504|524|529)\b/;

function hasInfraMessage(msg: string): boolean {
  const m = msg.toLowerCase();
  for (const s of INFRA_SUBSTRINGS) {
    if (m.includes(s)) return true;
  }
  if (INFRA_HTTP_CODE_RE.test(m)) return true;
  return false;
}

function isInfraObject(e: {
  code?: string;
  statusCode?: number;
  status?: number;
  message?: string;
}): boolean {
  if (e.code && INFRA_CODES.has(e.code)) return true;
  const sc = e.statusCode ?? e.status;
  if (typeof sc === "number" && (INFRA_STATUS.has(sc) || (sc >= 500 && sc < 600)))
    return true;
  if (e.message && hasInfraMessage(e.message)) return true;
  return false;
}

/**
 * True if `err` looks like a transient or terminal LLM API / network failure (not a bug in tools).
 * Used from the harness so we never ask the model to "explain" an outage.
 */
export function isInfrastructureError(err: unknown): boolean {
  if (err instanceof LlmInfrastructureError) return true;
  if (err == null) return false;

  let e: Error | { cause?: unknown } = err as Error;
  for (let depth = 0; depth < 6; depth++) {
    if (e instanceof Error) {
      if (isInfraObject(e as Error & { code?: string; statusCode?: number; status?: number })) {
        return true;
      }
    } else if (e && typeof e === "object") {
      if (isInfraObject(e as { code?: string; statusCode?: number; status?: number; message?: string })) {
        return true;
      }
      if ("message" in (e as object)) {
        const m = (e as { message?: string }).message;
        if (typeof m === "string" && hasInfraMessage(m)) return true;
      }
    }
    const c: unknown = (e as { cause?: unknown }).cause;
    if (c == null) break;
    e = c as Error;
  }
  return false;
}
