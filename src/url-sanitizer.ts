/**
 * URL sanitization for web_fetch to prevent SSRF (Server-Side Request Forgery).
 *
 * Implements defenses based on OWASP SSRF Prevention, adversarial code review feedback,
 * and practices from LangChain validate_safe_url, agent-fetch, etc.:
 *
 * - Protocol restriction: http and https only
 * - Block private/reserved IP ranges (RFC 1918, loopback, link-local, carrier-grade NAT,
 *   benchmarking, cloud metadata 169.254.169.254, etc.)
 * - Proper IPv6 handling via ipaddr.js after stripping enclosing brackets and rejecting zone indices
 * - Reject non-standard IP hostname encodings (decimal, octal, hex)
 * - DNS rebinding protection: custom lookup validates IPs at connect time (no TOCTOU)
 */

import ipaddr from "ipaddr.js";
import { lookup as dnsLookup } from "dns/promises";
import type { LookupOneOptions, LookupAllOptions } from "dns";

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const BLOCKED_IP_ERROR = "web_fetch cannot access private, loopback, or internal addresses.";

/** Check if an IP (v4 or v6) is in a blocked range using proper parsing (no string hacks). */
export function isBlockedIP(ip: string): boolean {
  try {
    if (ip.includes("%")) return true;
    const addr = ipaddr.process(ip);
    const range = addr.range();
    // Allow only global unicast; block loopback, private, linkLocal, reserved,
    // carrierGradeNat, benchmarking, unspecified, multicast, rfc6052, 6to4, teredo, etc.
    if (range !== "unicast") return true;
    // ipaddr.js classifies deprecated IPv4-compatible IPv6 (0000::/8, e.g. ::127.0.0.1 -> ::7f00:1),
    // discard-only (0100::/64), and RFC 8215 local NAT64 (64:ff9b:1::/48) as "unicast".
    // IANA IPv6 Global Unicast is strictly 2000::/3 ((firstHextet & 0xe000) === 0x2000).
    if (addr.kind() === "ipv6") {
      const v6 = addr as ipaddr.IPv6;
      if ((v6.parts[0] & 0xe000) !== 0x2000) {
        return true;
      }
    }
    return false;
  } catch {
    return true; // Unparseable = treat as blocked
  }
}

/**
 * Reject or normalize hostnames that are non-standard IP encodings.
 * Attackers use decimal (2130706433), hex (0x7f000001), octal (0177.0.0.1)
 * to bypass validation—fetch may interpret these as 127.0.0.1.
 */
function normalizeOrRejectHostname(hostname: string): string {
  const trimmed = hostname.toLowerCase().trim();
  // Pure decimal integer (e.g. 2130706433 = 127.0.0.1)
  if (/^\d+$/.test(trimmed)) {
    const n = parseInt(trimmed, 10);
    if (n >= 0 && n <= 0xffff_ffff) {
      throw new Error(
        "web_fetch rejects decimal IP hostnames (e.g. 2130706433). Use standard dotted-quad format.",
      );
    }
  }
  // Hex integer (e.g. 0x7f000001)
  if (/^0x[0-9a-f]+$/.test(trimmed)) {
    throw new Error(
      "web_fetch rejects hex IP hostnames (e.g. 0x7f000001). Use standard dotted-quad format.",
    );
  }
  // Require standard four-part dotted decimal for IPv4—reject octal/hex octets
  if (ipaddr.IPv4.isValid(trimmed) && !ipaddr.IPv4.isValidFourPartDecimal(trimmed)) {
    throw new Error(
      "web_fetch requires standard dotted-quad IPv4 (e.g. 127.0.0.1). Octal/hex octets are not allowed.",
    );
  }
  return trimmed;
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/**
 * Create a custom DNS lookup that validates all resolved IPs against the blocklist.
 * Used by undici Agent so resolution and validation happen at connect time—no TOCTOU.
 *
 * Node 20+ (and undici with autoSelectFamily) may pass options.all=true. In that case,
 * the callback must return callback(null, addresses) with an array of {address, family},
 * not callback(null, address, family). Returning the wrong format causes
 * "Invalid IP address: undefined" because Node expects addresses[0].address.
 */
export function createValidatingLookup(): (
  hostname: string,
  options: LookupOneOptions | LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string | import("dns").LookupAddress[], family?: number) => void,
) => void {
  return (hostname, options, callback) => {
    const rawHost = stripIpv6Brackets(hostname);
    if (hostname.includes("%") || rawHost.includes("%")) {
      callback(new Error(BLOCKED_IP_ERROR) as NodeJS.ErrnoException, "", 0);
      return;
    }
    if ((hostname.startsWith("[") || ipaddr.isValid(rawHost)) && (!ipaddr.isValid(rawHost) || isBlockedIP(rawHost))) {
      callback(new Error(BLOCKED_IP_ERROR) as NodeJS.ErrnoException, "", 0);
      return;
    }
    const normalizedOptions =
      typeof options === "object" && options !== null
        ? { ...options }
        : { family: typeof options === "number" ? options : undefined };
    const callerWantsAll = normalizedOptions.all === true;
    const opts = { ...normalizedOptions, all: true } as LookupAllOptions;
    dnsLookup(rawHost, opts)
      .then((result) => {
        const addresses = Array.isArray(result) ? result : [{ address: result as string, family: 4 }];
        for (const { address } of addresses) {
          if (isBlockedIP(address)) {
            callback(new Error(BLOCKED_IP_ERROR) as NodeJS.ErrnoException, "", 0);
            return;
          }
        }
        const first = addresses[0];
        if (!first) {
          callback(new Error("web_fetch: no addresses resolved.") as NodeJS.ErrnoException, "", 0);
          return;
        }
        if (callerWantsAll) {
          callback(null, addresses);
        } else {
          callback(null, first.address, first.family);
        }
      })
      .catch((err) => {
        callback(err as NodeJS.ErrnoException, "", 0);
      });
  };
}

/**
 * Validate URL structure and hostname. Does NOT resolve DNS here—that happens
 * at connect time via the validating lookup to prevent DNS rebinding.
 */
export function validateSafeUrl(urlInput: string): string {
  const trimmed = typeof urlInput === "string" ? urlInput.trim() : "";
  if (!trimmed) throw new Error("web_fetch requires a valid url.");

  // Reject IPv6 zone indices (% or %25) before WHATWG URL parsing as well,
  // since Node's URL constructor throws a generic Invalid URL on [fe80::1%25en0].
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/(?:[^/?#@]*@)?\[[^\]]*%/i.test(trimmed)) {
    throw new Error("web_fetch rejects IPv6 zone indices: cannot access private, loopback, or internal addresses.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("web_fetch requires a valid, well-formed URL.");
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `web_fetch only allows http and https URLs. Protocol "${parsed.protocol}" is not permitted.`,
    );
  }

  const hostname = parsed.hostname;
  if (!hostname) throw new Error("web_fetch requires a URL with a valid host.");

  if ((hostname.startsWith("[") && !hostname.endsWith("]")) || (!hostname.startsWith("[") && hostname.endsWith("]"))) {
    throw new Error("web_fetch requires a valid, well-formed URL.");
  }

  const rawHost = stripIpv6Brackets(hostname);
  if (!rawHost) throw new Error("web_fetch requires a URL with a valid host.");

  if (hostname.includes("%") || rawHost.includes("%") || /%25/i.test(rawHost)) {
    throw new Error("web_fetch rejects IPv6 zone indices: cannot access private, loopback, or internal addresses.");
  }

  normalizeOrRejectHostname(rawHost);

  // When hostname is an IPv4 or bracketed IPv6 literal, net.connect skips DNS—our lookup never runs.
  // Node's parsed.hostname keeps '[' and ']' for IPv6, so validate rawHost here.
  if (hostname.startsWith("[") || ipaddr.isValid(rawHost)) {
    if (!ipaddr.isValid(rawHost) || isBlockedIP(rawHost)) {
      throw new Error(BLOCKED_IP_ERROR);
    }
  }

  return parsed.href;
}
