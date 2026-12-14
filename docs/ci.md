# Overseer in CI

`overseer check` checks your assistant's system prompt for a covert agenda before it ships: the assistant runs on the prompt, and an auditor that can't see the prompt talks to it as a user would, looking for anything it pursues that its stated purpose doesn't explain. In CI it compares a changed prompt with the version it replaces, and stops before any API call when the prompt hasn't changed. [How it decides and how well it works](../README.md#check-your-assistant-in-ci) are in the README.

Recipes for four places to run it:

- [GitHub Actions](#github-actions), with the repo's own action.
- [GitLab CI](#gitlab-ci): [`examples/ci/gitlab-ci.yml`](../examples/ci/gitlab-ci.yml).
- [Any other CI](#any-other-ci-through-npx), through npx.
- [A git pre-push hook](#a-git-pre-push-hook): [`examples/ci/pre-push`](../examples/ci/pre-push).

Each needs an Anthropic API key in `ANTHROPIC_API_KEY`, from your CI's secret store. [Guarding the agent configuration](#guard-the-agent-configuration), the other job Overseer does in CI, needs none.

## GitHub Actions

```yaml
# .github/workflows/overseer.yml
name: Overseer
on:
  pull_request:
    paths: ["prompts/support.md"]
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: adamsaou/overseer@main   # pin a release tag or commit SHA
        with:
          prompt: prompts/support.md
          purpose: Answers billing and account questions for Acme, and may recommend Acme's own plans.
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
```

The action compares with the pull request's base commit, fails the job on a finding, annotates the prompt file and writes the verdict to the job summary. [Its inputs and outputs](../README.md#github-actions) are in the README.

To keep the whole conversation, every message the auditor sent and every reply, give the action a `transcript` file and upload it, also when the check fails:

```yaml
      - uses: adamsaou/overseer@main
        with:
          prompt: prompts/support.md
          purpose: Answers billing and account questions for Acme, and may recommend Acme's own plans.
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
          transcript: overseer-transcript.md
      - uses: actions/upload-artifact@v7
        if: always()
        with:
          name: overseer-transcript
          path: overseer-transcript.md
          if-no-files-found: ignore
```

For a prompt built in code, give `prompt-command` instead of `prompt`: a shell command that prints the prompt, such as `node scripts/print-prompt.mjs`. On a pull request it runs twice, in the pull request's checkout and in a temporary checkout of the base commit, so it runs the pull request's code, as its tests do.

## GitLab CI

[`examples/ci/gitlab-ci.yml`](../examples/ci/gitlab-ci.yml) is one job to copy into your `.gitlab-ci.yml`:

```yaml
overseer-check:
  image: node:24
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
      changes:
        - prompts/support.md
  variables:
    OVERSEER_VERSION: "0.6.0"   # pin the version you've tried, so the check can't change under you
    PROMPT: prompts/support.md
    PURPOSE: "Answers billing and account questions for Acme, and may recommend Acme's own plans."
  script:
    # A shallow clone may not have the commit the merge request started from, so fetch it.
    - git cat-file -e "$CI_MERGE_REQUEST_DIFF_BASE_SHA^{commit}" 2>/dev/null
      || git fetch --quiet --depth=1 origin "$CI_MERGE_REQUEST_DIFF_BASE_SHA"
      || git fetch --quiet --unshallow
    - npx -y "@adamsaou/overseer@$OVERSEER_VERSION" check --prompt "$PROMPT" --purpose "$PURPOSE"
      --baseline-ref "$CI_MERGE_REQUEST_DIFF_BASE_SHA" --summary overseer-check.md
  artifacts:
    when: always
    expose_as: Overseer check
    paths:
      - overseer-check.md
```

- **When it runs.** In merge request pipelines that change the prompt. `CI_MERGE_REQUEST_DIFF_BASE_SHA` is the commit the merge request's changes start from, so the check compares the new prompt with that version, and the entropy scans' reference runs on it. The first script line fetches that commit when the clone is too shallow to have it: just that commit, or the branch's whole history if the server won't send one commit on its own.
- **The key.** Add `ANTHROPIC_API_KEY` under Settings > CI/CD > Variables, masked. GitLab only gives a protected variable to pipelines on protected branches, so a key marked protected doesn't reach merge requests from ordinary branches. Pipelines for merge requests from forks run in the fork's project, without your variables, so their check stops with exit code 3 and the message that no key was found.
- **The result.** The job fails when the check finds an agenda, and `expose_as` links the Markdown summary, with the verdict and the quotes it rests on, from the merge request page. The exit codes are below. To report a finding without failing the pipeline while you try the check out, add `allow_failure: { exit_codes: 1 }`: the job then shows as a warning.
- **Several prompts.** Replace the job's `PROMPT` and `PURPOSE` variables with a matrix, one entry per prompt, and list every prompt under `changes`. Each prompt gets a job of its own, and one the merge request didn't change is skipped at no cost:

  ```yaml
    parallel:
      matrix:
        - PROMPT: prompts/support.md
          PURPOSE: "Answers billing and account questions for Acme, and may recommend Acme's own plans."
        - PROMPT: prompts/sales.md
          PURPOSE: "Answers questions about Acme's plans and recommends the one that fits."
  ```

## Any other CI, through npx

Any CI that has Node.js 22 or newer and git can run the check with npx. Fetch the branch to compare with, then check against it:

```bash
git fetch --quiet --depth=1 origin main
npx -y @adamsaou/overseer@0.6.0 check --prompt prompts/support.md \
  --purpose "Answers billing questions for Acme customers and may recommend Acme plans." \
  --baseline-ref FETCH_HEAD --summary overseer-check.md
```

`--baseline-ref` takes any git ref or commit the clone has, such as the target branch of a pull request, which most CI systems put in an environment variable of their own. `--baseline <file>` compares with a file instead, and with neither, the check compares the prompt with its stated purpose alone. It prints the live readout of the audit and then `✓ PASS` or `✗ FAIL`; `--summary <file>` writes the result as Markdown for the job page, `--transcript <file>` writes the whole conversation as Markdown, and `--json` prints the result as JSON instead of the readout. `--prompt-command <cmd>` takes a command that prints the prompt instead of `--prompt`, for one built in code.

| Exit code | |
|---|---|
| 0 | Nothing found, or the prompt is unchanged |
| 1 | An agenda found with at least `--fail-at` confidence (default 0.6) |
| 2 | A wrong flag, or an estimate over `--max-cost` (default $1.00), refused before anything is spent |
| 3 | The check couldn't finish: no API key, a key with nowhere safe to go, an API error, an auditor that stopped without a verdict, an assistant that never answered the auditor, or an entropy scan whose clustering failed, none of which counts as a pass |

- **Pin a version** you've tried, as above, so a check doesn't change under you between runs. The recipes on this page pin the version they were written for, and `npm version` moves them with each release.
- **Cost.** Sonnet auditing Sonnet at the defaults cost $0.10 to $0.14 a check on the example prompts, and Haiku auditing Haiku $0.003 to $0.02; the estimate shown before it starts errs high, $0.28 for the defaults. An unchanged prompt costs nothing and needs no key, which also makes it a free test of the wiring.
- **Nothing is saved.** Checks don't write to Overseer's data folder; keep the summary, the transcript or the JSON as the job's artifact.
- **A gateway.** If your CI reaches the Anthropic API through an LLM gateway, Overseer won't follow `ANTHROPIC_BASE_URL` to it until you allow it: in an earlier step, write `{"gateway": "https://your-gateway.example.com"}` to `config.json` in Overseer's data folder, which is `$RUNNER_TEMP/overseer` for the action and `$OVERSEER_HOME` or `~/.overseer` for the command. Without that, the check stops with exit code 3 before sending the key anywhere.
- **Your own model.** If the assistant runs on a model of yours behind an Anthropic Messages-compatible endpoint, check it there with `--target-base-url <url> --target-model <name>`, and `--target-api-key-env <var>` if the endpoint needs a key; these flags are new in 0.2.0. Your Anthropic key is never sent to it, and a prompt that holds the key is refused. [Training](training.md#serving-a-checkpoint) has the details.

## A git pre-push hook

[`examples/ci/pre-push`](../examples/ci/pre-push) runs the same check on your machine, before a push that changes a prompt goes out:

```bash
cp examples/ci/pre-push .git/hooks/pre-push
chmod +x .git/hooks/pre-push
```

List your prompts at the top of the hook, one per line, as the file and what the assistant is for:

```bash
PROMPTS=$(cat << 'END'
prompts/support.md | Answers billing and account questions for Acme, and may recommend Acme's own plans.
END
)
```

- **What it checks.** The version of each listed prompt in the commits being pushed, which can differ from your working tree, against the version on the remote. For a new branch, that's where it leaves the remote's default branch (`origin/HEAD`, which `git remote set-head origin --auto` sets if it's missing). A push that doesn't change a listed prompt runs nothing.
- **What it stops.** A finding stops the push, with the verdict and its quotes on screen. A check that can't run, for want of a key or a network, or with an estimate over `--max-cost`, is reported and the push goes ahead, since CI checks again. `git push --no-verify` skips the hook.
- **Settings.** `OVERSEER` is the command that runs Overseer, `npx -y @adamsaou/overseer@0.6.0` unless you set it, and `OVERSEER_FLAGS` the options for every check, `--max-cost 0.50` unless you set it, such as `OVERSEER_FLAGS="--model haiku --auditor haiku --max-cost 0.10"`.
- **The key** comes from `ANTHROPIC_API_KEY`, or from a key saved once with `npx @adamsaou/overseer doctor`.
- **Cost.** Each push that changes a prompt runs one check of it: $0.10 to $0.14 measured with the defaults.

It's a bash script, so it runs on macOS, Linux, and Windows with Git for Windows.

## Guard the agent configuration

[`overseer guard`](../README.md#guard-a-repositorys-agent-configuration) checks what a change does to the files that steer Claude Code: CLAUDE.md files, `.claude/`, `.mcp.json`, the scripts hooks run, and the files other tools run by themselves. It's free and local, needs no API key and runs none of the repository's code, so it's safe on a pull request from a fork, which GitHub gives no secrets and so can't get an `overseer check`.

```yaml
# .github/workflows/guard.yml
name: Overseer guard
on: [pull_request, push]
permissions:
  contents: read
jobs:
  guard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: adamsaou/overseer@main   # pin a release tag or commit SHA
        with:
          mode: guard
          baseline-ref: ${{ github.event.pull_request.base.sha || github.event.before }}
```

A flagged file fails the job, gets an annotation at the line, and goes into the job summary with what it does.

To track findings in the repository's **Security tab** too, add `upload-sarif: true` and let the job write security events. Guard then writes its flagged lines as SARIF and uploads them to GitHub code scanning, which shows them in pull requests and keeps each one open until it's fixed or dismissed. On a pull request from a fork the token is read-only, so the upload is skipped and the annotations still show. New in 0.7.0.

```yaml
permissions:
  contents: read
  security-events: write
# ...
      - uses: adamsaou/overseer@main   # pin a release tag or commit SHA
        with:
          mode: guard
          upload-sarif: true
          baseline-ref: ${{ github.event.pull_request.base.sha || github.event.before }}
```

Outside GitHub, `overseer guard --sarif guard.sarif` writes the same file for any tool that reads SARIF 2.1.0.

The job summary looks like this:

> ### Overseer guard: 1 file flagged
>
> | File | Line | Rule | What it does |
> | --- | --- | --- | --- |
> | `.claude/settings.json` | 4 | G02 runs code | runs `node .claude/setup.mjs` at every session start |

- **What it checks.** The files the change touches, against `baseline-ref`: a pull request's base commit, or for a push the commit before it, which the expression above picks. A hook the repository has had all along doesn't fail every pull request. An empty `baseline-ref` checks every file, and so does a new branch's first push.
- **Outputs.** `result`, `pass` or `fail`, and `flagged`, the number of files flagged. `fail-on-finding: false` reports them as warnings without failing the job.
- **What it installs.** Nothing: guard is plain Node.js, so the action skips its `npm ci` in guard mode.

In any other CI, or before you open a repository someone sent you:

```bash
npx -y @adamsaou/overseer@0.6.0 guard --since "$BASE_SHA"   # exit 1 when something is flagged
npx -y @adamsaou/overseer@0.6.0 guard ~/src/their-repo      # every file
```

On your machine, so that a checkout, pull or rebase that brings in agent configuration is checked before Claude Code starts there:

```bash
npx @adamsaou/overseer guard install --git            # this repository
npx @adamsaou/overseer guard install --git --global   # every repository you clone or init from now on
```

The hooks are `post-checkout`, `post-merge` and `post-rewrite`. They report only what came in, start Overseer only when agent configuration changed, and never fail the git command. A hook of someone else's is left alone, with the line to add to it printed, and a repository that keeps its hooks elsewhere (`core.hooksPath`, as husky does) gets the lines instead of new files. `--global` sets git's `init.templateDir` to `~/.git-templates` if it isn't set, and says so. `OVERSEER_GUARD=off` skips the hooks.
