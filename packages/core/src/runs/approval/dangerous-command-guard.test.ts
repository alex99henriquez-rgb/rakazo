import { describe, expect, it } from "vitest";
import { planActionGate } from "../action-approval.js";
import { checkDangerousCommand, evaluateDangerousCommandGuard } from "./dangerous-command-guard.js";

describe("checkDangerousCommand", () => {
  it("blocks git force-push variants", () => {
    expect(checkDangerousCommand("git push --force")?.ruleId).toBe("git-force-push");
    expect(checkDangerousCommand("git push -f origin feat/test")?.ruleId).toBe("git-force-push");
    expect(checkDangerousCommand("git push --force-with-lease origin feat/test")?.ruleId).toBe(
      "git-force-push",
    );
    expect(checkDangerousCommand("git -C /workspace/rakazo push origin feat -f")?.ruleId).toBe(
      "git-force-push",
    );
  });

  it("blocks direct git push to main or master", () => {
    expect(checkDangerousCommand("git push origin main")?.ruleId).toBe("git-push-protected-branch");
    expect(checkDangerousCommand("git push upstream master")?.ruleId).toBe(
      "git-push-protected-branch",
    );
    expect(checkDangerousCommand("git push origin HEAD:main")?.ruleId).toBe(
      "git-push-protected-branch",
    );
    expect(checkDangerousCommand("git push --set-upstream origin main")?.ruleId).toBe(
      "git-push-protected-branch",
    );
  });

  it("blocks git reset --hard", () => {
    expect(checkDangerousCommand("git reset --hard")?.ruleId).toBe("git-reset-hard");
    expect(checkDangerousCommand("git -C repo reset --hard HEAD~1")?.ruleId).toBe("git-reset-hard");
  });

  it("blocks Cloudflare wrangler production deploy/publish commands", () => {
    expect(checkDangerousCommand("wrangler deploy")?.ruleId).toBe("wrangler-production-deploy");
    expect(checkDangerousCommand("npx wrangler pages deploy dist")?.ruleId).toBe(
      "wrangler-production-deploy",
    );
    expect(checkDangerousCommand("pnpm exec wrangler publish")?.ruleId).toBe(
      "wrangler-production-deploy",
    );
  });

  it("blocks destructive recursive rm on root or home", () => {
    expect(checkDangerousCommand("rm -rf /")?.ruleId).toBe("destructive-rm-root-or-home");
    expect(checkDangerousCommand("sudo rm -fr /*")?.ruleId).toBe("destructive-rm-root-or-home");
    expect(checkDangerousCommand("rm -rf ~")?.ruleId).toBe("destructive-rm-root-or-home");
    expect(checkDangerousCommand("rm -r -f $HOME")?.ruleId).toBe("destructive-rm-root-or-home");
    expect(checkDangerousCommand(`rm --recursive --force "${"$"}{HOME}"`)?.ruleId).toBe(
      "destructive-rm-root-or-home",
    );
  });

  it("catches dangerous commands hidden in chains, pipes, subshells, and sh -c wrappers", () => {
    expect(checkDangerousCommand("echo ok && git push --force")?.ruleId).toBe("git-force-push");
    expect(checkDangerousCommand("ls -la; wrangler deploy")?.ruleId).toBe(
      "wrangler-production-deploy",
    );
    expect(checkDangerousCommand('bash -c "git reset --hard HEAD"')?.ruleId).toBe("git-reset-hard");
    expect(checkDangerousCommand("echo $(rm -rf ~)")?.ruleId).toBe("destructive-rm-root-or-home");
  });

  it("allows normal safe git, wrangler, and rm commands", () => {
    expect(checkDangerousCommand("git status")).toBeNull();
    expect(checkDangerousCommand("git push -u origin feat/antigravity-gemini-pro")).toBeNull();
    expect(checkDangerousCommand("git reset --soft HEAD~1")).toBeNull();
    expect(checkDangerousCommand("wrangler dev --local")).toBeNull();
    expect(checkDangerousCommand("rm -rf /tmp/rakazo-build-cache")).toBeNull();
  });
});

describe("evaluateDangerousCommandGuard & strictest-rule-wins", () => {
  it("evaluates shell tools and ignores non-shell tools", () => {
    expect(
      evaluateDangerousCommandGuard("shell", { command: "git push origin main" })?.ruleId,
    ).toBe("git-push-protected-branch");
    expect(
      evaluateDangerousCommandGuard("user_computer_shell", { command: "wrangler deploy" })?.ruleId,
    ).toBe("wrangler-production-deploy");
    expect(evaluateDangerousCommandGuard("read_file", { command: "git push --force" })).toBeNull();
  });

  it("forces explicit approval in planActionGate even under Never ask, Auto, and always_allow", () => {
    const alwaysAllow = {
      decision: "allow" as const,
      source: "always_allow" as const,
      matchingRules: [],
      decisiveRules: [],
    };
    const explicitDeny = {
      decision: "deny" as const,
      source: "deny" as const,
      matchingRules: [],
      decisiveRules: [],
    };

    expect(
      planActionGate({
        resolved: alwaysAllow,
        mode: "never",
        consequential: false,
        checkerConfigured: true,
        dangerousCommand: true,
      }),
    ).toBe("ask");

    expect(
      planActionGate({
        resolved: alwaysAllow,
        mode: "auto",
        consequential: false,
        checkerConfigured: true,
        dangerousCommand: true,
      }),
    ).toBe("ask");

    // An explicit deny rule remains even stricter than ask.
    expect(
      planActionGate({
        resolved: explicitDeny,
        mode: "auto",
        consequential: false,
        checkerConfigured: true,
        dangerousCommand: true,
      }),
    ).toBe("deny");
  });
});
