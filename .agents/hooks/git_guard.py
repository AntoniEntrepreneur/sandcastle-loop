#!/usr/bin/env python3
"""PreToolUse git guard for the agents of a Sandcastle loop.

Usage: git_guard.py <claude|codex|agy>

Refuses git commands that destroy work: force pushes, remote deletions, hard
resets, forced cleans, forced branch deletions and whole-tree restores. It
stops accidents, not an agent working around it. Any error refuses the call.
"""

import json
import os
import re
import shlex
import sys

# Global git options whose value is the next word.
VALUE_OPTIONS = {"-C", "-c", "--git-dir", "--work-tree", "--namespace"}
SHELLS = {"bash", "sh", "zsh"}


def flag(args, short, long):
    """Whether args carry -short (alone or bundled) or --long, before any `--`."""
    for arg in args:
        if arg == "--":
            return False
        if arg == f"--{long}" or re.fullmatch(rf"-[A-Za-z]*{short}[A-Za-z]*", arg):
            return True
    return False


def judge_git(args):
    """Return why `git <args>` is refused, or None."""
    i = 0
    while i < len(args) and args[i].startswith("-"):
        i += 2 if args[i] in VALUE_OPTIONS else 1
    if i >= len(args):
        return None
    sub, rest = args[i], args[i + 1 :]
    if sub == "push":
        if (
            flag(rest, "f", "force")
            or flag(rest, "d", "delete")
            or any(
                a == "--mirror" or a.startswith(("--force", "+", ":")) for a in rest
            )
        ):
            return "force push or remote deletion"
    if sub == "reset" and "--hard" in rest:
        return "hard reset"
    if sub == "clean" and flag(rest, "f", "force") and not flag(rest, "n", "dry-run"):
        return "forced clean"
    if sub == "branch" and (
        flag(rest, "D", "D") or (flag(rest, "d", "delete") and flag(rest, "f", "force"))
    ):
        return "forced branch deletion"
    if sub in ("checkout", "restore") and any(a in (".", ":/") for a in rest):
        return "discarding every uncommitted change"
    return None


def judge(command):
    """Return why a shell command line is refused, or None."""
    lexer = shlex.shlex(
        command.replace("\\\n", " ").replace("\n", " ; "),
        posix=True,
        punctuation_chars=True,
    )
    lexer.whitespace_split = True
    simple = [[]]
    for token in lexer:
        if set(token) <= set(";&|()"):
            simple.append([])
        else:
            simple[-1].append(token)
    for words in simple:
        for i, word in enumerate(words):
            name = os.path.basename(word)
            reason = None
            if name == "git":
                reason = judge_git(words[i + 1 :])
            elif name in SHELLS:
                rest = words[i + 1 :]
                for j, arg in enumerate(rest[:-1]):
                    if re.fullmatch(r"-[A-Za-z]*c", arg):
                        reason = judge(rest[j + 1])
                        break
            if reason:
                return reason
    return None


def main(tool):
    try:
        payload = json.load(sys.stdin)
        if tool == "agy":
            command = payload["toolCall"]["args"]["CommandLine"]
        else:
            command = payload["tool_input"]["command"]
        reason = judge(command)
    except Exception as error:  # Refuse rather than lose protection silently.
        reason = f"the git guard failed ({type(error).__name__}: {error})"
    if tool == "agy":
        # agy reads its verdict from stdout.
        verdict = {"decision": "deny", "reason": f"BLOCKED: {reason}."}
        print(json.dumps(verdict if reason else {"decision": "allow"}))
        return 0
    if reason:
        # Claude Code and Codex read exit 2 as a refusal and show stderr.
        print(f"BLOCKED: {reason}.", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else "claude"))
