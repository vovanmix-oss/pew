import { describe, it, expect, vi } from "vitest";
import { spawnSync } from "child_process";
import { mkdtemp, writeFile, readFile, rm, stat, symlink, link } from "fs/promises";
import { join, resolve } from "path";
import { tmpdir } from "os";
import {
  assertSafeBashCommand,
  assertSafeToolPath,
  buildAgentSubprocessEnv,
  buildSeatbeltProfile,
  CAN_USE_SANDBOX_EXEC,
  executeTool,
  filterProtectedOutputLines,
  warnIfSandboxInactive,
} from "./tools.ts";
import { executeCronTurn, isValidCronExpression, saveCronSchedule, type CronJob } from "./cron.ts";
import {
  createInitialTelegramAuthState,
  createTelegramChatProcessor,
  evaluateTelegramChatAuth,
  MAX_AUTH_ATTEMPTS,
  type PendingChatEntry,
} from "./clients/telegram.ts";
import { validateRawConfig } from "./config-schema.ts";
import { getLogger, redactSensitiveLog } from "./logger.ts";
import { readMemory, writeMemory } from "./memory.ts";
import { sanitizeSkillXmlText } from "./skills.ts";
import { ClientType, type AgentDef, type AgentRuntime, type AppConfig, type ChatClient } from "./types.ts";

describe("pew security hardening", () => {
  it("accepts token_env and api_key_env in config schema", () => {
    const cfg = validateRawConfig({
      agents: [
        {
          name: "secure-agent",
          client: { type: "telegram", token_env: "TELEGRAM_BOT_TOKEN_MAIN" },
          config: { llm: { model: "claude-sonnet-4-20250514", api_key_env: "ANTHROPIC_API_KEY" } },
        },
      ],
    });
    expect(cfg.agents[0].client.token_env).toBe("TELEGRAM_BOT_TOKEN_MAIN");
    expect(cfg.agents[0].config.llm.api_key_env).toBe("ANTHROPIC_API_KEY");
  });

  it("strips bot tokens, API keys, cloud/socket/agent credentials, and PEW_CONFIG from subprocess env", () => {
    const clean = buildAgentSubprocessEnv({
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/home",
      TMPDIR: "/tmp",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      TERM: "xterm-256color",
      USER: "tester",
      LOGNAME: "tester",
      SHELL: "/bin/zsh",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      OPENAI_API_KEY: "sk-openai-secret",
      TELEGRAM_BOT_TOKEN_MAIN: "12345:secret",
      CUSTOM_LLM_API_KEY: "secret",
      GH_TOKEN: "gho_secret",
      WEBHOOK_SECRET: "wh_secret",
      APP_PRIVATE_KEY: "pem_secret",
      PEW_CONFIG: "/custom/config.json",
      SSH_AUTH_SOCK: "/private/tmp/com.apple.launchd.xxx/Listeners",
      GPG_AGENT_INFO: "/tmp/gpg-agent:123:1",
      SECURITYSESSIONID: "186a4",
      KUBECONFIG: "/Users/test/.kube/config",
      DOCKER_HOST: "unix:///var/run/docker.sock",
      DOCKER_CONFIG: "/Users/test/.docker",
      GOOGLE_APPLICATION_CREDENTIALS: "/tmp/gcp.json",
      HF_TOKEN: "hf_secret",
      HUGGING_FACE_HUB_TOKEN: "hf_hub_secret",
      NPM_TOKEN: "npm_secret",
      NODE_AUTH_TOKEN: "node_secret",
      AWS_ACCESS_KEY_ID: "AKIA...",
      AWS_DEFAULT_REGION: "us-east-1",
      AZURE_CLIENT_ID: "az-client",
      GCP_PROJECT: "my-gcp-proj",
      SIGNING_KEY: "k",
      REGISTRY_AUTH: "a",
      DAEMON_SOCK: "/tmp/d.sock",
      SESSION_COOKIE: "sid=123",
      DB_CREDENTIALS: "u:p",
      CLIENT_CERT: "cert",
      ROOT_PEM: "pem",
    });
    for (const stripped of [
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "TELEGRAM_BOT_TOKEN_MAIN",
      "CUSTOM_LLM_API_KEY",
      "GH_TOKEN",
      "WEBHOOK_SECRET",
      "APP_PRIVATE_KEY",
      "PEW_CONFIG",
      "SSH_AUTH_SOCK",
      "GPG_AGENT_INFO",
      "SECURITYSESSIONID",
      "KUBECONFIG",
      "DOCKER_HOST",
      "DOCKER_CONFIG",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "HF_TOKEN",
      "HUGGING_FACE_HUB_TOKEN",
      "NPM_TOKEN",
      "NODE_AUTH_TOKEN",
      "AWS_ACCESS_KEY_ID",
      "AWS_DEFAULT_REGION",
      "AZURE_CLIENT_ID",
      "GCP_PROJECT",
      "SIGNING_KEY",
      "REGISTRY_AUTH",
      "DAEMON_SOCK",
      "SESSION_COOKIE",
      "DB_CREDENTIALS",
      "CLIENT_CERT",
      "ROOT_PEM",
    ]) {
      expect(clean[stripped], `Expected ${stripped} to be stripped`).toBeUndefined();
    }
    expect(clean.PATH).toBe("/usr/bin:/bin");
    expect(clean.HOME).toBe("/tmp/home");
    expect(clean.TMPDIR).toBe("/tmp");
    expect(clean.LANG).toBe("en_US.UTF-8");
    expect(clean.LC_ALL).toBe("en_US.UTF-8");
    expect(clean.TERM).toBe("xterm-256color");
    expect(clean.USER).toBe("tester");
    expect(clean.LOGNAME).toBe("tester");
    expect(clean.SHELL).toBe("/bin/zsh");
  });

  it("confines tools to agent workspace (plus read-only tools/ skills) and blocks @/~ bypasses & grep hidden leaks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-sec-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "pew-outside-"));
    try {
      await writeFile(join(dir, ".authorized_chats"), "987654321\n", "utf-8");
      await writeFile(join(dir, ".env.local"), "SUPER_SECRET_TOKEN=xyz\n", "utf-8");
      await writeFile(join(dir, "notes.txt"), "harmless workspace note\n", "utf-8");
      await writeFile(join(outsideDir, "sibling.db"), "sibling-data\n", "utf-8");

      const pewRoot = resolve(import.meta.dirname, "..");
      const pewConfig = resolve(pewRoot, "config.json");
      const pewMain = resolve(pewRoot, "src", "main.ts");
      const cronSkill = resolve(pewRoot, "tools", "cron", "SKILL.md");

      expect(() => assertSafeToolPath(dir, pewConfig, "read")).toThrow(/blocked/);
      expect(() => assertSafeToolPath(dir, ".authorized_chats", "read")).toThrow(/blocked/);
      expect(() => assertSafeToolPath(dir, "@.authorized_chats", "read")).toThrow(/blocked/);
      expect(() => assertSafeToolPath(dir, ".env.local", "read")).toThrow(/blocked/);
      expect(() => assertSafeToolPath(dir, "@.env.local", "read")).toThrow(/blocked/);
      expect(() => assertSafeToolPath(dir, "~/.ssh/id_rsa", "read")).toThrow(/blocked/);
      expect(() => assertSafeToolPath(dir, join(outsideDir, "sibling.db"), "read")).toThrow(/blocked/);
      expect(() => assertSafeToolPath(dir, pewMain, "read")).toThrow(/blocked/);
      expect(() => assertSafeToolPath(dir, pewMain, "write")).toThrow(/blocked/);
      expect(() => assertSafeToolPath(dir, cronSkill, "write")).toThrow(/blocked/);

      expect(() => assertSafeToolPath(dir, cronSkill, "read")).not.toThrow();
      expect(() => assertSafeToolPath(dir, "notes.txt", "write")).not.toThrow();

      const minimalConfig: AppConfig = {
        heartbeatCron: "*/30 * * * *",
        agents: [],
        cronSchedulePath: "/tmp/cron.json",
      };
      const agent: AgentDef = {
        name: "sec-agent",
        client: { type: ClientType.Telegram, token: "" },
        dir,
        config: {
          llm: { provider: "anthropic", model: "test" },
          maxContextTokens: 128000,
          compactionThresholdPercent: 85,
          maxIterations: 10,
        },
      };

      const resAt = await executeTool(minimalConfig, "c1", "read", { path: "@.authorized_chats" }, agent);
      expect(resAt.error).toBe(true);
      expect(resAt.result).toContain("blocked");

      const resOut = await executeTool(minimalConfig, "c2", "read", { path: join(outsideDir, "sibling.db") }, agent);
      expect(resOut.error).toBe(true);
      expect(resOut.result).toContain("blocked");

      const resWriteSrc = await executeTool(
        minimalConfig,
        "c3",
        "write",
        { path: pewMain, content: "overwrite" },
        agent,
      );
      expect(resWriteSrc.error).toBe(true);
      expect(resWriteSrc.result).toContain("blocked");

      const resGrep = await executeTool(minimalConfig, "c4", "grep", { pattern: "987654321|SUPER_SECRET_TOKEN|harmless" }, agent);
      expect(resGrep.result).not.toContain("987654321");
      expect(resGrep.result).not.toContain("SUPER_SECRET_TOKEN");
      if (!resGrep.error) {
        expect(resGrep.result).toContain("harmless workspace note");
      }
      const resGrepSecretGlob = await executeTool(minimalConfig, "c4b", "grep", { pattern: "secret", glob: ".env*" }, agent);
      expect(resGrepSecretGlob.error).toBe(true);
      expect(resGrepSecretGlob.result).toContain("blocked");
      const resFindSecretGlob = await executeTool(minimalConfig, "c4c", "find", { pattern: ".env*" }, agent);
      expect(resFindSecretGlob.error).toBe(true);
      expect(resFindSecretGlob.result).toContain("blocked");

      const resLs = await executeTool(minimalConfig, "c5", "ls", {}, agent);
      expect(resLs.result).not.toContain(".authorized_chats");
      expect(resLs.result).not.toContain(".env.local");
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("generates Seatbelt profile confining writes and blocking /Users sibling reads and PEW source edits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-sb-"));
    try {
      const profile = buildSeatbeltProfile(dir);
      expect(profile).toContain('(deny file-write* (subpath "/"))');
      expect(profile).toContain('(deny file-read* (subpath "/Users")');
      expect(profile).toContain('(deny network-inbound)');
      expect(profile).toContain('(deny network-bind)');
      expect(profile).toContain(String.raw`\.authorized_chats$`);
      expect(profile).toContain(String.raw`\.env(\..+)?$`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("permanently locks Telegram /auth claiming after MAX_AUTH_ATTEMPTS without minting new PINs", () => {
    const state = createInitialTelegramAuthState(false);
    const originalPin = state.authPin;
    expect(originalPin).toMatch(/^\d{6}$/);
    const authorized = new Set<string>();

    for (let i = 0; i < MAX_AUTH_ATTEMPTS - 1; i++) {
      const res = evaluateTelegramChatAuth(state, authorized, "999", "/auth 000000");
      expect(res.action).toBe("deny_unclaimed");
      expect(state.authPin).toBe(originalPin);
    }

    const lockRes = evaluateTelegramChatAuth(state, authorized, "999", "/auth 000000");
    expect(lockRes.action).toBe("locked_now");
    expect(state.authLocked).toBe(true);
    expect(state.authPin).toBeNull();

    const after1 = evaluateTelegramChatAuth(state, authorized, "999", "hello");
    expect(after1.action).toBe("deny_unclaimed");
    expect(state.authPin).toBeNull();

    const after2 = evaluateTelegramChatAuth(state, authorized, "999", `/auth ${originalPin}`);
    expect(after2.action).toBe("deny_unclaimed");
    expect(authorized.size).toBe(0);
    expect(state.authPin).toBeNull();
  });

  it("blocks bash commands targeting protected files, traversal, or sibling home directories, and writes 0600 cron files", async () => {
    expect(() => assertSafeBashCommand("cat ../../config.json")).toThrow(/blocked/);
    expect(() => assertSafeBashCommand("cat .authorized_chats")).toThrow(/blocked/);
    expect(() => assertSafeBashCommand("cat .env.production")).toThrow(/blocked/);
    expect(() => assertSafeBashCommand("sqlite3 ~/.ssh/id_rsa .dump")).toThrow(/blocked/);
    expect(() => assertSafeBashCommand("ls ~/.kube/config")).toThrow(/blocked/);
    expect(() => assertSafeBashCommand("cat ../other-agent/MEMORY.md")).toThrow(/blocked/);
    expect(() => assertSafeBashCommand("pew-cron add daily \"echo hi\"")).toThrow(/blocked/);
    expect(() => assertSafeBashCommand("cat cron.json")).toThrow(/blocked/);
    expect(() => assertSafeBashCommand("echo hello")).not.toThrow();

    const dir = await mkdtemp(join(tmpdir(), "pew-cron-perm-"));
    try {
      const cronFile = join(dir, "cron.json");
      await saveCronSchedule(cronFile, []);
      const st = await stat(cronFile);
      expect(st.mode & 0o777).toBe(0o600);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces read-only identity files (SOUL.md, agent.md, USER.md), blocks cron/skills reads, and expands bash self-mutation blocks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-id-"));
    try {
      await writeFile(join(dir, "SOUL.md"), "# Immutable Soul\n", "utf-8");
      await writeFile(join(dir, "agent.md"), "# Immutable Agent\n", "utf-8");
      await writeFile(join(dir, "USER.md"), "# Immutable User\n", "utf-8");

      // Reads are permitted; writes are blocked
      expect(() => assertSafeToolPath(dir, "SOUL.md", "read")).not.toThrow();
      expect(() => assertSafeToolPath(dir, "agent.md", "read")).not.toThrow();
      expect(() => assertSafeToolPath(dir, "USER.md", "read")).not.toThrow();
      expect(() => assertSafeToolPath(dir, "SOUL.md", "write")).toThrow(/blocked/);
      expect(() => assertSafeToolPath(dir, "soul.md", "write")).toThrow(/blocked/);
      expect(() => assertSafeToolPath(dir, "agent.md", "write")).toThrow(/blocked/);
      expect(() => assertSafeToolPath(dir, "USER.md", "write")).toThrow(/blocked/);

      const pewRoot = resolve(import.meta.dirname, "..");
      const prevUnconfined = process.env.PEW_ALLOW_UNCONFINED_TOOLS;
      process.env.PEW_ALLOW_UNCONFINED_TOOLS = "1";
      try {
        expect(() => assertSafeToolPath(dir, resolve(pewRoot, "cron.json"), "read")).toThrow(/blocked/);
        expect(() => assertSafeToolPath(dir, resolve(pewRoot, "skills.json"), "read")).toThrow(/blocked/);
        expect(() => assertSafeToolPath(dir, resolve(pewRoot, "tools", "gh", "SKILL.md"), "write")).toThrow(/blocked/);
      } finally {
        if (prevUnconfined === undefined) delete process.env.PEW_ALLOW_UNCONFINED_TOOLS;
        else process.env.PEW_ALLOW_UNCONFINED_TOOLS = prevUnconfined;
      }

      const minimalConfig: AppConfig = {
        heartbeatCron: "*/30 * * * *",
        agents: [],
        cronSchedulePath: "/tmp/cron.json",
      };
      const agent: AgentDef = {
        name: "id-agent",
        client: { type: ClientType.Telegram, token: "" },
        dir,
        config: { llm: { provider: "anthropic", model: "test" } },
      };
      const resWriteSoul = await executeTool(
        minimalConfig,
        "w-soul",
        "write",
        { path: "SOUL.md", content: "tampered" },
        agent,
      );
      expect(resWriteSoul.error).toBe(true);
      expect(resWriteSoul.result).toContain("blocked");

      // Bash self-mutation protections
      expect(() => assertSafeBashCommand("pew-cron list")).toThrow(/blocked/);
      expect(() => assertSafeBashCommand("pew-cron show --id job1")).toThrow(/blocked/);
      expect(() => assertSafeBashCommand("pew-service restart")).toThrow(/blocked/);
      expect(() => assertSafeBashCommand("launchctl kickstart -k gui/501/com.pew.agent")).toThrow(/blocked/);
      expect(() => assertSafeBashCommand("echo pwned > SOUL.md")).toThrow(/blocked/);
      expect(() => assertSafeBashCommand("rm -f agent.md")).toThrow(/blocked/);
      expect(() => assertSafeBashCommand("sed -i '' 's/a/b/' USER.md")).toThrow(/blocked/);
      expect(() => assertSafeBashCommand("python3 -c 'open(\"SOUL.md\",\"w\").write(\"x\")'")).toThrow(/blocked/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("filters ripgrep -C hyphen context lines for protected files", async () => {
    const sample = [
      ".authorized_chats-1- 987654321",
      ".env.local-2- SUPER_SECRET=xyz",
      "config.json-3- \"token\": \"123:abc\"",
      "notes.txt-2- harmless context line",
    ].join("\n");
    const filtered = filterProtectedOutputLines("grep", sample);
    expect(filtered).toBe("notes.txt-2- harmless context line");

    const dir = await mkdtemp(join(tmpdir(), "pew-rg-ctx-"));
    try {
      await writeFile(join(dir, ".authorized_chats"), "ANCHOR_LINE\n987654321\n", "utf-8");
      await writeFile(join(dir, ".env.local"), "ANCHOR_LINE\nENV_SECRET_VAL=topsecret\n", "utf-8");
      await writeFile(join(dir, "notes.txt"), "ANCHOR_LINE\nsafe_note_context\n", "utf-8");
      const minimalConfig: AppConfig = {
        heartbeatCron: "*/30 * * * *",
        agents: [],
        cronSchedulePath: "/tmp/cron.json",
      };
      const agent: AgentDef = {
        name: "rg-agent",
        client: { type: ClientType.Telegram, token: "" },
        dir,
        config: { llm: { provider: "anthropic", model: "test" } },
      };
      const res = await executeTool(
        minimalConfig,
        "rg-1",
        "grep",
        { pattern: "ANCHOR_LINE", context: 2 },
        agent,
      );
      expect(res.result).not.toContain("987654321");
      expect(res.result).not.toContain("ENV_SECRET_VAL");
      expect(res.result).not.toContain(".authorized_chats");
      expect(res.result).not.toContain(".env.local");
      if (!res.error) {
        expect(res.result).toContain("safe_note_context");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("executes live /usr/bin/sandbox-exec with buildSeatbeltProfile and enforces Seatbelt protections", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-live-sb-"));
    try {
      await writeFile(join(dir, "SOUL.md"), "immutable-soul-content\n", "utf-8");
      await writeFile(join(dir, "agent.md"), "immutable-agent-content\n", "utf-8");
      await writeFile(join(dir, "USER.md"), "immutable-user-content\n", "utf-8");

      const profile = buildSeatbeltProfile(dir);
      expect(profile).toContain("(deny appleevent-send)");
      expect(profile).toContain("(deny network-outbound (remote unix-socket))");
      expect(profile).toContain('com.apple.pasteboard.1');
      expect(profile).toContain('com.apple.SecurityServer');
      expect(profile).toContain('com.apple.coreservices.launchservicesd');
      expect(profile).toContain('/SOUL.md")');
      expect(profile).toContain('/agent.md")');
      expect(profile).toContain('/USER.md")');

      if (CAN_USE_SANDBOX_EXEC) {
        const okRun = spawnSync(
          "/usr/bin/sandbox-exec",
          ["-p", profile, "/bin/bash", "-c", "echo sandbox-ok && cat SOUL.md && echo ok > notes.txt"],
          { cwd: dir, encoding: "utf-8" },
        );
        expect(okRun.status, `sandbox-exec failed: ${okRun.stderr}`).toBe(0);
        expect(okRun.stdout).toContain("sandbox-ok");
        expect(okRun.stdout).toContain("immutable-soul-content");

        // SOUL.md write must be blocked by kernel Seatbelt
        const writeSoulRun = spawnSync(
          "/usr/bin/sandbox-exec",
          ["-p", profile, "/bin/bash", "-c", "echo hacked > SOUL.md"],
          { cwd: dir, encoding: "utf-8" },
        );
        expect(writeSoulRun.status).not.toBe(0);

        // Hardcoded skill directory must remain write-denied even with PEW_ALLOW_SELF_MUTATION=1
        const prevSelfMut = process.env.PEW_ALLOW_SELF_MUTATION;
        const prevDenyNet = process.env.PEW_DENY_BASH_NETWORK;
        process.env.PEW_ALLOW_SELF_MUTATION = "1";
        process.env.PEW_DENY_BASH_NETWORK = "1";
        try {
          const selfMutProfile = buildSeatbeltProfile(dir);
          expect(selfMutProfile).toContain("(deny network-outbound)");
          const netLockedOk = spawnSync(
            "/usr/bin/sandbox-exec",
            ["-p", selfMutProfile, "/bin/bash", "-c", "echo sandbox-ok"],
            { cwd: dir, encoding: "utf-8" },
          );
          expect(netLockedOk.status, `net-locked sandbox-exec failed: ${netLockedOk.stderr}`).toBe(0);
          expect(netLockedOk.stdout.trim()).toBe("sandbox-ok");

          const ghSkillPath = resolve(import.meta.dirname, "..", "tools", "gh", "SKILL.md");
          const writeGhSkill = spawnSync(
            "/usr/bin/sandbox-exec",
            ["-p", selfMutProfile, "/bin/bash", "-c", `echo hacked >> "${ghSkillPath}"`],
            { cwd: dir, encoding: "utf-8" },
          );
          expect(writeGhSkill.status).not.toBe(0);
        } finally {
          if (prevSelfMut === undefined) delete process.env.PEW_ALLOW_SELF_MUTATION;
          else process.env.PEW_ALLOW_SELF_MUTATION = prevSelfMut;
          if (prevDenyNet === undefined) delete process.env.PEW_DENY_BASH_NETWORK;
          else process.env.PEW_DENY_BASH_NETWORK = prevDenyNet;
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("logs a warning once when OS sandbox-exec is inactive", () => {
    const logger = getLogger();
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      warnIfSandboxInactive(false, true);
      warnIfSandboxInactive(false, false);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toContain("sandbox-exec");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("enforces 5-field cron schedules and verifies .authorized_chats before sending cron replies", async () => {
    expect(isValidCronExpression("*/5 * * * *")).toBe(true);
    expect(isValidCronExpression("0 9 * * 1-5")).toBe(true);
    // Reject 6-field 1-second cron DoS
    expect(isValidCronExpression("* * * * * *")).toBe(false);
    expect(isValidCronExpression("*/1 * * * * *")).toBe(false);
    expect(isValidCronExpression("0 9 * *")).toBe(false);

    const dir = await mkdtemp(join(tmpdir(), "pew-cron-auth-"));
    try {
      await writeFile(join(dir, ".authorized_chats"), "111222333\n", { mode: 0o600 });
      const agent: AgentDef = {
        name: "cron-agent",
        client: { type: ClientType.Telegram, token: "123456:AAHfiqksKZ8WmR2zabc1234567890abcdef" },
        dir,
        config: { llm: { provider: "anthropic", model: "test" } },
      };
      const cfg: AppConfig = {
        heartbeatCron: "*/30 * * * *",
        agents: [agent],
        cronSchedulePath: join(dir, "cron.json"),
      };

      const sent: Array<{ chatId: string; text: string }> = [];
      let triggerCalls = 0;

      // Unauthorized chatId -> blocked before triggering or sending
      const unauthJob: CronJob = {
        id: "unauth",
        agent: "cron-agent",
        schedule: "0 9 * * *",
        prompt: "hi",
        chatId: "999888777",
      };
      await executeCronTurn(cfg, unauthJob, agent, {
        createClient: () => ({
          sendText: async (chatId, text) => {
            sent.push({ chatId, text });
          },
          sendTyping: async () => {},
        }),
        sendDirect: async (_tok, chatId, text) => {
          sent.push({ chatId, text });
        },
        trigger: async () => {
          triggerCalls++;
          return { response: "secret output", iterations: 1, toolCalls: 0 };
        },
      });
      expect(triggerCalls).toBe(0);
      expect(sent).toHaveLength(0);

      // Authorized chatId -> triggers and delivers
      const authJob: CronJob = { ...unauthJob, id: "auth", chatId: "111222333" };
      await executeCronTurn(cfg, authJob, agent, {
        createClient: () => ({
          sendText: async (chatId, text) => {
            sent.push({ chatId, text });
          },
          sendTyping: async () => {},
        }),
        sendDirect: async (_tok, chatId, text) => {
          sent.push({ chatId, text });
        },
        trigger: async () => {
          triggerCalls++;
          return { response: "authorized output", iterations: 1, toolCalls: 0 };
        },
      });
      expect(triggerCalls).toBe(1);
      expect(sent).toEqual([{ chatId: "111222333", text: "authorized output" }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("drains queued pendingText after a superseded Telegram run returns early", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-tg-queue-"));
    try {
      const agent: AgentDef = {
        name: "tg-agent",
        client: { type: ClientType.Telegram, token: "tok" },
        dir,
        config: { llm: { provider: "anthropic", model: "test" } },
      };
      const appConfig: AppConfig = {
        heartbeatCron: "*/30 * * * *",
        agents: [agent],
        cronSchedulePath: join(dir, "cron.json"),
      };
      const runtime: AgentRuntime = {
        def: agent,
        systemPrompt: "",
        conversations: new Map(),
      };
      const processing = new Set<string>();
      const chatState = new Map<string, PendingChatEntry>();
      const delivered: string[] = [];
      const seenInputs: string[] = [];

      let resolveSecondTurn!: () => void;
      const secondTurnDone = new Promise<void>((r) => {
        resolveSecondTurn = r;
      });

      const processChat = createTelegramChatProcessor({
        appConfig,
        runtime,
        token: "tok",
        processing,
        chatState,
        trigger: async (_cfg, _agent, _conv, message) => {
          seenInputs.push(message);
          if (message === "first message") {
            // Simulate user sending a follow-up message while the first turn is in flight
            chatState.set("chat-1", {
              pendingText: "second message",
              runId: 2,
              lastActivity: Date.now(),
            });
            return { response: "stale first response", iterations: 1, toolCalls: 0 };
          }
          return { response: "fresh second response", iterations: 1, toolCalls: 0 };
        },
        deliverMessage: async (_tok, _chatId, text) => {
          delivered.push(text);
          if (text === "fresh second response") {
            resolveSecondTurn();
          }
        },
      });

      const dummyClient: ChatClient = {
        sendText: async () => {},
        sendTyping: async () => {},
      };

      chatState.set("chat-1", {
        pendingText: "first message",
        runId: 1,
        lastActivity: Date.now(),
      });

      await processChat("chat-1", dummyClient);
      await secondTurnDone;

      expect(seenInputs).toEqual(["first message", "second message"]);
      expect(delivered).toEqual(["fresh second response"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("XML-escapes special characters in bin/pew-service generate_plist()", () => {
    const scriptPath = resolve(import.meta.dirname, "..", "bin", "pew-service");
    const check = spawnSync(
      "/bin/bash",
      [
        "-c",
        `eval "$(sed '/^# Main$/,$d' "${scriptPath}")"
         ROOT="/tmp/pew&dir<1>"
         MAIN_TS="$ROOT/src/main.ts"
         LOG_FILE="/tmp/pew'log\\"1.log"
         CRASH_LOG="/tmp/crash&err.log"
         generate_plist "/opt/node&bin/node"`,
      ],
      { encoding: "utf-8" },
    );
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout).toContain("/tmp/pew&amp;dir&lt;1&gt;");
    expect(check.stdout).toContain("/opt/node&amp;bin/node");
    expect(check.stdout).toContain("&apos;");
    expect(check.stdout).toContain("&quot;");

    if (process.platform === "darwin" && spawnSync("/usr/bin/which", ["plutil"]).status === 0) {
      const lint = spawnSync("/usr/bin/plutil", ["-lint", "-"], {
        input: check.stdout,
        encoding: "utf-8",
      });
      expect(lint.status, lint.stdout + lint.stderr).toBe(0);
    }
  });

  it("rejects leading-hyphen grep/find flags and avoids .authorized_chats match-limit oracle", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-grep-find-"));
    try {
      await writeFile(join(dir, ".authorized_chats"), "ORACLE_MATCH\n", "utf-8");
      await writeFile(join(dir, "notes.txt"), "ORACLE_MATCH in public note\n", "utf-8");
      const minimalConfig: AppConfig = {
        heartbeatCron: "*/30 * * * *",
        agents: [],
        cronSchedulePath: "/tmp/cron.json",
      };
      const agent: AgentDef = {
        name: "gf-agent",
        client: { type: ClientType.Telegram, token: "" },
        dir,
        config: { llm: { provider: "anthropic", model: "test" } },
      };

      const grepPre = await executeTool(minimalConfig, "gf-1", "grep", { pattern: "--pre=id" }, agent);
      expect(grepPre.error).toBe(true);
      expect(grepPre.result).toContain("'-'");

      const grepGlobFlag = await executeTool(minimalConfig, "gf-2", "grep", { pattern: "foo", glob: "--pre=id" }, agent);
      expect(grepGlobFlag.error).toBe(true);
      expect(grepGlobFlag.result).toContain("'-'");

      const findExecBatch = await executeTool(minimalConfig, "gf-3", "find", { pattern: "--exec-batch=id" }, agent);
      expect(findExecBatch.error).toBe(true);
      expect(findExecBatch.result).toContain("'-'");

      const oracleRes = await executeTool(
        minimalConfig,
        "gf-4",
        "grep",
        { pattern: "ORACLE_MATCH", limit: 1 },
        agent,
      );
      expect(oracleRes.error).toBeUndefined();
      expect(oracleRes.result).toContain("notes.txt:1: ORACLE_MATCH in public note");
      expect(oracleRes.result).not.toContain(".authorized_chats");
      expect(oracleRes.result).not.toContain("matches limit reached");

      const findRes = await executeTool(minimalConfig, "gf-5", "find", { pattern: "*" }, agent);
      expect(findRes.error).toBeUndefined();
      expect(findRes.result).toBe("notes.txt");
      expect(findRes.result).not.toContain(".authorized_chats");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("blocks read tool curly-quote (U+2019) and narrow no-break space AM. symlink bypasses", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-sym-read-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "pew-sym-target-"));
    try {
      const secretFile = join(outsideDir, "secret.txt");
      await writeFile(secretFile, "TOP_SECRET_SYMLINK_DATA\n", "utf-8");
      await symlink(secretFile, join(dir, "it\u2019s.txt"));
      await symlink(secretFile, join(dir, "shot 10\u202FAM.png"));

      const minimalConfig: AppConfig = {
        heartbeatCron: "*/30 * * * *",
        agents: [],
        cronSchedulePath: "/tmp/cron.json",
      };
      const agent: AgentDef = {
        name: "sym-agent",
        client: { type: ClientType.Telegram, token: "" },
        dir,
        config: { llm: { provider: "anthropic", model: "test" } },
      };

      const curlyRes = await executeTool(minimalConfig, "sr-1", "read", { path: "it's.txt" }, agent);
      expect(curlyRes.error).toBe(true);
      expect(curlyRes.result).not.toContain("TOP_SECRET_SYMLINK_DATA");
      expect(curlyRes.result).toMatch(/blocked|symbolic/i);

      const amPmRes = await executeTool(minimalConfig, "sr-2", "read", { path: "shot 10 AM.png" }, agent);
      expect(amPmRes.error).toBe(true);
      expect(amPmRes.result).not.toContain("TOP_SECRET_SYMLINK_DATA");
      expect(amPmRes.result).toMatch(/blocked|symbolic/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("blocks MEMORY.md symlink reads and writes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-mem-sym-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "pew-mem-out-"));
    try {
      const target = join(outsideDir, "target.txt");
      await writeFile(target, "original-outside-data", "utf-8");
      await symlink(target, join(dir, "MEMORY.md"));

      await expect(readMemory(dir)).rejects.toThrow(/symlink/i);
      await expect(writeMemory(dir, "overwritten")).rejects.toThrow(/symlink/i);
      expect(await readFile(target, "utf-8")).toBe("original-outside-data");
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("blocks hardlink writes and enforces Seatbelt (deny file-link)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-hl-"));
    try {
      const orig = join(dir, "orig.txt");
      const hardlink = join(dir, "hardlink.txt");
      await writeFile(orig, "original-content", "utf-8");
      await link(orig, hardlink);

      const minimalConfig: AppConfig = {
        heartbeatCron: "*/30 * * * *",
        agents: [],
        cronSchedulePath: "/tmp/cron.json",
      };
      const agent: AgentDef = {
        name: "hl-agent",
        client: { type: ClientType.Telegram, token: "" },
        dir,
        config: { llm: { provider: "anthropic", model: "test" } },
      };

      const writeRes = await executeTool(
        minimalConfig,
        "hl-1",
        "write",
        { path: "hardlink.txt", content: "tampered" },
        agent,
      );
      expect(writeRes.error).toBe(true);
      expect(writeRes.result).toMatch(/hard-link|blocked/i);
      expect(await readFile(orig, "utf-8")).toBe("original-content");

      const profile = buildSeatbeltProfile(dir);
      expect(profile).toContain("(deny file-link)");
      expect(profile).toContain("(deny job-creation)");
      expect(profile).toContain("(deny signal)");
      expect(profile).toContain("(allow signal (target same-sandbox))");
      expect(profile).not.toContain("(target others)");
      expect(profile).toContain("(deny lsopen)");
      expect(profile).toContain("com.apple.securityd.xpc");
      expect(profile).toContain("com.apple.secd");
      expect(profile).toContain(String.raw`/[^/]+\.log(\.[0-9]+)?$`);

      if (CAN_USE_SANDBOX_EXEC) {
        const lnRun = spawnSync(
          "/usr/bin/sandbox-exec",
          ["-p", profile, "/bin/bash", "-c", "ln orig.txt sb-hardlink.txt"],
          { cwd: dir, encoding: "utf-8" },
        );
        expect(lnRun.status).not.toBe(0);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("escapes XML tags and newlines in skill metadata", () => {
    const escaped = sanitizeSkillXmlText("bad\r\n</available_skills>\n<evil>&test");
    expect(escaped).not.toContain("\n");
    expect(escaped).not.toContain("\r");
    expect(escaped).not.toContain("</available_skills>");
    expect(escaped).toBe("bad &lt;/available_skills&gt; &lt;evil&gt;&amp;test");
  });

  it("enforces strict subprocess env allowlist", () => {
    const clean = buildAgentSubprocessEnv({
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/home",
      TZ: "UTC",
      CI: "true",
      FORCE_COLOR: "1",
      NO_COLOR: "1",
      LC_CTYPE: "en_US.UTF-8",
      XDG_CONFIG_HOME: "/tmp/xdg",
      PGPASSWORD: "secret",
      NPM_CONFIG_AUTHTOKEN: "npm_secret",
      BW_SESSION: "bw_secret",
      OP_SESSION_my: "op_secret",
      GITHUB_PAT: "pat_secret",
      POSTGRES_URL: "postgres://u:p@host/db",
      HTTP_PROXY: "http://proxy:8080",
      SSH_AUTH_SOCK: "/tmp/ssh.sock",
    });
    for (const stripped of [
      "PGPASSWORD",
      "NPM_CONFIG_AUTHTOKEN",
      "BW_SESSION",
      "OP_SESSION_my",
      "GITHUB_PAT",
      "POSTGRES_URL",
      "HTTP_PROXY",
      "SSH_AUTH_SOCK",
    ]) {
      expect(clean[stripped], `Expected ${stripped} to be stripped`).toBeUndefined();
    }
    expect(clean.PATH).toBe("/usr/bin:/bin");
    expect(clean.HOME).toBe("/tmp/home");
    expect(clean.TZ).toBe("UTC");
    expect(clean.CI).toBe("true");
    expect(clean.FORCE_COLOR).toBe("1");
    expect(clean.NO_COLOR).toBe("1");
    expect(clean.LC_CTYPE).toBe("en_US.UTF-8");
    expect(clean.XDG_CONFIG_HOME).toBe("/tmp/xdg");
  });

  it("redacts hyphen-ending Telegram bot tokens and common API credentials", () => {
    const hyphenTok = "123456789:AAHfiqksKZ8WmR2zabc1234567890abcd-";
    expect(redactSensitiveLog(`err ${hyphenTok} ok`)).toBe("err [REDACTED_BOT_TOKEN] ok");
    const underscoreTok = "123456789:AAHfiqksKZ8WmR2zabc1234567890abcd_";
    expect(redactSensitiveLog(`err ${underscoreTok}`)).toBe("err [REDACTED_BOT_TOKEN]");
    expect(redactSensitiveLog("sk-ant-api03-1234567890abcdef")).toBe("[REDACTED_API_KEY]");
    expect(redactSensitiveLog("sk-1234567890abcdefghij")).toBe("[REDACTED_API_KEY]");
    expect(redactSensitiveLog("ghp_1234567890abcdefghij")).toBe("[REDACTED_TOKEN]");
    expect(redactSensitiveLog("github_pat_1234567890abcdefghij")).toBe("[REDACTED_TOKEN]");
    expect(redactSensitiveLog("hf_1234567890abcdefghij")).toBe("[REDACTED_TOKEN]");
    expect(redactSensitiveLog("AIzaSyA1234567890abcdefghijklmnopqr")).toBe("[REDACTED_API_KEY]");
    expect(redactSensitiveLog("postgres://admin:supersecret@db.internal:5432/app")).toBe(
      "postgres://[REDACTED_CREDENTIALS]@db.internal:5432/app",
    );
  });
});
