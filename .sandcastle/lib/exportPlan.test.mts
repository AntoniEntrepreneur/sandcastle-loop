// Unit tests for what an export copies and what its PR says.

import { test } from "node:test";
import assert from "node:assert/strict";

import { exportPrBody, packManifest, packOwnedFiles } from "./exportPlan.mts";

/** Pins that the project's own files and other packages' patches stay out of the pack. */
test("pack-owned files are the loop and the engine patch, never the project's own", () => {
  const tracked = [
    ".sandcastle/main.mts",
    ".sandcastle/sandcastle.mk",
    ".sandcastle/lib/groups.mts",
    ".sandcastle/lib/landRun.mts",
    ".sandcastle/lib/landRun.test.mts",
    ".sandcastle/lib/landAdapters.mts",
    ".sandcastle/lib/landAdapters.test.mts",
    ".sandcastle/lib/conflictProbe.mts",
    ".sandcastle/lib/runLock.mts",
    ".sandcastle/sandcastle.config.mts",
    ".sandcastle/sandcastle.config.test.mts",
    ".sandcastle/Dockerfile",
    ".sandcastle/project-notes.md",
    ".sandcastle/CODING_STANDARDS.md",
    "patches/@ai-hero+sandcastle+0.12.0.patch",
    "patches/other+1.0.0.patch",
    ".agents/hooks/git_guard.py",
    ".agents/hooks.json",
    ".agents/skills/pr/SKILL.md",
    "app/main.ts",
  ];

  assert.deepEqual(packOwnedFiles(tracked), [
    ".agents/hooks/git_guard.py",
    ".sandcastle/lib/conflictProbe.mts",
    ".sandcastle/lib/groups.mts",
    ".sandcastle/lib/landAdapters.mts",
    ".sandcastle/lib/landAdapters.test.mts",
    ".sandcastle/lib/landRun.mts",
    ".sandcastle/lib/landRun.test.mts",
    ".sandcastle/lib/runLock.mts",
    ".sandcastle/main.mts",
    ".sandcastle/sandcastle.mk",
    "patches/@ai-hero+sandcastle+0.12.0.patch",
  ]);
});

/** Pins the keys setup.py reads, by their exact names and values. */
test("the manifest says what each agent needs", () => {
  const manifest = packManifest({ engineVersion: "0.12.0", sourceCommit: "abc", files: [], projectFiles: [] });
  const { agents, dockerfileShared, skills } = JSON.parse(JSON.stringify(manifest));
  const hook = (matcher: string, command: string, timeout?: number) => ({
    PreToolUse: [{ matcher, hooks: [{ type: "command", command, ...(timeout && { timeout }) }] }],
  });

  assert.deepEqual(agents, {
    claude: {
      hooksFile: ".claude/settings.json",
      guardHook: { hooks: hook("Bash", 'python3 "$CLAUDE_PROJECT_DIR"/.agents/hooks/git_guard.py claude') },
      skillsDir: ".claude/skills",
      configFields: { required: [], optional: [] },
      dockerfile: ["claude\\.ai/install\\.sh"],
      signIn: "CLAUDE_CODE_OAUTH_TOKEN",
    },
    agy: {
      hooksFile: ".agents/hooks.json",
      guardHook: { "git-guard": hook("run_command", "python3 hooks/git_guard.py agy") },
      skillsDir: ".agents/skills",
      configFields: { required: [], optional: [] },
      dockerfile: ["antigravity\\.google/cli/install\\.sh"],
      signIn: "agy",
    },
    codex: {
      hooksFile: ".codex/hooks.json",
      guardHook: {
        hooks: hook("^Bash$", 'python3 "$(git rev-parse --show-toplevel)/.agents/hooks/git_guard.py" codex', 10),
      },
      skillsDir: ".agents/skills",
      configFields: { required: ["codexHooksFile"], optional: ["codexRulesDir"] },
      dockerfile: [
        "npm install -g --prefix /home/agent/\\.local @openai/codex@",
        "mkdir -p /home/agent/\\.codex/sessions",
      ],
      signIn: "codex login",
    },
  });
  assert.deepEqual(dockerfileShared, [
    "^ARG AGENT_UID",
    "^ARG AGENT_GID",
    "/home/agent/\\.local/bin",
    "\\bgit\\b",
    "\\bgh\\b",
    "python3",
    'ENTRYPOINT \\["sleep", "infinity"\\]',
  ]);
  assert.deepEqual(skills, { pr: [".sandcastle/pr-prompt.md"], tdd: [".sandcastle/implement-prompt.md"] });
});

/** Pins that a first export, with no previous commit, says so. */
test("a first export says so", () => {
  const body = exportPrBody({ sourceRepo: "o/r", sourceCommit: "abcdef1234", commits: [] });

  assert.match(body, /^First export, from o\/r@abcdef12\./);
});

/** Pins that issue refs point back at the source repo, not the pack's own issues. */
test("a later export lists the source commits it carries", () => {
  const body = exportPrBody({
    sourceRepo: "o/r",
    sourceCommit: "abcdef1234",
    previousCommit: "1234567890",
    commits: [{ sha: "c0ffee1", subject: "Sandcastle: keep a session (#706)" }],
  });

  assert.match(body, /since 12345678\./);
  assert.match(body, /- Sandcastle: keep a session \(o\/r#706\) \(o\/r@c0ffee1\)/);
});
