# Fleet standards

Every repository in this marketplace (the hub and each plugin) checks its code and docs the same way. This directory holds the canonical config files, and [`scripts/fleet-sync.ts`](../scripts/fleet-sync.ts) copies them into each repository byte-identical. The checks themselves run in one shared workflow, [`fleet-ci.yml`](../.github/workflows/fleet-ci.yml), that each repository calls from its own `ci.yml`.

The hub follows the same standard, and a test fails when its own files drift from this directory.

## Profiles

Each repository picks one profile:

- **prose**: skill-only repositories with Markdown and JSON. Format, Markdown lint, prose rules and plugin validation.
- **code**: repositories with TypeScript. Everything in prose, plus lint, type checks and tests.

| File | prose | code | Canonical copy |
| --- | --- | --- | --- |
| `.oxfmtrc.json` | yes | yes | [shared/.oxfmtrc.json](shared/.oxfmtrc.json) |
| `.markdownlint-cli2.jsonc` | yes | yes | [shared/.markdownlint-cli2.jsonc](shared/.markdownlint-cli2.jsonc) |
| `bunfig.toml` | yes | yes | [shared/bunfig.toml](shared/bunfig.toml) |
| `.github/dependabot.yml` | yes | yes | [shared/.github/dependabot.yml](shared/.github/dependabot.yml) |
| `.github/pull_request_template.md` | yes | yes | [shared/.github/pull_request_template.md](shared/.github/pull_request_template.md) |
| `lefthook.yml` | format and Markdown | adds the TypeScript and JavaScript lint fixer | [prose/lefthook.yml](prose/lefthook.yml), [code/lefthook.yml](code/lefthook.yml) |
| `tsconfig.json` | no | yes | [code/tsconfig.json](code/tsconfig.json) |
| `.oxlintrc.json` | no | yes | [code/.oxlintrc.json](code/.oxlintrc.json) |

`package.json` and `.github/workflows/ci.yml` follow a fixed shape (below) but stay per repository, since the package name and the profile differ.

## Adopt the standard

Copy the files for your profile from a checkout of this hub:

```bash
bun scripts/fleet-sync.ts ../acme-books-skill --profile prose
```

Add the `package.json` for your profile. Every tool is pinned to an exact version, and `bun install` writes `bun.lock`:

```json
{
  "name": "acme-books-skill",
  "private": true,
  "type": "module",
  "packageManager": "bun@1.4.4",
  "scripts": {
    "check": "bun run fmt:check && bun run lint:md",
    "fmt": "oxfmt",
    "fmt:check": "oxfmt --check",
    "lint:md": "markdownlint-cli2"
  },
  "trustedDependencies": ["lefthook"],
  "devDependencies": {
    "lefthook": "2.2.2",
    "markdownlint-cli2": "0.24.0",
    "oxfmt": "0.75.0"
  }
}
```

The code profile adds `lint`, `lint:fix`, `typecheck`, `check:prose`, `knip` and `test` to the scripts, and `typescript` 7.0.2, `oxlint` 1.90.0, `oxlint-tsgolint` 7.0.2005, `@types/bun`, `@tsconfig/strictest` 2.0.8, `@tsconfig/bun` 1.0.11 and `knip` 6.44.1 to the dev dependencies. The hub's own [package.json](../package.json) is the reference.

CI runs `bun run test`, so the `test` script decides what the tests are. It is `"test": "bun test"` in most repositories. A repository whose tests run elsewhere narrows it, such as `"test": "bun test ./scripts"`, and one with no Bun tests says so with `"test": "echo 'no bun tests'"`, since `bun test` with no test file fails.

Then call the shared workflow from `.github/workflows/ci.yml`, pinned to the full SHA of a commit on the hub's `main`, with that commit's date in the comment:

```yaml
name: CI

on:
  pull_request:
    branches: [main]
  push:
    branches: [main]
  workflow_dispatch:

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}

permissions:
  contents: read

jobs:
  checks:
    uses: fgilio/claude-plugins/.github/workflows/fleet-ci.yml@<commit-sha> # fleet-ci <commit-date>
    with:
      profile: prose
  ci-success:
    if: ${{ !cancelled() }}
    needs: [checks]
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: re-actors/alls-green@b5b5b37504aa4183270bd3d855c52a67f212be35 # v1.3.0
        with:
          jobs: ${{ toJSON(needs) }}
```

`ci-success` is the one required status check on `main`. Adding or renaming a gate in the shared workflow never touches a repository's ruleset.

The pin belongs to the sync. `fleet-sync` moves every call to the hub's `fleet-ci.yml` in `.github/workflows/ci.yml` to the hub commit it copies the files from (its `HEAD`), and leaves every other line of the file alone. It moves the pin when:

- the workflow or the scripts it runs, test files aside, changed in the hub since the pinned commit (`git diff --quiet <pinned>..HEAD -- .github/workflows/fleet-ci.yml scripts ':!scripts/*.test.ts'`), so CI would run older checks. `fleet-ci.yml` never runs the hub's own tests.
- the pin is not the full SHA of a commit the hub has, such as a short SHA or a branch.
- a config file drifted, so the pin moves with the files and never lags far behind them.

A pin behind hub commits that changed only docs or tests stays where it is. Run `fleet-sync` from a checkout of the hub's `main` with its full history, since the pin names its `HEAD` and the check diffs against the pinned commit. The rest of `ci.yml` stays per repository, which is why it is not a synced file.

To check a repository for drift, add `--check`. It exits 1 and prints each file that differs, and a pin the sync would move with the reason it found, each with the command that fixes it:

```bash
bun scripts/fleet-sync.ts ../acme-books-skill --profile prose --check
```

## What each check enforces

### Formatting: oxfmt

`oxfmt --check` must pass on the whole tree. The config keeps each Markdown paragraph on one line (`proseWrap: never`), leaves code blocks inside Markdown alone, and keeps YAML wrapping as written. It came from the fleet's earlier Prettier config through `oxfmt --migrate prettier`, and both formatters agreed on the same tree before Prettier was removed.

### Lint: oxlint, type-aware

The `correctness`, `suspicious` and `perf` categories are errors, with the TypeScript, unicorn, oxc, import and node plugins. On top of them:

- `eqeqeq`: compare with `===`.
- `no-unused-vars`: an unused name is an error, an unused import included. Prefix an argument with `_` when a signature needs it. `oxlint --fix` does not remove an unused import, so the hook stops the commit until you delete it.
- `typescript/consistent-type-imports`: import types with `import type`, so the import disappears at runtime.
- `typescript/switch-exhaustiveness-check`: a `switch` over a union handles every member.
- `typescript/restrict-template-expressions`: a template interpolates strings and numbers, never an object that prints as `[object Object]`.
- `typescript/consistent-type-assertions` with `assertionStyle: never`: `x as T` is an error. Write a type guard or validate the value. `as const` stays allowed. Where a cast is the only way, disable the rule on that line with the reason on the line above.

Beyond these, `.oxlintrc.json` turns on the rules with an ESLint equivalent that cost the fleet nothing or a handful of real fixes: a promise never stands where a condition or a void callback is expected, only `Error` objects are thrown, no `!` non-null assertion, and `const` over `let` and `var`, among others. The config is the list.

`typescript/no-explicit-any` and the `no-unsafe-*` family keep `any` out of the code: no `any` annotation, and no `any` value passed as an argument, assigned, called, read from or returned. A value of unknown shape (parsed JSON, a CLI's output, a response body) enters as `unknown` and a type guard or validator narrows it. Where a library's types return `any` (`JSON.parse`, `expect.stringMatching`), treat the result as `unknown` and narrow it, or use an API that returns a real type.

Test fixtures are linted too. When a fixture must break a rule, add an `overrides` entry for its path with the reason in a `//` comment.

### Types: tsc

`tsc --noEmit` runs with `@tsconfig/strictest` and then `@tsconfig/bun`. The effective flags, from `tsc --showConfig`:

- On: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `isolatedModules`, `verbatimModuleSyntax`, `allowUnreachableCode: false`, `allowUnusedLabels: false`, `erasableSyntaxOnly`, and `allowJs` with `checkJs`, so JavaScript files are type-checked too.
- Files: every `.ts`, `.mts`, `.cts`, `.tsx`, `.js`, `.mjs`, `.cjs` and `.jsx` file, so an entry point nobody imports is still checked. `.tsx` and `.jsx` compile with `jsx: react-jsx` from `@tsconfig/bun`.
- Off: `noUnusedLocals` and `noUnusedParameters` (oxlint reports unused names, so tsc does not report them twice), `noPropertyAccessFromIndexSignature` (so `process.env.TOKEN` reads plainly).
- Module settings from `@tsconfig/bun`: `module: preserve`, `moduleResolution: bundler`, `target: esnext`, `types: ["bun"]`.

`erasableSyntaxOnly` rules out enums, parameter properties and namespaces with code, so every script runs under Bun as written, with no build step.

Files under a hidden directory (`.wrangler/`, `.claude/` and the like, where tools write generated JavaScript on a developer's machine) are left out of type checks and lint, through `exclude` in `tsconfig.json` and `ignorePatterns` in `.oxlintrc.json`. Keep code the repository owns out of hidden directories.

### Tests

The test job runs `bun run test` on Linux and on macOS, the two systems plugins run on. A test that passes on one and fails on the other fails the job.

### Markdown: markdownlint

Every rule is on except line length (`MD013`), since the formatter keeps paragraphs on one line. The PR template turns off only the first-line heading rule (`MD041`), since it is the body of a pull request description and opens with a `Closes:` line instead of a heading.

### Prose

[`scripts/check-prose.ts`](../scripts/check-prose.ts) reads every Markdown file a commit could carry and flags, in prose only (code, code spans, HTML, link targets and quotes are skipped):

- an em dash, or a hyphen or en dash between spaces used as a separator. Use parentheses or split the sentence.
- a semicolon. Split it into two sentences.
- curly quotes. Use straight quotes.
- filler such as `it's worth noting`, `leverage` or `utilize`. Say it plainly.
- `invariant`. Say "rule" or "guarantee".

Each finding names the file and line, and CI attaches it to that line of the diff.

A repository that carries text by another author verbatim (a quoted prompt, a vendored document) lists it in a `.proseignore` file at its root, so the check never asks you to rewrite it:

```gitignore
# Prompts quoted as their authors wrote them
skills/acme-books-audit/prompts/
**/*.generated.md
```

The file takes gitignore syntax: `#` comments, blank lines, a trailing `/` for a directory, `*` and `**` globs, a leading `/` to anchor a pattern to the root and `!` to keep a file again. The check prints how many Markdown files it skipped, and warns about a pattern that matches no Markdown file, so a renamed directory never leaves a stale line behind. Only the prose check reads `.proseignore`.

Formatting and Markdown lint each read their own file, so quoted text stays out of all three only when you list it in each. With `skills/acme-books-audit/prompts/` as the quoted directory:

- `.prettierignore` at the root, for oxfmt: `skills/acme-books-audit/prompts/`. oxfmt also reads `.gitignore`. It has no `.oxfmtignore`, and `ignorePatterns` in `.oxfmtrc.json` belongs to the synced config.
- `skills/acme-books-audit/prompts/.markdownlint-cli2.jsonc`, for markdownlint: `{ "ignores": ["**/*.md"] }`. markdownlint-cli2 applies a nested config's `ignores` to its directory, and does not read `.markdownlintignore`.
- `.proseignore` at the root, for the prose check: `skills/acme-books-audit/prompts/`.

The hook passes these files over too, so a commit that changes only quoted text goes through.

### Plugin

The plugin job fails when a plugin would not work as installed. It takes the repository root as the plugin root, and the files a commit could carry as the files an install holds.

- [`scripts/claude-plugin-validate.ts`](../scripts/claude-plugin-validate.ts) runs `claude plugin validate`, from a pinned Claude Code release, on the plugin or marketplace manifest, skills, agents, commands and hooks. It fails on every error and every warning except one: a `plugin.json` without a `version` (below), checked on its own or through a marketplace that lists it. `--strict` would fail on that one too, so the script reads the command's `--json` report.
- [`scripts/validate-plugin.ts`](../scripts/validate-plugin.ts) adds what that command lets through, attached to the line when the problem has one. Like Claude Code, it matches a component's Markdown file name in any case, as in `skill.md` or `release.MD`, and its folder name as written:
  - a `SKILL.md` whose frontmatter does not parse (Claude Code skips the skill without an error), a `name` that differs from the skill's directory, a missing or multi-line description, and `user-invocable` or `disable-model-invocation` set to something other than a boolean.
  - a symbolic link. An install copies the plugin into a cache, and the checks read each path as written, so fleet plugins ship plain files.
  - a malformed `hooks/hooks.json`, a `plugin.json` or `marketplace.json` entry that sets `version`, or that sets `skills`, `agents`, `commands` or `hooks` (the checks read components in their default places only), and a `marketplace.json` that lists a local plugin other than the one at the root (`./` or `.`), or a command as a plugin's source.
  - a relative Markdown link to a missing file, to a file git leaves out (such as an ignored one), or to a file outside the plugin root. Such a link breaks once installed, even when the file sits on your machine. A link that leaves the root and comes back, as in `../<repository>/README.md`, counts as outside, since the root takes another name once installed.
  - a `${CLAUDE_PLUGIN_ROOT}/<path>` in a skill, agent, command or `hooks/hooks.json` command hook that names no file in the plugin, and a `${CLAUDE_SKILL_DIR}/<path>` in a `SKILL.md` that names no file in that skill's folder. Name a file that skills share, or that sits elsewhere in the plugin, through `${CLAUDE_PLUGIN_ROOT}`. Claude Code substitutes both variables anywhere in the Markdown body, code blocks included, and in a skill's `allowed-tools`, so the check reads them there too. A shell-form hook command gets no such substitution: its shell expands `${CLAUDE_PLUGIN_ROOT}` and a bare `$CLAUDE_PLUGIN_ROOT` from the environment, outside single quotes and comments, heredoc bodies with an unquoted delimiter included, so the check reads both forms there and only there. A hook with `args` runs as exec form, with no shell, so the check reads its command and each argument as written, except the script a shell gets with `-c`, which reads as shell. There, only a placeholder Claude Code substitutes (`${CLAUDE_PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_DATA}`, `${CLAUDE_PROJECT_DIR}` or `${user_config.*}`) leaves a path open, and an argument that `env` or `sudo` reads as an assignment, such as `PATH=<entries>`, lists entries. The shell may follow `env` or another prefix, with its options (bundled ones such as `-iu NAME` included). In either hook form, the words `env -S` or `env --split-string=` splits a command line into, by env's own quoting rules, take its place among the args, so a glob in them is part of the file name unless they hand a shell a script. env expands a `${NAME}` in that command line itself, outside its single quotes and not after a backslash, so another `${NAME}` there leaves the path open. So does a part the shell around a `-c` script expands before the script's shell reads it, as `$NAME` in `bash -c "cat '<path>/$NAME'"`. A shell-form hook whose `shell` is `powershell` is not read, nor the script an exec-form hook hands `pwsh` or `powershell` with `-Command`, since PowerShell quotes differently. A `-File` script and its args still read. It reads prose up to a space, a bracket or punctuation such as `,` or `:` (a quoted path runs to its closing quote, spaces and punctuation included), code as a shell reads it (quotes, `$'...'` strings as Bash decodes them, escapes, escaped line breaks, command substitutions and `${NAME:-default}` defaults included), and frontmatter as YAML decodes it (escapes such as `\x24` included), each `allowed-tools` rule as code and each hook `command` as shell. A value a YAML alias repeats reads under each key that names it. A shell block (`bash`, `sh`, `zsh`) and a command Claude Code runs (`` !`command` `` or a ` ```! ` block) read as one script, so a quote can open on an earlier line and a heredoc body reads as prose, past the `$( )` and backtick commands an unquoted one runs. A `console` transcript reads one line at a time: a line after a prompt such as `$`, `me@box:~$` or `me@box:~/repo$` as a command, and any other line as prose output. A path ends with its line, even inside a quote, and a variable whose name a line continuation splits is not read. Elsewhere, punctuation such as `,` or `:` also ends a path in code. In a shell block, a `<name>` placeholder starts a part of the path, and any other `<` redirects. A script a shell gets with `-c`, as in `bash -c '...'` or `if env sh -c '...'`, reads as a script of its own, its quoted parts joined and redirections such as `> /dev/null` aside, and each shell it passes through can expand a bare `$CLAUDE_PLUGIN_ROOT`. A `PATH`-style assignment (`PATH=`, `PATH+=`, `CLASSPATH=`) before a command, or after `export`, lists entries (after `env`, `sudo` or `export`, a quote around the whole word too, as in `env "PATH=..."`), so each one ends at the next `:` (or where `${PATH:+:$PATH}` adds one), and an entry of `PATH` or a similar folder list must be a folder. An autolink such as `<https://example.com/?file=...>` reads as its destination only. A command opens the path as written, so each folder on the way must exist and stay in the plugin, the one before a `..` included. A link destination decodes its escapes and entity references (`&#46;`), resolves as a URL does, and names a file only when the variable starts it. When a placeholder, glob or shell variable leaves the rest of a path open (`<name>`, `*.md`, `@(a|b).md`, `$NAME`), the folders before it must exist and stay in the plugin. In code, a quoted or escaped glob character is part of the file name. So is one in an assignment's value, or in a `[[ ]]` operand other than a pattern to match, in a shell block or hook, as in `export PATH=${CLAUDE_PLUGIN_ROOT}/tools-*:$PATH` or `[[ -f ${CLAUDE_PLUGIN_ROOT}/[v]alidate.sh ]]`, since the shell expands no glob there. A path in a brace expansion reads as Bash expands it, its own alternative followed by the text after the closing brace, so `{"${CLAUDE_PLUGIN_ROOT}"/README,"${CLAUDE_PLUGIN_ROOT}"/CHANGELOG}.md` names `README.md` and `CHANGELOG.md`.
- [`scripts/validate-json.ts`](../scripts/validate-json.ts) parses every `*.json` and `*.jsonc` file (and the `.json` files their tools read as JSONC, such as `tsconfig.json`) and prints the parser's message.

A repository without a plugin turns the job off with `plugin: false`.

Fleet plugins leave `version` out of `plugin.json` and out of marketplace entries. Claude Code then takes each commit as a new version, so every merge to `main` reaches users at their next update. A version would hold them on it until someone bumps it by hand.

`bun test` stays offline in every repository. A check that reads another repository (such as the hub comparing each marketplace entry with its plugin's `plugin.json`) runs as its own CI job, so an outage never reads as a failing test.

### Workflows: actionlint and zizmor

actionlint checks every workflow's syntax, expressions and inline scripts. zizmor audits them for security problems, such as a template expression in a `run:` script or a checkout that keeps its token. Any finding fails the job.

### Shell

With `shell: true`, ShellCheck runs on every tracked `*.sh` file.

## The pre-commit hook

`bun install` installs a lefthook pre-commit hook, through the `lefthook` package's install script (the only dependency trusted to run one). On the staged files it:

- runs `oxlint --fix`, then `oxfmt`, on TypeScript and JavaScript (code profile), or `oxfmt` alone on JavaScript (prose profile), and adds the fixes to the commit.
- runs `oxfmt` on JSON, JSONC, YAML, TOML and Markdown, and adds the fixes to the commit.
- runs `markdownlint --fix` on Markdown, after oxfmt has formatted it, and adds the fixes to the commit. A finding it cannot fix, such as a file that does not open with a heading, stops the commit.

The jobs run one at a time, in that order, since the formatters read the config files a commit may change.

The hook starts each tool with `bun run`, from `node_modules` at the versions `bun.lock` pins, so a machine with Bun and no Node can commit. Without `bun install`, it fails instead of fetching a release.

A lint error the fixer cannot fix stops the commit. Type checks and tests run in CI only, so a commit stays fast. Never bypass the hook with `--no-verify`.

## Supply chain

- Every tool is an exact version in `package.json`, and `bun.lock` records its integrity hash. CI installs with `bun install --frozen-lockfile`.
- `bunfig.toml` refuses to resolve a release younger than 14 days, and Dependabot waits the same 14 days before it proposes one. It opens at most one grouped pull request a month for packages and one for actions, and never merges on its own.
- Every action is pinned by full commit SHA with its version in a comment, every checkout drops its token (`persist-credentials: false`), and every workflow starts with read-only `contents` permission.
- Tools the workflow downloads (Claude Code, actionlint) are pinned by version and checked against a SHA-256. Bump them by hand in `fleet-ci.yml`.

## The main branch

Each repository protects `main` with a ruleset: changes land through a pull request, `ci-success` must pass on a branch that is up to date with `main`, merges are squash only with linear history, and nobody can force-push, delete the branch or bypass the rules.

## Pull requests

The template derives from the public [Publica.la pull request template](https://github.com/publicala/.github/blob/main/PULL_REQUEST_TEMPLATE.md), and the copy in `fleet/shared/` is the fleet's canonical one. The title is an imperative sentence that reads on its own in `git log`.

## Change the standard

Edit the file here, run `bun scripts/fleet-sync.ts . --profile code` so the hub's own copy matches, and open a pull request. The hub's CI runs `fleet-ci.yml` from the same commit, so the change proves itself before it merges. After it merges, the next drift pull request in each repository copies the changed files and, when the change touched the files, `fleet-ci.yml` or a script it runs, moves its `fleet-ci.yml` pin to the new commit in the same change.

## Drift

The [`fleet-sync.yml`](../.github/workflows/fleet-sync.yml) workflow keeps every plugin repository on the hub's config files. It runs at 06:17 UTC on the first day of each month, and on demand.

For each repository the marketplace lists (`bun scripts/marketplace.ts --list-repos` prints them), [`scripts/fleet-sync-repos.ts`](../scripts/fleet-sync-repos.ts):

1. clones the default branch.
2. picks the profile from its `package.json`: `code` when `typescript` is a dev dependency, `prose` otherwise. A repository without a `package.json` has not adopted the standard yet, so it gets a notice line and is skipped.
3. compares it with `fleet/` and the hub's commit, as `fleet-sync --check` does.
4. when a file drifted or is missing, or the `fleet-ci.yml` pin needs to move (above), copies the canonical files, moves the pin, pushes both to the branch `fleet-sync/<hub short SHA>` and opens a draft pull request titled `Sync the fleet config files to <hub short SHA>`. Its body follows the fleet's pull request template: the hub commit, each file it changed, and the `--check` command that proves the branch matches.

A hub commit that changes only docs or tests opens no pull request. The workflow checks out the hub's full history, since the pin check diffs against each repository's pinned commit.

A repository holds at most one of these pull requests. A run on the same hub commit updates the open one, a run on a newer commit closes the older one as superseded, and a repository that matches again gets its stale one closed. The routine owns the `fleet-sync/` branches and rebuilds them from the default branch on every run, so a fix goes in the hub, never on the branch. Nothing merges on its own.

The run fails when a repository cannot be cloned, pushed or given its pull request, after it has gone through the others.

### The token

The workflow's own token stays read-only. Writes go through a fine-grained personal access token stored as the repository secret `FLEET_SYNC_TOKEN`, scoped to the plugin repositories with **Contents**, **Pull requests** and **Workflows** set to read and write. GitHub refuses a push that changes a file under `.github/workflows/` without **Workflows**, and moving the `fleet-ci.yml` pin changes `.github/workflows/ci.yml`. Without it, or with an empty value, the run fails on its first line with an error that names the secret. When the token expires, create a new one with the same scope and replace the secret.

### Run it by hand

From the Actions tab, run **Fleet sync** with a `repository` such as `acme/acme-books-skill` to sync that one repository, or leave it empty for all of them. From a checkout of the hub:

```bash
# Prints what each repository needs, clones anonymously, and pushes nothing.
bun scripts/fleet-sync-repos.ts --dry-run

# Pushes and opens the pull requests, with a token that can write to the repositories.
GH_TOKEN=... bun scripts/fleet-sync-repos.ts --repository acme/acme-books-skill
```
