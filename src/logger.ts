import { appendFileSync, chmodSync, statSync, renameSync, existsSync, mkdirSync } from "fs";
import { dirname } from "path";
import { inspect } from "util";

export interface Logger {
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
  debug(message: string, meta?: unknown): void;
}

const MAX_LOG_SIZE = 5 * 1024 * 1024; // 5MB

let dirCreated = false;
let logCount = 0;

const TELEGRAM_BOT_TOKEN_RE = /(?:(?<=\bbot)|\b)\d{6,12}:[A-Za-z0-9_-]{30,}(?![A-Za-z0-9_-])/g;
const ANTHROPIC_KEY_RE = /sk-ant-[A-Za-z0-9_-]{16,}/g;
const OPENAI_KEY_RE = /sk-[A-Za-z0-9_-]{20,}/g;
const GH_CLASSIC_TOKEN_RE = /gh[pousr]_[A-Za-z0-9_]{20,}/g;
const GH_FINE_TOKEN_RE = /github_pat_[A-Za-z0-9_]{20,}/g;
const HF_TOKEN_RE = /hf_[A-Za-z0-9]{20,}/g;
const GOOGLE_API_KEY_RE = /AIza[0-9A-Za-z_-]{30,}/g;
const URL_USERINFO_RE = /:\/\/[^/\s:@]+:[^/\s@]+@/g;

export function redactSensitiveLog(text: string): string {
  return text
    .replace(TELEGRAM_BOT_TOKEN_RE, "[REDACTED_BOT_TOKEN]")
    .replace(ANTHROPIC_KEY_RE, "[REDACTED_API_KEY]")
    .replace(OPENAI_KEY_RE, "[REDACTED_API_KEY]")
    .replace(GH_CLASSIC_TOKEN_RE, "[REDACTED_TOKEN]")
    .replace(GH_FINE_TOKEN_RE, "[REDACTED_TOKEN]")
    .replace(HF_TOKEN_RE, "[REDACTED_TOKEN]")
    .replace(GOOGLE_API_KEY_RE, "[REDACTED_API_KEY]")
    .replace(URL_USERINFO_RE, "://[REDACTED_CREDENTIALS]@");
}

function writeToLog(level: string, message: string, meta?: unknown) {
  const metaStr = meta !== undefined ? ` ${inspect(meta)}` : "";
  const line = redactSensitiveLog(`[${new Date().toISOString()}] [${level}] ${message}${metaStr}\n`);

  if (level === "ERROR") {
    console.error(line.trim());
  } else {
    console.log(line.trim());
  }

  const logFile = process.env.PEW_LOG_FILE;
  if (logFile) {
    try {
      if (!dirCreated) {
        const dir = dirname(logFile);
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
        try { chmodSync(dir, 0o700); } catch { /* best-effort */ }
        dirCreated = true;
      }

      if (++logCount % 100 === 0) {
        const stats = statSync(logFile, { throwIfNoEntry: false });
        if (stats && stats.size >= MAX_LOG_SIZE) {
          try {
            renameSync(logFile, `${logFile}.1`);
            try { chmodSync(`${logFile}.1`, 0o600); } catch { /* best-effort */ }
          } catch {
            /* ignore race condition */
          }
        }
      }

      const existed = existsSync(logFile);
      appendFileSync(logFile, line, { encoding: "utf-8", mode: 0o600 });
      if (!existed) {
        try { chmodSync(logFile, 0o600); } catch { /* best-effort */ }
      }
    } catch {
      // Fallback, don't crash the app if logging fails
    }
  }
}

class DefaultLogger implements Logger {
  info(message: string, meta?: unknown): void {
    writeToLog("INFO", message, meta);
  }

  warn(message: string, meta?: unknown): void {
    writeToLog("WARN", message, meta);
  }

  error(message: string, meta?: unknown): void {
    writeToLog("ERROR", message, meta);
  }

  debug(message: string, meta?: unknown): void {
    if (process.env.DEBUG) writeToLog("DEBUG", message, meta);
  }
}

let singletonLogger: Logger | null = null;

export function getLogger(): Logger {
  if (!singletonLogger) {
    singletonLogger = new DefaultLogger();
  }
  return singletonLogger;
}
