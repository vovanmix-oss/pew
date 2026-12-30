import { Type } from "@mariozechner/pi-ai";
import type { TextContent } from "@mariozechner/pi-ai";
import {
  createReadTool,
  createEditTool,
  createWriteTool,
  createBashTool,
  createGrepTool,
  createFindTool,
  createLsTool,
} from "@mariozechner/pi-coding-agent";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { spawn, spawnSync } from "child_process";
import { randomUUID } from "crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "fs";
import { homedir } from "os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { SECRET_ENV_VARS } from "./config.ts";
import type { Tool, ToolResult, AppConfig, AgentContext } from "./types.ts";
import { Agent, fetch as undiciFetch } from "undici";
import { appendMemory } from "./memory.ts";
import { getLogger } from "./logger.ts";
import { validateSafeUrl, createValidatingLookup } from "./url-sanitizer.ts";
import { runAgentLoop } from "./agent.ts";
import { ClientType } from "./types.ts";
import type { Message, AgentDef } from "./types.ts";

const logger = getLogger();

const PEW_ROOT = resolve(import.meta.dirname, "..");
const PEW_BIN = resolve(PEW_ROOT, "bin");
const PEW_TOOLS_DIR = resolve(PEW_ROOT, "tools");
const PEW_AGENTS_DIR = resolve(PEW_ROOT, "agents");

const HOMEBREW_PATH = "/opt/homebrew/bin:/usr/local/bin";
const UNICODE_SPACES_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

const SAFE_ENV_EXACT = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "TERM",
  "USER",
  "LOGNAME",
  "SHELL",
  "TZ",
  "CI",
  "FORCE_COLOR",
  "NO_COLOR",
]);

export function buildAgentSubprocessEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (SECRET_ENV_VARS.has(k) || SECRET_ENV_VARS.has(upper)) {
      continue;
    }
    if (
      SAFE_ENV_EXACT.has(k) ||
      k.startsWith("LC_") ||
      k.startsWith("XDG_")
    ) {
      sanitized[k] = v;
    }
  }
  return sanitized;
}

const PROTECTED_LOG_FILE_RE = /\.log(?:\.\d+)?$/i;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const GREP_MAX_LINE_LENGTH = 500;
const IMAGE_SNIFF_BYTES = 4100;

const PROTECTED_CONFIG_PATH = resolve(PEW_ROOT, "config.json");
const PROTECTED_IDENTITY_FILES = new Set(["soul.md", "agent.md", "user.md"]);
const PROTECTED_HARDCODED_SKILL_DIRS = [
  "gh",
  "huggingface-cli",
  "cron",
  "skill-creator",
  "pew-service",
] as const;

const PROTECTED_BASH_RE =
  /(?:config\.j[a-z*?[\]]*|\.authorized[_a-z*?[\]]*|(?:^|[\s"'`=/\\<>|;&()])\.env(?:\.[A-Za-z0-9._*?[\]-]+)?(?:$|[\s"'`<>|;&()])|(?:^|[\s"'`=/\\<>|;&()])\.git(?:$|[\s"'`/\\<>|;&()]))/i;

const UNCONFINED_BASH_RE =
  /(?:(?:^|[\s"'`=|;&(])(?:~\/|~(?=$|[\s"'`|;&)])|\$HOME\b|\$\{HOME\}|\/Users\/|\/home\/|\/Library\/)|(?:^|[\s"'`=/\\])\.\.(?:$|[\s"'`/\\])|\.(?:ssh|aws|gnupg|kube|docker|netrc)\b)/i;

const SELF_MUTATION_BASH_RE =
  /(?:\bpew-cron(?:-cli)?\b|\bpew-service\b|\blaunchctl\b|\bpew-skill-creator\s+create\b|\bcron\.json\b|\bskills\.json\b|>{1,2}\|?\s*["']?(?:[^\s"'`]*[\/\\])?(?:SOUL|agent|USER)\.md\b|\b(?:rm|mv|cp|ln|tee|sed|perl|awk|chmod|chown|truncate|touch|dd|install|patch|ed|ex|vi|vim|nano|python\d*|node|ruby|php|sh|bash|zsh)\b[^|;&]*\b(?:SOUL|agent|USER)\.md\b)/i;

export const PROTECTED_OUTPUT_LINE_RE =
  /(?:^|[\/\s])(?:\.authorized_chats|\.env(?:\.[A-Za-z0-9._-]+)?|config\.json)(?:$|[\/:\s-])/i;

const PROTECTED_GLOB_RE =
  /(?:^|[\/\s*])(?:\.authorized[_a-z*?[\]-]*|\.env(?:\.[A-Za-z0-9._*?[\]-]*|\*+)?|config\.j[a-z*?[\]-]*)(?:$|[\/:\s*])/i;

export const CAN_USE_SANDBOX_EXEC: boolean =
  process.platform === "darwin" &&
  existsSync("/usr/bin/sandbox-exec") &&
  spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "ignore" }).status === 0;

let sandboxInactiveWarned = false;

export function warnIfSandboxInactive(canUseSandbox = CAN_USE_SANDBOX_EXEC, forceResetForTest = false): void {
  if (forceResetForTest) {
    sandboxInactiveWarned = false;
  }
  if (!canUseSandbox && !sandboxInactiveWarned) {
    sandboxInactiveWarned = true;
    logger.warn(
      "[Security] macOS sandbox-exec is unavailable or disabled; bash subprocesses are running without OS-level Seatbelt sandboxing.",
    );
  }
}

warnIfSandboxInactive();

function isUnconfinedToolsAllowed(): boolean {
  return process.env.PEW_ALLOW_UNCONFINED_TOOLS === "1";
}

function isSelfMutationAllowed(): boolean {
  return process.env.PEW_ALLOW_SELF_MUTATION === "1";
}

function resolveRealOrAncestor(targetPath: string): string {
  if (existsSync(targetPath)) {
    try {
      return realpathSync(targetPath);
    } catch {
      return targetPath;
    }
  }
  const parent = dirname(targetPath);
  if (parent === targetPath) return targetPath;
  return join(resolveRealOrAncestor(parent), basename(targetPath));
}

function isWithinDir(candidateReal: string, rootReal: string): boolean {
  if (candidateReal === rootReal) return true;
  const prefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  return candidateReal.startsWith(prefix);
}

/** Match pi-coding-agent expandPath (@ prefix, unicode spaces, and ~ expansion). */
export function normalizeToolCandidatePath(agentDir: string, rawPath: string): string {
  let normalized = rawPath.trim().replace(UNICODE_SPACES_RE, " ");
  while (normalized.startsWith("@")) {
    normalized = normalized.slice(1).trim();
  }
  if (normalized === "~") {
    normalized = homedir();
  } else if (normalized.startsWith("~/") || normalized.startsWith("~\\")) {
    normalized = homedir() + normalized.slice(1);
  }
  return isAbsolute(normalized) ? resolve(normalized) : resolve(agentDir, normalized);
}

function getProtectedConfigPaths(): string[] {
  const paths = [PROTECTED_CONFIG_PATH];
  const envCfg = process.env.PEW_CONFIG?.trim();
  if (envCfg) paths.push(resolve(envCfg));
  return [...new Set(paths.flatMap((p) => [p, resolveRealOrAncestor(p)]))];
}

function getProtectedLogPaths(): string[] {
  const envLog = process.env.PEW_LOG_FILE?.trim();
  if (!envLog) return [];
  const raw = resolve(envLog);
  return [...new Set([raw, resolveRealOrAncestor(raw), `${raw}.1`, `${resolveRealOrAncestor(raw)}.1`])];
}

function getProtectedCronPaths(): string[] {
  const paths = [resolve(PEW_ROOT, "cron.json")];
  const envCron = process.env.PEW_CRON_SCHEDULE?.trim();
  if (envCron) paths.push(resolve(envCron));
  return [
    ...new Set(
      paths.flatMap((p) => {
        const real = resolveRealOrAncestor(p);
        return [p, `${p}.tmp`, real, `${real}.tmp`];
      }),
    ),
  ];
}

function getDynamicProtectedBasenames(): string[] {
  const names = new Set<string>();
  for (const p of getProtectedConfigPaths()) names.add(basename(p).toLowerCase());
  for (const p of getProtectedLogPaths()) names.add(basename(p).toLowerCase());
  const envCron = process.env.PEW_CRON_SCHEDULE?.trim();
  if (envCron) {
    const base = basename(resolve(envCron)).toLowerCase();
    names.add(base);
    names.add(`${base}.tmp`);
  }
  return [...names];
}

function hasProtectedSegment(realPath: string): boolean {
  const parts = realPath.split(/[\/]/).filter(Boolean);
  for (const seg of parts) {
    const lower = seg.toLowerCase();
    if (
      lower === ".authorized_chats" ||
      lower === ".env" ||
      lower.startsWith(".env.") ||
      lower === ".git"
    ) {
      return true;
    }
  }
  return false;
}

export function assertSafeBashCommand(command: unknown): void {
  if (typeof command !== "string" || !command.trim()) return;
  if (PROTECTED_BASH_RE.test(command)) {
    throw new Error("Access to protected credential or authorization files via bash is blocked.");
  }
  if (!isUnconfinedToolsAllowed() && UNCONFINED_BASH_RE.test(command)) {
    throw new Error("Bash access outside the agent workspace is blocked.");
  }
  if (!isSelfMutationAllowed() && SELF_MUTATION_BASH_RE.test(command)) {
    throw new Error("Self-mutation of cron schedules, skills, service, or identity files via bash is blocked unless PEW_ALLOW_SELF_MUTATION=1.");
  }
}

function escapeSeatbeltLiteral(p: string): string {
  return p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function collectAncestorsUnderUsers(targetReal: string, usersReal: string): string[] {
  const out: string[] = [];
  let cur = dirname(targetReal);
  while (cur && cur !== "/" && cur !== dirname(cur)) {
    if (isWithinDir(cur, usersReal) && cur !== usersReal) {
      out.push(cur);
    }
    cur = dirname(cur);
  }
  return out;
}

export function buildSeatbeltProfile(agentDir: string): string {
  const realPewRoot = resolveRealOrAncestor(PEW_ROOT);
  const realAgentDir = resolveRealOrAncestor(resolve(agentDir));
  const realToolsDir = resolveRealOrAncestor(PEW_TOOLS_DIR);
  const realAgentsRoot = resolveRealOrAncestor(PEW_AGENTS_DIR);
  const realCronPaths = getProtectedCronPaths();
  const realSkills = resolveRealOrAncestor(resolve(PEW_ROOT, "skills.json"));
  const realSkillsTmp = `${realSkills}.tmp`;
  const authPath = resolve(agentDir, ".authorized_chats");
  const realAuth = resolveRealOrAncestor(authPath);
  const protectedConfigs = getProtectedConfigPaths();
  const protectedLogs = getProtectedLogPaths();

  const rules: string[] = [
    "(version 1)",
    "(allow default)",
  ];

  if (!isUnconfinedToolsAllowed()) {
    // Confine filesystem writes strictly to agent workspace and temp/dev scratch (cron/skills/tools require PEW_ALLOW_SELF_MUTATION=1).
    const cronWriteLiterals = realCronPaths
      .map((p) => `(literal "${escapeSeatbeltLiteral(p)}")`)
      .join(" ");
    const selfMutationWrites = isSelfMutationAllowed()
      ? ` (subpath "${escapeSeatbeltLiteral(realToolsDir)}") ${cronWriteLiterals} (literal "${escapeSeatbeltLiteral(realSkills)}") (literal "${escapeSeatbeltLiteral(realSkillsTmp)}")`
      : "";
    rules.push(
      '(deny file-write* (subpath "/"))',
      `(allow file-write* (subpath "/dev") (subpath "/private/tmp") (subpath "/tmp") (subpath "/private/var/folders") (subpath "/var/folders") (subpath "${escapeSeatbeltLiteral(realAgentDir)}")${selfMutationWrites})`,
      "(deny file-link)",
      "(deny job-creation)",
      "(deny signal)",
      "(allow signal (target same-sandbox))",
      "(deny lsopen)",
      "(deny appleevent-send)",
      '(deny mach-lookup (global-name "com.apple.pasteboard.1") (global-name "com.apple.SecurityServer") (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.securityd.xpc") (global-name "com.apple.secd"))',
      "(deny network-inbound)",
      "(deny network-bind)",
      '(deny network-outbound (remote ip "localhost:*"))',
      "(deny network-outbound (remote unix-socket))",
    );

    if (process.env.PEW_DENY_BASH_NETWORK === "1") {
      rules.push("(deny network-outbound)");
    }

    // Block reading arbitrary user home directories (e.g. credential stores, sibling projects).
    const realUsers = resolveRealOrAncestor("/Users");
    const ancestorMeta = [
      ...new Set([
        ...collectAncestorsUnderUsers(realPewRoot, realUsers),
        ...collectAncestorsUnderUsers(realAgentDir, realUsers),
      ]),
    ]
      .map((a) => `(literal "${escapeSeatbeltLiteral(a)}")`)
      .join(" ");

    rules.push(
      `(deny file-read* (subpath "/Users") (subpath "${escapeSeatbeltLiteral(realUsers)}"))`,
    );
    if (ancestorMeta) {
      rules.push(`(allow file-read-metadata ${ancestorMeta})`);
    }
    rules.push(
      `(allow file-read* (literal "/Users") (literal "${escapeSeatbeltLiteral(realUsers)}") (subpath "${escapeSeatbeltLiteral(realPewRoot)}") (subpath "${escapeSeatbeltLiteral(realAgentDir)}"))`,
    );

    // Isolate sibling agent workspaces under PEW_ROOT/agents/*
    if (existsSync(realAgentsRoot)) {
      try {
        for (const entry of readdirSync(realAgentsRoot)) {
          const sibling = resolveRealOrAncestor(join(realAgentsRoot, entry));
          if (sibling !== realAgentDir && !isWithinDir(realAgentDir, sibling)) {
            rules.push(`(deny file-read* file-write* (subpath "${escapeSeatbeltLiteral(sibling)}"))`);
          }
        }
      } catch {
        /* ignore */
      }
    }
  }

  // Protect system-prompt identity files and cron/skills state unless PEW_ALLOW_SELF_MUTATION=1.
  if (!isSelfMutationAllowed()) {
    const identityLiterals = ["SOUL.md", "agent.md", "USER.md"].flatMap((file) => {
      const canonicalInDir = join(realAgentDir, file);
      const resolvedTarget = resolveRealOrAncestor(resolve(agentDir, file));
      return canonicalInDir === resolvedTarget
        ? [`(literal "${escapeSeatbeltLiteral(canonicalInDir)}")`]
        : [
            `(literal "${escapeSeatbeltLiteral(canonicalInDir)}")`,
            `(literal "${escapeSeatbeltLiteral(resolvedTarget)}")`,
          ];
    });
    const cronDenyLiterals = realCronPaths
      .map((p) => `(literal "${escapeSeatbeltLiteral(p)}")`)
      .join(" ");
    rules.push(`(deny file-write* ${identityLiterals.join(" ")})`);
    rules.push(
      `(deny file-read* file-write* ${cronDenyLiterals} (literal "${escapeSeatbeltLiteral(realSkills)}") (literal "${escapeSeatbeltLiteral(realSkillsTmp)}"))`,
    );
  }

  // Unconditional final deny (last matching rule wins in SBPL) on credentials, auth files, logs, .git, hardcoded skills, and PEW source mutation.
  const configLiterals = [
    `(literal "${escapeSeatbeltLiteral(PROTECTED_CONFIG_PATH)}")`,
    ...protectedConfigs.map((p) => `(literal "${escapeSeatbeltLiteral(p)}")`),
  ].join(" ");
  const logLiterals = protectedLogs
    .map((p) => `(literal "${escapeSeatbeltLiteral(p)}")`)
    .join(" ");
  const realSrcDir = resolveRealOrAncestor(resolve(PEW_ROOT, "src"));
  const realBinDir = resolveRealOrAncestor(resolve(PEW_ROOT, "bin"));
  const realScriptsDir = resolveRealOrAncestor(resolve(PEW_ROOT, "scripts"));
  const realGitDir = resolveRealOrAncestor(resolve(PEW_ROOT, ".git"));
  const hardcodedSkillSubpaths = PROTECTED_HARDCODED_SKILL_DIRS
    .map((id) => `(subpath "${escapeSeatbeltLiteral(resolveRealOrAncestor(resolve(PEW_TOOLS_DIR, id)))}")`)
    .join(" ");

  rules.push(
    `(deny file-write* (subpath "${escapeSeatbeltLiteral(realSrcDir)}") (subpath "${escapeSeatbeltLiteral(realBinDir)}") (subpath "${escapeSeatbeltLiteral(realScriptsDir)}") ${hardcodedSkillSubpaths})`,
    `(deny file-read* file-write* ${configLiterals}${logLiterals ? ` ${logLiterals}` : ""} (literal "${escapeSeatbeltLiteral(authPath)}") (literal "${escapeSeatbeltLiteral(realAuth)}") (subpath "${escapeSeatbeltLiteral(realGitDir)}") (regex #"/\\.authorized_chats$") (regex #"/\\.env(\\..+)?$") (regex #"/\\.git(/|$)") (regex #"/[^/]+\\.log(\\.[0-9]+)?$"))`,
  );

  return rules.join(" ");
}

export function wrapProtectedBashCommand(command: string, agentDir: string): string {
  assertSafeBashCommand(command);
  if (!CAN_USE_SANDBOX_EXEC || process.env.PEW_DISABLE_SANDBOX_EXEC === "1") {
    warnIfSandboxInactive(false);
    return command;
  }
  const profile = buildSeatbeltProfile(agentDir);
  const quotedProfile = `'${profile.replace(/'/g, "'\\''")}'`;
  const quotedCmd = `'${command.replace(/'/g, "'\\''")}'`;
  return `/usr/bin/sandbox-exec -p ${quotedProfile} /bin/bash -c ${quotedCmd}`;
}

export function assertSafeToolPath(
  agentDir: string,
  candidatePath: unknown,
  mode: "read" | "write" = "read",
): void {
  if (typeof candidatePath !== "string" || !candidatePath.trim()) return;
  const resolvedCandidate = normalizeToolCandidatePath(agentDir, candidatePath);
  const realCandidate = resolveRealOrAncestor(resolvedCandidate);
  const protectedConfigs = getProtectedConfigPaths();
  const protectedLogs = getProtectedLogPaths();
  const base = basename(realCandidate).toLowerCase();
  const rawBase = basename(resolvedCandidate).toLowerCase();
  if (
    protectedConfigs.includes(resolvedCandidate) ||
    protectedConfigs.includes(realCandidate) ||
    protectedLogs.includes(resolvedCandidate) ||
    protectedLogs.includes(realCandidate) ||
    base === ".authorized_chats" ||
    rawBase === ".authorized_chats" ||
    base === ".env" ||
    rawBase === ".env" ||
    base.startsWith(".env.") ||
    rawBase.startsWith(".env.") ||
    PROTECTED_LOG_FILE_RE.test(base) ||
    PROTECTED_LOG_FILE_RE.test(rawBase) ||
    hasProtectedSegment(realCandidate)
  ) {
    throw new Error("Access to protected credential or authorization files is blocked.");
  }

  if (!isSelfMutationAllowed()) {
    const cronPaths = getProtectedCronPaths();
    const realSkills = resolveRealOrAncestor(resolve(PEW_ROOT, "skills.json"));
    const realSkillsTmp = `${realSkills}.tmp`;
    if (
      cronPaths.includes(resolvedCandidate) ||
      cronPaths.includes(realCandidate) ||
      realCandidate === realSkills ||
      realCandidate === realSkillsTmp
    ) {
      throw new Error("Access to cron or skills configuration files is blocked unless PEW_ALLOW_SELF_MUTATION=1.");
    }

    const realAgentDir = resolveRealOrAncestor(resolve(agentDir));
    if (
      mode === "write" &&
      (dirname(realCandidate) === realAgentDir || dirname(resolvedCandidate) === resolve(agentDir)) &&
      (PROTECTED_IDENTITY_FILES.has(base) || PROTECTED_IDENTITY_FILES.has(basename(resolvedCandidate).toLowerCase()))
    ) {
      throw new Error("Write access to protected agent identity files (SOUL.md, agent.md, USER.md) is blocked.");
    }
  }

  if (mode === "write") {
    for (const id of PROTECTED_HARDCODED_SKILL_DIRS) {
      const skillDirReal = resolveRealOrAncestor(resolve(PEW_TOOLS_DIR, id));
      if (isWithinDir(realCandidate, skillDirReal)) {
        throw new Error("Write access to hardcoded skill directories is blocked.");
      }
    }
  }

  if (!isUnconfinedToolsAllowed()) {
    const realAgentDir = resolveRealOrAncestor(resolve(agentDir));
    const realToolsDir = resolveRealOrAncestor(PEW_TOOLS_DIR);
    const inAgent = isWithinDir(realCandidate, realAgentDir);
    const inTools = mode === "read" && isWithinDir(realCandidate, realToolsDir);
    if (!inAgent && !inTools) {
      throw new Error(
        mode === "write"
          ? "Write access outside the agent workspace is blocked."
          : "Read access outside the agent workspace is blocked.",
      );
    }
  }
}

function isProtectedEntryName(name: string): boolean {
  const lower = name.toLowerCase();
  if (
    lower === ".authorized_chats" ||
    lower === ".env" ||
    lower.startsWith(".env.") ||
    lower === ".git" ||
    lower === "config.json" ||
    PROTECTED_LOG_FILE_RE.test(lower)
  ) {
    return true;
  }
  return getDynamicProtectedBasenames().includes(lower);
}

function isProtectedResolvedPath(absPath: string): boolean {
  const lower = basename(absPath).toLowerCase();
  if (isProtectedEntryName(lower) || hasProtectedSegment(absPath)) return true;
  if (getProtectedConfigPaths().includes(absPath)) return true;
  if (getProtectedLogPaths().includes(absPath)) return true;
  if (!isSelfMutationAllowed()) {
    if (getProtectedCronPaths().includes(absPath)) return true;
    const realSkills = resolveRealOrAncestor(resolve(PEW_ROOT, "skills.json"));
    if (absPath === realSkills || absPath === `${realSkills}.tmp`) return true;
  }
  return false;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isProtectedOutputLine(line: string): boolean {
  if (PROTECTED_OUTPUT_LINE_RE.test(line)) return true;
  if (/(?:^|[\/\s])[^\/\s]+\.log(?:\.\d+)?(?:$|[\/:\s-])/i.test(line)) return true;
  const dynamicNames = getDynamicProtectedBasenames();
  if (dynamicNames.length > 0) {
    const dynRe = new RegExp(
      `(?:^|[\\/\\s])(?:${dynamicNames.map(escapeRegExp).join("|")})(?:$|[\\/:\\s-])`,
      "i",
    );
    if (dynRe.test(line)) return true;
  }
  return false;
}

function assertNoSymlinkChain(root: string, targetAbs: string, allowMissingLeaf: boolean): void {
  const resolvedTarget = resolve(targetAbs);
  const candidateBases = [
    resolve(root),
    resolveRealOrAncestor(resolve(root)),
    resolve(PEW_TOOLS_DIR),
    resolveRealOrAncestor(resolve(PEW_TOOLS_DIR)),
  ];
  const base = candidateBases.find((b) => isWithinDir(resolvedTarget, b));

  if (!base) {
    const leafSt = lstatSync(resolvedTarget, { throwIfNoEntry: false });
    if (leafSt?.isSymbolicLink()) {
      throw new Error("Access via symbolic links is blocked.");
    }
    return;
  }

  const baseSt = lstatSync(base, { throwIfNoEntry: false });
  if (baseSt?.isSymbolicLink()) {
    throw new Error("Access via symbolic links is blocked.");
  }

  const rel = relative(base, resolvedTarget);
  if (!rel) return;
  const parts = rel.split(sep).filter(Boolean);
  let cur = base;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) {
      if (allowMissingLeaf) return;
      return;
    }
    if (st.isSymbolicLink()) {
      throw new Error("Access via symbolic links is blocked.");
    }
  }
}

function safeReadBufferNoFollow(root: string, absPath: string): Buffer {
  assertSafeToolPath(root, absPath, "read");
  assertNoSymlinkChain(root, absPath, false);
  const st = lstatSync(absPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error("Access via symbolic links or non-regular files is blocked.");
  }
  const fd = openSync(absPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error("Access to non-regular files is blocked.");
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function safeWriteTextNoFollow(root: string, absPath: string, content: string): void {
  assertSafeToolPath(root, absPath, "write");
  assertNoSymlinkChain(root, absPath, true);
  const existing = lstatSync(absPath, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error("Write access via symbolic links or non-regular files is blocked.");
    }
    if (existing.nlink > 1) {
      throw new Error("Write access to hard-linked files is blocked.");
    }
  }
  const fd = openSync(
    absPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error("Write access to non-regular files is blocked.");
    }
    if (fst.nlink > 1) {
      throw new Error("Write access to hard-linked files is blocked.");
    }
    fchmodSync(fd, 0o600);
    ftruncateSync(fd, 0);
    writeFileSync(fd, content, "utf-8");
  } finally {
    closeSync(fd);
  }
}

function sniffImageMimeType(buf: Buffer): string | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function killProcessGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already exited */
    }
  }
}

function globToRegExp(rawGlob: string): RegExp {
  const normalized = rawGlob.replace(/\\/g, "/").replace(/^\.\//, "");
  let re = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
      let stars = 0;
      while (normalized[i + stars] === "*") stars++;
      if (stars >= 2) {
        if (normalized[i + stars] === "/") {
          re += "(?:.*/)?";
          i += stars + 1;
        } else {
          re += ".*";
          i += stars;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else {
      re += escapeRegExp(ch);
      i += 1;
    }
  }
  re += "$";
  return new RegExp(re, "i");
}

function matchesGlob(relPath: string, rawGlob: string, re: RegExp): boolean {
  const posix = relPath.split(sep).join("/");
  if (rawGlob.includes("/") || rawGlob.includes("\\")) {
    return re.test(posix);
  }
  return re.test(basename(posix)) || re.test(posix);
}

function walkSafeRegularFiles(root: string, searchDirAbs: string): string[] {
  const files: string[] = [];
  const stack: string[] = [searchDirAbs];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    entries.sort((a, b) => a.localeCompare(b));
    for (const entry of entries) {
      if (entry === "node_modules" || isProtectedEntryName(entry)) continue;
      const fullPath = join(dir, entry);
      if (isProtectedResolvedPath(fullPath)) continue;
      let st;
      try {
        st = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        stack.push(fullPath);
      } else if (st.isFile()) {
        files.push(fullPath);
      }
    }
  }
  return files;
}

const createPiTools = (root: string, knownAgents: readonly string[] = []): AgentTool<any>[] => {
  const readTool = createReadTool(root, {
    operations: {
      access: async (absPath: string) => {
        assertSafeToolPath(root, absPath, "read");
        assertNoSymlinkChain(root, absPath, false);
        const st = lstatSync(absPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error("Access via symbolic links or non-regular files is blocked.");
        }
        const fd = openSync(absPath, constants.O_RDONLY | constants.O_NOFOLLOW);
        closeSync(fd);
      },
      readFile: async (absPath: string) => safeReadBufferNoFollow(root, absPath),
      detectImageMimeType: async (absPath: string) => {
        assertSafeToolPath(root, absPath, "read");
        assertNoSymlinkChain(root, absPath, false);
        const st = lstatSync(absPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error("Access via symbolic links or non-regular files is blocked.");
        }
        const fd = openSync(absPath, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const fst = fstatSync(fd);
          if (!fst.isFile()) {
            throw new Error("Access to non-regular files is blocked.");
          }
          const buf = Buffer.alloc(IMAGE_SNIFF_BYTES);
          const bytesRead = readSync(fd, buf, 0, IMAGE_SNIFF_BYTES, 0);
          return sniffImageMimeType(buf.subarray(0, bytesRead));
        } finally {
          closeSync(fd);
        }
      },
    },
  });

  const writeTool = createWriteTool(root, {
    operations: {
      mkdir: async (dir: string) => {
        assertSafeToolPath(root, dir, "write");
        assertNoSymlinkChain(root, dir, true);
        mkdirSync(dir, { recursive: true });
        assertNoSymlinkChain(root, dir, false);
      },
      writeFile: async (absPath: string, content: string) => {
        safeWriteTextNoFollow(root, absPath, content);
      },
    },
  });

  const editTool = createEditTool(root, {
    operations: {
      access: async (absPath: string) => {
        assertSafeToolPath(root, absPath, "write");
        assertNoSymlinkChain(root, absPath, false);
        const st = lstatSync(absPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error("Write access via symbolic links or non-regular files is blocked.");
        }
        if (st.nlink > 1) {
          throw new Error("Write access to hard-linked files is blocked.");
        }
      },
      readFile: async (absPath: string) => safeReadBufferNoFollow(root, absPath),
      writeFile: async (absPath: string, content: string) => {
        safeWriteTextNoFollow(root, absPath, content);
      },
    },
  });

  const bashTool = createBashTool(root, {
    spawnHook: ({ command, cwd, env }) => ({
      command: wrapProtectedBashCommand(command, root),
      cwd,
      env: {
        ...buildAgentSubprocessEnv(env),
        GIT_CONFIG_GLOBAL: "/dev/null",
        PATH: `${PEW_BIN}:${HOMEBREW_PATH}:${env.PATH || ""}`,
        PEW_CRON_SCHEDULE: resolve(PEW_ROOT, "cron.json"),
        ...(knownAgents.length > 0 ? { PEW_KNOWN_AGENTS: knownAgents.join(",") } : {}),
      },
    }),
    operations: {
      exec: (command, cwd, { onData, signal, timeout, env }) =>
        new Promise((resolveExec, rejectExec) => {
          if (!existsSync(cwd)) {
            rejectExec(new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`));
            return;
          }
          const child = spawn("/bin/bash", ["-c", command], {
            cwd,
            detached: true,
            env: env ?? buildAgentSubprocessEnv(process.env),
            stdio: ["ignore", "pipe", "pipe"],
          });
          let timedOut = false;
          let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
          if (timeout !== undefined && timeout > 0) {
            timeoutHandle = setTimeout(() => {
              timedOut = true;
              killProcessGroup(child.pid);
            }, timeout * 1000);
          }
          const onAbort = () => {
            killProcessGroup(child.pid);
          };
          if (signal) {
            if (signal.aborted) {
              onAbort();
            } else {
              signal.addEventListener("abort", onAbort, { once: true });
            }
          }
          child.stdout?.on("data", onData);
          child.stderr?.on("data", onData);
          child.on("error", (err) => {
            if (timeoutHandle) clearTimeout(timeoutHandle);
            if (signal) signal.removeEventListener("abort", onAbort);
            killProcessGroup(child.pid);
            rejectExec(err);
          });
          child.on("close", (code) => {
            if (timeoutHandle) clearTimeout(timeoutHandle);
            if (signal) signal.removeEventListener("abort", onAbort);
            killProcessGroup(child.pid);
            if (signal?.aborted) {
              rejectExec(new Error("aborted"));
              return;
            }
            if (timedOut) {
              rejectExec(new Error(`timeout:${timeout}`));
              return;
            }
            resolveExec({ exitCode: code });
          });
        }),
    },
  });

  const baseGrepTool = createGrepTool(root);
  const grepTool: AgentTool<any> = {
    name: "grep",
    label: baseGrepTool.label,
    description: baseGrepTool.description,
    parameters: baseGrepTool.parameters,
    execute: async (
      _toolCallId,
      params: {
        pattern: string;
        path?: string;
        glob?: string;
        ignoreCase?: boolean;
        literal?: boolean;
        context?: number;
        limit?: number;
      },
      signal,
    ) => {
      if (signal?.aborted) throw new Error("Operation aborted");
      if (typeof params.pattern === "string" && params.pattern.trim().startsWith("-")) {
        throw new Error("Tool pattern cannot start with '-'.");
      }
      if (typeof params.glob === "string" && params.glob.trim().startsWith("-")) {
        throw new Error("Tool glob cannot start with '-'.");
      }
      const searchPath = normalizeToolCandidatePath(root, params.path ?? ".");
      assertSafeToolPath(root, searchPath, "read");
      assertNoSymlinkChain(root, searchPath, false);
      const st = lstatSync(searchPath);
      if (st.isSymbolicLink()) {
        throw new Error("Access via symbolic links is blocked.");
      }

      let candidateFiles: string[];
      if (st.isFile()) {
        candidateFiles = isProtectedResolvedPath(searchPath) ? [] : [searchPath];
      } else if (st.isDirectory()) {
        candidateFiles = walkSafeRegularFiles(root, searchPath);
      } else {
        throw new Error("Access to non-regular files is blocked.");
      }

      if (params.glob && params.glob.trim()) {
        const globStr = params.glob.trim();
        const globRe = globToRegExp(globStr);
        candidateFiles = candidateFiles.filter((filePath) => {
          const rel = st.isFile() ? basename(filePath) : relative(searchPath, filePath);
          return matchesGlob(rel, globStr, globRe);
        });
      }

      const flags = params.ignoreCase ? "i" : "";
      let matcher: RegExp;
      try {
        matcher = params.literal
          ? new RegExp(escapeRegExp(params.pattern), flags)
          : new RegExp(params.pattern, flags);
      } catch (err) {
        throw new Error(`Invalid grep pattern: ${err instanceof Error ? err.message : String(err)}`);
      }

      const maxMatches = params.limit !== undefined && params.limit > 0 ? Math.floor(params.limit) : 100;
      const contextLines = params.context !== undefined && params.context > 0 ? Math.floor(params.context) : 0;

      const outputLines: string[] = [];
      let totalMatches = 0;

      for (const filePath of candidateFiles) {
        if (signal?.aborted) throw new Error("Operation aborted");
        if (totalMatches >= maxMatches) break;
        if (isProtectedResolvedPath(filePath)) continue;
        assertSafeToolPath(root, filePath, "read");

        let fstPre;
        try {
          fstPre = lstatSync(filePath);
        } catch {
          continue;
        }
        if (fstPre.isSymbolicLink() || !fstPre.isFile() || fstPre.size > MAX_GREP_FILE_BYTES) {
          continue;
        }

        let buf: Buffer;
        try {
          const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const fst = fstatSync(fd);
            if (!fst.isFile() || fst.size > MAX_GREP_FILE_BYTES) continue;
            buf = readFileSync(fd);
          } finally {
            closeSync(fd);
          }
        } catch {
          continue;
        }

        if (buf.includes(0)) continue;
        const lines = buf.toString("utf-8").split(/\r?\n/);
        const matchIndices: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          if (matcher.test(lines[i])) {
            matchIndices.push(i);
            totalMatches++;
            if (totalMatches >= maxMatches) break;
          }
        }
        if (matchIndices.length === 0) continue;

        const matchSet = new Set(matchIndices);
        const emitted = new Set<number>();
        const displayPath = st.isFile()
          ? basename(filePath)
          : relative(searchPath, filePath).split(sep).join("/");

        for (const idx of matchIndices) {
          const start = Math.max(0, idx - contextLines);
          const end = Math.min(lines.length - 1, idx + contextLines);
          for (let i = start; i <= end; i++) {
            if (emitted.has(i)) continue;
            emitted.add(i);
            const sepChar = matchSet.has(i) ? ":" : "-";
            const text =
              lines[i].length > GREP_MAX_LINE_LENGTH
                ? `${lines[i].slice(0, GREP_MAX_LINE_LENGTH)}...`
                : lines[i];
            outputLines.push(`${displayPath}${sepChar}${i + 1}${sepChar} ${text}`);
          }
        }
      }

      const filtered = outputLines.filter((line) => !isProtectedOutputLine(line)).join("\n").trim();
      return {
        content: [{ type: "text", text: filtered || "No matches found" }],
        details: undefined,
      };
    },
  };

  const baseFindTool = createFindTool(root);
  const findTool: AgentTool<any> = {
    name: "find",
    label: baseFindTool.label,
    description: baseFindTool.description,
    parameters: baseFindTool.parameters,
    execute: async (
      _toolCallId,
      params: { pattern: string; path?: string; limit?: number },
      signal,
    ) => {
      if (signal?.aborted) throw new Error("Operation aborted");
      if (typeof params.pattern === "string" && params.pattern.trim().startsWith("-")) {
        throw new Error("Tool pattern cannot start with '-'.");
      }
      const searchDir = normalizeToolCandidatePath(root, params.path ?? ".");
      assertSafeToolPath(root, searchDir, "read");
      assertNoSymlinkChain(root, searchDir, false);
      const st = lstatSync(searchDir);
      if (st.isSymbolicLink()) {
        throw new Error("Access via symbolic links is blocked.");
      }
      if (!st.isDirectory()) {
        throw new Error(`Not a directory: ${searchDir}`);
      }

      const patternStr = params.pattern.trim();
      const patternRe = globToRegExp(patternStr);
      const effectiveLimit = params.limit !== undefined && params.limit > 0 ? Math.floor(params.limit) : 1000;
      const files = walkSafeRegularFiles(root, searchDir);
      const matches: string[] = [];
      for (const filePath of files) {
        if (signal?.aborted) throw new Error("Operation aborted");
        const rel = relative(searchDir, filePath);
        if (matchesGlob(rel, patternStr, patternRe)) {
          const posix = rel.split(sep).join("/");
          if (!isProtectedOutputLine(posix)) {
            matches.push(posix);
            if (matches.length >= effectiveLimit) break;
          }
        }
      }
      matches.sort((a, b) => a.localeCompare(b));
      return {
        content: [
          {
            type: "text",
            text: matches.length > 0 ? matches.join("\n") : "No files found matching pattern",
          },
        ],
        details: undefined,
      };
    },
  };

  const lsTool = createLsTool(root, {
    operations: {
      exists: (p: string) => {
        assertSafeToolPath(root, p, "read");
        return existsSync(p);
      },
      stat: (p: string) => {
        assertSafeToolPath(root, p, "read");
        return lstatSync(p);
      },
      readdir: (p: string) => {
        assertSafeToolPath(root, p, "read");
        return readdirSync(p).filter((entry) => !isProtectedEntryName(entry));
      },
    },
  });
  return [
    readTool,
    editTool,
    writeTool,
    bashTool,
    grepTool,
    findTool,
    lsTool,
  ];
};

const piToolsCache = new Map<string, AgentTool<any>[]>();

function getPiTools(root: string, knownAgents: readonly string[] = []): AgentTool<any>[] {
  const key = `${resolve(root)}::${knownAgents.join(",")}`;
  let tools = piToolsCache.get(key);
  if (!tools) {
    tools = createPiTools(root, knownAgents);
    piToolsCache.set(key, tools);
  }
  return tools;
}

const PI_TOOLS: Tool[] = createPiTools(".");
const PI_TOOL_NAMES = new Set(PI_TOOLS.map((t) => t.name));
const WRITE_PI_TOOLS = new Set(["write", "edit"]);

export function filterProtectedOutputLines(toolName: string, text: string): string {
  if (toolName !== "grep" && toolName !== "find" && toolName !== "ls") return text;
  const filtered = text
    .split("\n")
    .filter((line) => !isProtectedOutputLine(line))
    .join("\n");
  return filtered.trim() ? filtered : "(no output)";
}

export const MAX_WEB_FETCH_BYTES = 1_048_576; // 1 MB hard response body limit
export const MAX_WEB_FETCH_CHARS = 50_000;

export interface ReadableByteBody {
  getReader(): {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel(reason?: unknown): Promise<unknown>;
    releaseLock(): void;
  };
}

export async function readResponseTextWithLimit(
  res: { body?: ReadableByteBody | null },
  maxBytes = MAX_WEB_FETCH_BYTES,
): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - totalBytes;
      if (value.byteLength >= remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          totalBytes += remaining;
        }
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const combined = Buffer.concat(chunks, totalBytes);
  return new TextDecoder("utf-8", { fatal: false }).decode(combined);
}

// --- Custom PEW tools ---

export const TOOLS: Tool[] = [
  ...PI_TOOLS,
  {
    name: "remember",
    description:
      "Save a note to long-term memory. Use for things you want to remember across conversations — decisions, facts, user preferences, task outcomes. Notes persist across restarts.",
    parameters: Type.Object({
      note: Type.String({ description: "The note to save" }),
    }),
  },
  {
    name: "web_fetch",
    description:
      "Fetch a URL and return the response body as text. Useful for reading web pages, APIs, etc.",
    parameters: Type.Object({
      url: Type.String({ description: "URL to fetch" }),
    }),
  },
  {
    name: "spawn_sub_agent",
    description:
      "Delegate a self-contained task to a sub-agent that runs in an isolated conversation context. Use this when a task is complex, tool-heavy, or can be described as a clear goal. The sub-agent shares the same workspace (SOUL/USER/MEMORY) but has its own conversation history. You will receive only the sub-agent's final summary back, keeping the parent conversation lean.",
    parameters: Type.Object({
      task: Type.String({
        description: "Clear description of what the sub-agent should do. Treat this as the sub-agent's entire task.",
      }),
      contextFiles: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Optional list of workspace-relative file paths the sub-agent should look at first for context.",
        }),
      ),
    }),
  },
];

export const MAX_SUBAGENT_DEPTH = 2;
export const MAX_SUBAGENTS_PER_TURN = 8;

async function runSubAgentOnce(
  config: AppConfig,
  parentAgent: AgentDef,
  task: string,
  contextFiles: string[],
  parentCtx?: AgentContext,
): Promise<string> {
  const subSessionKey = `sub-${randomUUID()}`;
  const subagentConfig = config.subagent?.config ?? parentAgent.config;
  const subAgent: AgentDef = {
    ...parentAgent,
    name: subSessionKey,
    client: { type: ClientType.Telegram, token: "" },
    dir: parentAgent.dir,
    config: subagentConfig,
  };

  const conversation: Message[] = [];
  const subCtx: AgentContext = {
    ...parentCtx,
    subAgentDepth: (parentCtx?.subAgentDepth ?? 0) + 1,
    subAgentTask: task,
    subAgentContextFiles: contextFiles,
  };

  const result = await runAgentLoop(config, subAgent, conversation, task, subCtx);
  return result.response || "(sub-agent returned no text)";
}

export async function executeTool(
  config: AppConfig,
  toolCallId: string,
  name: string,
  args: Record<string, unknown>,
  agent: AgentDef,
  ctx?: AgentContext,
): Promise<ToolResult> {
  try {
    if (PI_TOOL_NAMES.has(name)) {
      const mode: "read" | "write" = WRITE_PI_TOOLS.has(name) ? "write" : "read";
      if (name === "bash" && "command" in args) {
        assertSafeBashCommand(args.command);
      }
      let checkedPath = false;
      for (const field of ["path", "filePath", "file_path", "directory", "cwd"]) {
        if (field in args && args[field] !== undefined) {
          assertSafeToolPath(agent.dir, args[field], mode);
          checkedPath = true;
        }
      }
      if (!checkedPath && (name === "grep" || name === "find" || name === "ls")) {
        assertSafeToolPath(agent.dir, ".", "read");
      }
      if ("pattern" in args && typeof args.pattern === "string" && args.pattern.trim().startsWith("-")) {
        throw new Error("Tool pattern cannot start with '-'.");
      }
      if ("glob" in args && typeof args.glob === "string" && args.glob.trim().startsWith("-")) {
        throw new Error("Tool glob cannot start with '-'.");
      }
      if ("glob" in args && typeof args.glob === "string" && PROTECTED_GLOB_RE.test(args.glob)) {
        throw new Error("Access to protected credential or authorization files is blocked.");
      }
      if ("pattern" in args && name === "find" && typeof args.pattern === "string" && PROTECTED_GLOB_RE.test(args.pattern)) {
        throw new Error("Access to protected credential or authorization files is blocked.");
      }
      const knownAgents = config.agents.map((a) => a.name);
      const piTools = getPiTools(agent.dir, knownAgents);
      const piTool = piTools.find((t) => t.name === name);
      if (!piTool) return { result: `Unknown pi tool: ${name}`, error: true };
      const result = await piTool.execute(toolCallId, args as any);
      const rawText = result.content
        .filter((c): c is TextContent => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      const text = filterProtectedOutputLines(name, rawText);
      return { result: text || "(no output)" };
    }

    switch (name) {
      case "remember": {
        const note = String(args.note ?? "").trim();
        if (!note) return { result: "remember requires a non-empty note.", error: true };
        await appendMemory(agent.dir, note);
        return { result: "Saved to memory." };
      }
      case "web_fetch": {
        const url = typeof args.url === "string" ? args.url.trim() : "";
        let safeUrl: string;
        try {
          safeUrl = validateSafeUrl(url);
        } catch (err) {
          return {
            result: err instanceof Error ? err.message : String(err),
            error: true,
          };
        }
        const TOTAL_TIMEOUT_MS = 30_000;
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), TOTAL_TIMEOUT_MS);
        const ssrfAgent = new Agent({
          connect: { lookup: createValidatingLookup() },
        });
        const MAX_REDIRECTS = 5;
        let currentUrl = safeUrl;
        let redirectCount = 0;
        try {
          let res: Awaited<ReturnType<typeof undiciFetch>>;
          while (true) {
            res = await undiciFetch(currentUrl, {
              signal: controller.signal,
              headers: { "User-Agent": "PEW/1.0" },
              redirect: "manual",
              dispatcher: ssrfAgent,
            });
            if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
              await res.body?.cancel().catch(() => {});
              const location = res.headers.get("location");
              if (!location || redirectCount >= MAX_REDIRECTS) {
                return {
                  result: redirectCount >= MAX_REDIRECTS
                    ? "web_fetch: too many redirects."
                    : "web_fetch: invalid redirect (no Location header).",
                  error: true,
                };
              }
              let nextUrl: string;
              try {
                nextUrl = new URL(location, currentUrl).href;
              } catch {
                return { result: "web_fetch: invalid redirect URL.", error: true };
              }
              try {
                currentUrl = validateSafeUrl(nextUrl);
              } catch (err) {
                return {
                  result: err instanceof Error ? err.message : String(err),
                  error: true,
                };
              }
              redirectCount++;
              continue;
            }
            break;
          }
          if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            return { result: `HTTP ${res.status}: ${res.statusText}`, error: true };
          }
          const text = await readResponseTextWithLimit(res, MAX_WEB_FETCH_BYTES);
          return { result: text.slice(0, MAX_WEB_FETCH_CHARS) };
        } finally {
          clearTimeout(timeoutId);
          await ssrfAgent.close();
        }
      }
      case "spawn_sub_agent": {
        const depth = ctx?.subAgentDepth ?? 0;
        if (depth >= MAX_SUBAGENT_DEPTH) {
          return {
            result: `Sub-agent depth limit of ${MAX_SUBAGENT_DEPTH} reached. Please complete this task in the current agent without spawning further sub-agents.`,
            error: true,
          };
        }

        const task = String(args.task ?? "").trim();
        const contextFilesRaw = Array.isArray(args.contextFiles) ? args.contextFiles : [];
        const contextFiles = contextFilesRaw.map((f) => String(f).trim()).filter(Boolean);

        if (!task) {
          return {
            result: "The 'task' field is required for spawn_sub_agent.",
            error: true,
          };
        }

        let budget = ctx?.subAgentBudget;
        if (!budget && ctx && !Object.isFrozen(ctx)) {
          budget = { count: 0 };
          ctx.subAgentBudget = budget;
        }
        const effectiveBudget = budget ?? { count: 0 };
        if (effectiveBudget.count >= MAX_SUBAGENTS_PER_TURN) {
          return {
            result: `Sub-agent spawn limit of ${MAX_SUBAGENTS_PER_TURN} per turn reached. Please complete the remaining work directly without spawning further sub-agents.`,
            error: true,
          };
        }
        effectiveBudget.count += 1;

        logger.info(`[subagent] spawn (parent workspace)`, {
          task,
          contextFiles,
          spawnCount: effectiveBudget.count,
        });

        if (ctx?.client && ctx.conversationId) {
          await ctx.client.sendText(
            ctx.conversationId,
            `Delegating this request to a sub-agent.\n\nTask:\n${task}${
              contextFiles.length ? `\n\nKey files:\n${contextFiles.map((f) => `- ${f}`).join("\n")}` : ""
            }`,
          );
        }

        const childParentCtx: AgentContext = {
          ...ctx,
          subAgentBudget: effectiveBudget,
        };
        const reply = await runSubAgentOnce(config, agent, task, contextFiles, childParentCtx);
        return { result: reply };
      }
      default:
        return { result: `Unknown tool: ${name}`, error: true };
    }
  } catch (err) {
    const e = err as Error & { cause?: Error };
    const msg = e.cause?.message ?? e.message;
    return {
      result: msg ? `Error: ${msg}` : `Error: ${String(err)}`,
      error: true,
    };
  }
}
