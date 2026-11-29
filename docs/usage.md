# Usage and configuration

## Commands

| Command | Behavior |
|---------|----------|
| `npm run start` | Runs the compiled scanner in `dist/`. Build first with `npm run build` if you have a fresh checkout or have changed the source. |
| `npm run check` | Builds the scanner and runs it. |
| `npm test` | Builds the scanner and runs the local test suite. |

Both scan commands can create issues. With automatic closure enabled, they can
also comment on and close recovered CI alerts. The scanner accepts no command-line
options and has no dry-run mode. See the [getting started guide](getting-started.md)
for a first scan.

## Environment and workflow settings

| Setting | Where to set it | Behavior |
|---------|-----------------|----------|
| `GH_TOKEN` | Local process environment | Required GitHub token. The scanner exits with status 1 if the token is unset or empty. |
| `OSS_GITHUB_TOKEN` | GitHub Actions repository secret | The weekly workflow passes this value to the scanner as `GH_TOKEN`. |
| `AUTO_CLOSE_CI_ALERTS` | Local process environment or GitHub Actions repository variable | Enables automatic closure only when set to the exact string `true`. The default is off. |

The scanner reads the process environment and does not load `.env` files. See
[token setup](../README.md#setup) for permissions and
[closing recovered CI alerts](../README.md#closing-recovered-ci-alerts) for the
conditions an alert must meet before closure.

## Scan targets

Edit these constants in [src/types.ts](../src/types.ts) to change the targets,
then rebuild before running the scanner:

| Constant | Default | Behavior |
|----------|---------|----------|
| `ORGS` | `unhappychoice`, `irasutoya-tools`, `bitflyer-tools`, `circleci-tools` | GitHub accounts whose public, non-archived, non-fork repositories are scanned. |
| `ISSUE_REPO` | `unhappychoice/oss-issue-opener` | Repository that receives all notifications. |

The scanner has no runtime configuration file. It detects ecosystems from root
manifests automatically. See [Supported Languages](../README.md#supported-languages)
for the recognized manifests.
