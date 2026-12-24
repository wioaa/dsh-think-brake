# Contributing

## Issue first

Every bug fix starts with a reproducible GitHub issue. Search existing issues first; otherwise open the bug report form with:

- Think Brake version, DSH version and operating system;
- detector settings changed from defaults;
- expected and actual behavior;
- minimal reproduction or the smallest redacted `events.jsonl` excerpt around the failure.

For a false positive, include which runtime channel produced the output (hidden reasoning or visible response) and whether it was a normal coding answer, template, or intentional repetition. For a missed brake, include the recovery mode (`auto`, `remind`, `off`) and relevant log events. Remove credentials, prompts, proprietary output and personal data before posting; logs intentionally omit raw model text, but event metadata still deserves review.

## Pull requests

Create a branch from `main` named `fix/<issue>-<slug>` or `feat/<slug>`. Keep one logical change per pull request. Link every bug it resolves with `Fixes #<number>` or `Closes #<number>` and fill in the pull request template.

Before pushing:

```powershell
npm test
git diff --check
git status --short
```

Tests use only Node's built-in runner and no network or real model calls. Add regressions for both the failure and the nearest behavior that must remain allowed. A PR changing a detector threshold, guard, recovery transition, or log schema should explain the compatibility and observability impact in its description.

## Logging and privacy

Structured events are observability data, not an audit system. Keep new event fields to bounded metadata: no raw reasoning/output, prompts, tool arguments, environment dumps or credentials. Add new sensitive names to the logger's redaction tests when needed. Logging failures must stay fail-open and must never throw into a model turn.

## Review and release

A change is ready when the full suite passes, the PR states its verification evidence, and review comments are resolved. Maintainers update `package.json`, the README verification section and release notes for user-visible releases. Do not commit generated logs, metrics, installed bundles or local credentials.
