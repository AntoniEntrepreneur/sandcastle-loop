// What each agent needs from a project: the one definition of it. The export
// writes it into the pack's manifest.json, where the `setup-sandcastle` skill's
// setup.py reads it, so key names and shapes are a contract with that script.

import type { ProjectConfig } from "./projectConfig.mts";
import type { AgentKind } from "./rolePlan.mts";

/** Where a project keeps the git guard; pack-owned. */
export const GIT_GUARD_PATH = ".agents/hooks/git_guard.py";

/** A hook event's matchers and the commands each runs. */
interface HookEvents {
  PreToolUse: { matcher: string; hooks: { type: "command"; command: string; timeout?: number }[] }[];
}

/** What a project needs before one agent can run in it. */
export interface AgentFacts {
  /** Repo-relative hooks file the agent reads. */
  hooksFile: string;
  /**
   * Fragment deep-merged into `hooksFile`. The guard counts as present only
   * when every `command` here is already in that file, character for character.
   */
  guardHook: Record<string, HookEvents>;
  /** Repo-relative folder the agent reads skills from. */
  skillsDir: string;
  /** Keys of `sandcastle.config.mts` the agent reads. */
  configFields: { required: (keyof ProjectConfig)[]; optional: (keyof ProjectConfig)[] };
  /** Python regexes (`re.M`) the project's `.sandcastle/Dockerfile` must match. */
  dockerfile: string[];
  /** How the agent is signed in: an environment variable or a host command. */
  signIn: string;
}

export const AGENT_FACTS: Record<AgentKind, AgentFacts> = {
  claude: {
    hooksFile: ".claude/settings.json",
    guardHook: {
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: `python3 "$CLAUDE_PROJECT_DIR"/${GIT_GUARD_PATH} claude` }],
          },
        ],
      },
    },
    skillsDir: ".claude/skills",
    configFields: { required: [], optional: [] },
    dockerfile: [String.raw`claude\.ai/install\.sh`],
    signIn: "CLAUDE_CODE_OAUTH_TOKEN",
  },
  agy: {
    hooksFile: ".agents/hooks.json",
    guardHook: {
      "git-guard": {
        PreToolUse: [
          {
            matcher: "run_command",
            // agy runs hook commands from .agents/, hence the relative path.
            hooks: [{ type: "command", command: "python3 hooks/git_guard.py agy" }],
          },
        ],
      },
    },
    skillsDir: ".agents/skills",
    configFields: { required: [], optional: [] },
    dockerfile: [String.raw`antigravity\.google/cli/install\.sh`],
    signIn: "agy",
  },
  codex: {
    hooksFile: ".codex/hooks.json",
    guardHook: {
      hooks: {
        PreToolUse: [
          {
            matcher: "^Bash$",
            hooks: [
              { type: "command", command: `python3 "$(git rev-parse --show-toplevel)/${GIT_GUARD_PATH}" codex`, timeout: 10 },
            ],
          },
        ],
      },
    },
    skillsDir: ".agents/skills",
    configFields: { required: ["codexHooksFile"], optional: ["codexRulesDir"] },
    dockerfile: [
      String.raw`npm install -g --prefix /home/agent/\.local @openai/codex@`,
      String.raw`mkdir -p /home/agent/\.codex/sessions`,
    ],
    signIn: "codex login",
  },
};

/** Python regexes the project's Dockerfile must match whichever agent runs. */
export const DOCKERFILE_SHARED: string[] = [
  "^ARG AGENT_UID",
  "^ARG AGENT_GID",
  String.raw`/home/agent/\.local/bin`,
  String.raw`\bgit\b`,
  String.raw`\bgh\b`,
  "python3",
  String.raw`ENTRYPOINT \["sleep", "infinity"\]`,
];

/** Each skill the loop's prompts call, with the prompts that call it. */
export const PROMPT_SKILLS: Record<string, string[]> = {
  pr: [".sandcastle/pr-prompt.md"],
  tdd: [".sandcastle/implement-prompt.md"],
};
