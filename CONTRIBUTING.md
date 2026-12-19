# Contributing to Theia Code

Theia Code (the `theia-code` project) is a fork of opencode. Upstream changes arrive on `upstream`; fork work happens on `main`. Before starting, read:

- [docs/README.md](docs/README.md) — fork policy, current feature inventory, and scope
- [AGENTS.md](AGENTS.md) — implementation, style, and verification rules

## Choose work

Prefer the current scope and non-goals in `docs/README.md`; design history and completed plans live in `docs/archive/`. New product ideas should be written up as a short proposal in `docs/` before implementation, so the scope and the affected packages are clear.

Upstream-compatible fixes (bugs, performance, environment issues) are always welcome. Keep the diff small so it can be synced or upstreamed later.

## Workflow

1. Branch from `main`, not `upstream`.
2. Use a short hyphenated name with at most three words, without type prefixes: `code-index`, `budget-guardrails`, `session-search`.
3. Commit with conventional messages: `feat(core): ...`, `fix(tui): ...`, `docs: ...`, `refactor(server): ...`, `test(plugin): ...`.
4. Run the checks that cover the packages you touched.
5. Open the PR against `main`.

```bash
git switch main
git switch -c code-index
```

## Checks

From the repository root:

```bash
bun run check
```

During iteration, run the package-level commands instead of the full suite:

```bash
cd packages/core
bun typecheck
bun run test:fast
```

`test:fast` runs test files in parallel with Bun's `--parallel=4 --no-isolate` (roughly 2–3x faster locally), and `test:affected` from the repository root uses the same runner parallelism. CI runs affected tests with `bun turbo test --affected --concurrency=2 -- --parallel=2 --no-isolate` (turbo concurrency 2, two test workers per package). Use `bun test --changed` inside a package to run only the tests affected by edited files, or `bun run test:affected` from the repository root for affected packages. The root `test` script intentionally exits 1; run tests from the package directory.

Tests must run from the package directory. Running `bun test` from the repository root is blocked on purpose.

- After changing the public Protocol or Server `HttpApi`, run `bun run generate` from `packages/client` and commit the generated files.
- Do not edit generated client files by hand.
- When `bun check` and `bun run typecheck:tsc` disagree, the official TypeScript compiler is the source of truth.
- No Changesets. This repository follows its own release workflow.

## Fork rules

- Keep the `@opencode/*` package namespace. Renaming packages breaks upstream merges; revisit only when the fork stops tracking upstream.
- Keep the dependency direction: `Schema` → `Core` / `Protocol` → `Server`. `Client` may depend on `Schema` and `Protocol`, never `Core` or `Server`.
- New behavior starts experimental: `experimental.*` config, `/api/experimental/...` routes, `experimental.<group>.<method>` identifiers, and `experimental.*` plugin hooks.
- Keep durable session events minimal; derive state in projections instead of repeating it.
- Use Bun APIs where possible and avoid `any`, `try`/`catch` for control flow, and speculative abstractions.
- Read the relevant skill in `.opencode/skills` before writing tests (`unit-tests`, `tui-tests`).

## Syncing upstream

Never commit fork work to `upstream`. From a clean `main`, run the sync helper:

```bash
bun run sync:upstream --tag v2.6.3   # a stable release
bun run sync:upstream                # upstream/dev
```

It fast-forwards the local mirror, merges through an `upstream-sync` branch, and stops on conflicts. Resolve them by keeping fork features on top of the upstream structure, then run `bun run sync:upstream --continue`. See [docs/development/upstream-sync.md](docs/development/upstream-sync.md) for all options. If a conflict is ambiguous, stop and document the decision in the pull request or `docs/`.

## Documentation

User-facing behavior changes need a matching note in `docs/`:

- design or scope change → `docs/README.md` or a new note in `docs/`
- workflow or tooling change → `docs/development/development.md`

Write in the style of the surrounding document. Fork policy and operations notes use Japanese; feature reference docs use English. Code, identifiers, and commands stay in English.
