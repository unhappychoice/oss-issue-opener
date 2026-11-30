# Contributing

## Development setup

Requires Node.js >= 26. Use the Node.js 26 LTS version specified in `.node-version`
to match the test and weekly workflows.

```bash
npm install
```

## Running checks

```bash
npm run lint    # lint source and tests with Biome
npm run format:check # check JSON and GitHub YAML configuration formatting with Biome
npm run build   # compile TypeScript (tsc)
npm test        # build, then run the test suite (node --test)
npm run test:coverage # build and test with coverage (requires Node.js >= 26)
```

The build enables TypeScript strict mode, exact optional property types, and checks
for unreachable code, unused labels, missing return paths, switch fallthrough,
unused locals, and unused parameters.
It also type-checks dependency declaration files.
These checks also run in CI because the coverage command builds first.

The pull request and `main` branch CI job runs `npm run lint`, `npm run format:check`, and `npm run test:coverage` on Node.js 26.
To apply formatting, run `npm run format:check -- --write`.
Biome checks the source and tests for correctness issues and fails on warnings.
CI also lints the GitHub Actions workflows. To check them locally, install
[actionlint 1.7.12](https://github.com/rhysd/actionlint/releases/tag/v1.7.12) and
run `actionlint` from the repository root.
Node's built-in coverage report appears in the job log and covers executed compiled
production modules under `dist/`, excluding tests and dependencies. The suite fails
below 97% line, 95% branch, or 99% function coverage across those modules. Run the
same command locally before changing these thresholds.

To run the scanner itself against real repositories:

```bash
GH_TOKEN=your_token npm run start
```

The [weekly workflow](.github/workflows/weekly.yml) runs `npm test` followed by
`npm run start`. For a local build and scan in one step, use `npm run check`.

## Opening a pull request

1. Fork the repository and create a branch for your change.
2. Make your change, keeping it focused and adding or updating tests under `test/` for any
   behavior change.
3. Run `npm run lint`, `npm run format:check`, and `npm test` locally.
4. Open a pull request against `main`. The `Test` workflow (`.github/workflows/test.yml`) runs
   `npm run lint`, `npm run format:check`, and `npm run test:coverage` on every pull request and must pass before merging.
