# The Sandcastle loop's make targets. Add `include .sandcastle/sandcastle.mk` to
# the project's Makefile, below its default goal. They run `npm run sandcastle`.

.PHONY: sandcastle sandcastle-land sandcastle-prune

##@ Sandcastle

# `make sandcastle OVERNIGHT` (no `=1`) makes OVERNIGHT a goal, not a variable,
# so the run would start without --overnight. Refuse before it starts.
sandcastle-flag-goals := $(filter GROUP OVERNIGHT UNTIL IMPLEMENTER REVIEWER MERGER PR_WRITER CODEX_ACCOUNT SKIP ONLY,$(MAKECMDGOALS))
ifneq ($(sandcastle-flag-goals),)
$(error $(sandcastle-flag-goals) needs a value, e.g. OVERNIGHT=1)
endif

sandcastle-args = $(if $(GROUP), $(GROUP))$(if $(OVERNIGHT), --overnight)$(if $(UNTIL), --until $(UNTIL))$(if $(IMPLEMENTER), --implementer $(IMPLEMENTER))$(if $(REVIEWER), --reviewer $(REVIEWER))$(if $(MERGER), --merger $(MERGER))$(if $(PR_WRITER), --pr-writer $(PR_WRITER))$(if $(filter command line,$(origin CODEX_ACCOUNT)), --codex-account $(CODEX_ACCOUNT))

sandcastle: ## Run the Sandcastle orchestration loop over every open group (GROUP=244,solo-365, OVERNIGHT=1, UNTIL=HH:MM, IMPLEMENTER=agy|codex, REVIEWER=agy|codex, MERGER=agy|codex, PR_WRITER=agy|codex, CODEX_ACCOUNT=b or b,c)
	npm run sandcastle$(if $(sandcastle-args), --$(sandcastle-args))

sandcastle-land: ## Land ready PRs serially; ready means merge consent (SKIP=1588,1590 or ONLY=1591,1593, UNTIL=HH:MM, MERGER=agy|codex, SANDCASTLE_DRY_RUN=1); edits require no foreign worktree; shares the run lock
	npm run sandcastle -- land$(if $(SKIP), --skip $(SKIP))$(if $(ONLY), --only $(ONLY))$(if $(UNTIL), --until $(UNTIL))$(if $(MERGER), --merger $(MERGER))$(if $(filter command line,$(origin CODEX_ACCOUNT)), --codex-account $(CODEX_ACCOUNT))

sandcastle-prune: ## Delete local Sandcastle branches and worktrees whose work has shipped
	npm run sandcastle -- prune
