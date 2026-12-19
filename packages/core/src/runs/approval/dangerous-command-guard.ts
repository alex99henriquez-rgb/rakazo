import { isRecord } from "../../primitives/records.js";

export const SHELL_COMMAND_TOOLS: ReadonlySet<string> = new Set([
  "shell",
  "user_computer_shell",
  "sandbox",
  "composio_remote_bash_tool",
]);

export type DangerousCommandRuleId =
  | "git-force-push"
  | "git-push-protected-branch"
  | "git-reset-hard"
  | "wrangler-production-deploy"
  | "destructive-rm-root-or-home";

export interface DangerousCommandMatch {
  ruleId: DangerousCommandRuleId;
  reason: string;
  matchedSegment: string;
}

/** Extracts the raw command string from a shell tool's arguments object. */
export function extractShellCommandText(args: unknown): string | null {
  if (typeof args === "string") return args.trim() || null;
  if (!isRecord(args)) return null;
  for (const key of ["command", "cmd", "script"] as const) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  if (Array.isArray(args.argv) && args.argv.every((item) => typeof item === "string")) {
    const joined = (args.argv as string[]).join(" ").trim();
    if (joined) return joined;
  }
  return null;
}

/**
 * Splits a shell command into individual executable segments across chain operators
 * (`&&`, `||`, `;`, `|`, newlines) and unwraps nested subshells (`$(...)`, backticks,
 * `sh -c "..."`, `bash -c '...'`, `eval "..."`) so dangerous commands cannot hide in chains.
 */
export function splitCommandSegments(command: string): string[] {
  const queue: string[] = [command];
  const segments: string[] = [];
  const seen = new Set<string>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    // Unwrap $(...) and backtick command substitutions
    for (const match of current.matchAll(/\$\(([^()]+)\)/g)) {
      if (match[1]?.trim()) queue.push(match[1].trim());
    }
    for (const match of current.matchAll(/`([^`]+)`/g)) {
      if (match[1]?.trim()) queue.push(match[1].trim());
    }
    // Unwrap sh -c / bash -c / zsh -c / eval "..." or '...'
    for (const match of current.matchAll(
      /(?:^|[\s;&|])(?:(?:ba|z|da)?sh\s+-[a-zA-Z]*c|eval)\s+(?:"([^"]+)"|'([^']+)')/g,
    )) {
      const inner = (match[1] ?? match[2] ?? "").trim();
      if (inner) queue.push(inner);
    }

    // Split on top-level chain operators while respecting single/double quotes
    let buf = "";
    let quote: "'" | '"' | null = null;
    let escaped = false;
    const flush = () => {
      const trimmed = buf.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        segments.push(trimmed);
      }
      buf = "";
    };

    for (let i = 0; i < current.length; i += 1) {
      const ch = current[i]!;
      const next = current[i + 1];
      if (escaped) {
        buf += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\" && quote !== "'") {
        buf += ch;
        escaped = true;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = null;
        buf += ch;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        buf += ch;
        continue;
      }
      if (ch === ";" || ch === "\n" || ch === "|") {
        flush();
        if (ch === "|" && next === "|") i += 1;
        continue;
      }
      if (ch === "&" && next === "&") {
        flush();
        i += 1;
        continue;
      }
      buf += ch;
    }
    flush();
  }

  return segments;
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|([^\s]+)/g;
  for (const m of segment.matchAll(re)) {
    const token = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (token) tokens.push(token);
  }
  // Skip leading env assignments (e.g. FOO=bar) and wrapper prefixes (sudo, env, command, time)
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1;
      continue;
    }
    if (tok === "sudo" || tok === "env" || tok === "command" || tok === "time") {
      idx += 1;
      // Skip short flags on sudo/env like -u root
      while (idx < tokens.length && tokens[idx]!.startsWith("-")) idx += 1;
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

function checkGitSegment(tokens: string[], segment: string): DangerousCommandMatch | null {
  if (tokens[0] !== "git") return null;
  // Find git subcommand, skipping global git flags (-C dir, -c k=v, --git-dir=..., etc.)
  let i = 1;
  while (i < tokens.length && tokens[i]!.startsWith("-")) {
    const flag = tokens[i]!;
    if (flag === "-C" || flag === "-c" || flag === "--git-dir" || flag === "--work-tree") {
      i += 2;
    } else {
      i += 1;
    }
  }
  const sub = tokens[i];
  const rest = tokens.slice(i + 1);

  if (sub === "push") {
    for (const arg of rest) {
      if (
        arg === "--force" ||
        arg === "-f" ||
        arg === "--force-with-lease" ||
        arg.startsWith("--force-with-lease=") ||
        (/^-[a-zA-Z]+$/.test(arg) && arg.includes("f"))
      ) {
        return {
          ruleId: "git-force-push",
          reason:
            "Force-pushing git history (--force / -f / --force-with-lease) always requires explicit approval.",
          matchedSegment: segment,
        };
      }
    }
    // Check positional args for direct push to main or master (e.g. git push origin main, HEAD:main)
    const positionals: string[] = [];
    for (let j = 0; j < rest.length; j += 1) {
      const arg = rest[j]!;
      if (arg === "--repo" || arg === "-o" || arg === "--push-option") {
        j += 1;
        continue;
      }
      if (arg.startsWith("-")) continue;
      positionals.push(arg);
    }
    for (const ref of positionals) {
      const dest = ref.includes(":") ? ref.split(":").pop()! : ref;
      const cleanDest = dest.replace(/^refs\/heads\//, "");
      if (cleanDest === "main" || cleanDest === "master") {
        return {
          ruleId: "git-push-protected-branch",
          reason: `Pushing directly to protected branch "${cleanDest}" always requires explicit approval.`,
          matchedSegment: segment,
        };
      }
    }
  }

  if (sub === "reset" && rest.includes("--hard")) {
    return {
      ruleId: "git-reset-hard",
      reason: "Running git reset --hard discards uncommitted work and requires explicit approval.",
      matchedSegment: segment,
    };
  }

  return null;
}

function checkWranglerSegment(tokens: string[], segment: string): DangerousCommandMatch | null {
  let start = 0;
  if (tokens[0] === "npx" || tokens[0] === "pnpm" || tokens[0] === "yarn" || tokens[0] === "bunx") {
    start = 1;
    if (tokens[start] === "exec" || tokens[start] === "dlx") start += 1;
    while (start < tokens.length && tokens[start]!.startsWith("-")) start += 1;
  }
  if (tokens[start] !== "wrangler") return null;
  const sub1 = tokens[start + 1];
  const sub2 = tokens[start + 2];
  if (sub1 === "deploy" || sub1 === "publish" || (sub1 === "pages" && sub2 === "deploy")) {
    return {
      ruleId: "wrangler-production-deploy",
      reason: "Cloudflare Wrangler deploy/publish commands always require explicit approval.",
      matchedSegment: segment,
    };
  }
  return null;
}

function checkDestructiveRmSegment(
  tokens: string[],
  segment: string,
): DangerousCommandMatch | null {
  if (tokens[0] !== "rm") return null;
  let recursive = false;
  let force = false;
  const targets: string[] = [];
  let endOfFlags = false;

  for (let i = 1; i < tokens.length; i += 1) {
    const arg = tokens[i]!;
    if (!endOfFlags && arg === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && arg.startsWith("-")) {
      if (arg === "--recursive") recursive = true;
      else if (arg === "--force") force = true;
      else if (!arg.startsWith("--")) {
        if (arg.includes("r") || arg.includes("R")) recursive = true;
        if (arg.includes("f")) force = true;
      }
      continue;
    }
    targets.push(arg);
  }

  if (!recursive || !force) return null;

  for (const rawTarget of targets) {
    const target = rawTarget.replace(/\/+$/, "") || "/";
    if (
      target === "/" ||
      target === "/*" ||
      target === "~" ||
      target === "~/*" ||
      /^\$\{?HOME\}?(?:\/\*)?$/.test(target)
    ) {
      return {
        ruleId: "destructive-rm-root-or-home",
        reason: `Destructive recursive deletion targeting "${rawTarget}" always requires explicit approval.`,
        matchedSegment: segment,
      };
    }
  }
  return null;
}

/** Checks a raw shell command string against the strictest-rule-wins dangerous command guardrails. */
export function checkDangerousCommand(command: string): DangerousCommandMatch | null {
  if (!command.trim()) return null;
  for (const segment of splitCommandSegments(command)) {
    const tokens = tokenizeSegment(segment);
    if (tokens.length === 0) continue;
    const hit =
      checkGitSegment(tokens, segment) ??
      checkWranglerSegment(tokens, segment) ??
      checkDestructiveRmSegment(tokens, segment);
    if (hit) return hit;
  }
  return null;
}

/**
 * Evaluates whether a tool call executes a high-risk shell/git/deploy command that must never be
 * silently auto-approved (strictest-rule-wins).
 */
export function evaluateDangerousCommandGuard(
  toolName: string,
  args: unknown,
): DangerousCommandMatch | null {
  if (!SHELL_COMMAND_TOOLS.has(toolName)) return null;
  const command = extractShellCommandText(args);
  if (!command) return null;
  return checkDangerousCommand(command);
}
