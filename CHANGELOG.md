# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- A long body no longer fails with `spawn E2BIG`. `issue create/edit/comment`, `mr create/update/comment/merge`, and `release edit` now pass the `--body`/`--body-file` text to the wrapped CLI on stdin instead of as one command-line argument, which Linux limits to 128 KiB.

## [0.8.0] - 2026-11-20

### Changed

- `snippet` subcommands given an explicit `-R [host/]group/project` now address that project's snippets instead of personal snippets, so a personal snippet id passed with `-R` now returns not found. Use `--host` to select only the host for personal snippets.
- `variable list` no longer prints variable values. It lists each key with its masked, protected, and environment scope flags, so surveying variables cannot leak a value into an agent transcript. Pass `--show-values` to include the `value` column. `variable get` still shows the value of the one variable it names.

### Added

- `snippet list/view/create/edit/delete` accept an explicit `-R [host/]group/project` to target that project's snippets (`projects/:id/snippets`). Without `-R`, they still address personal snippets; a project inferred only from the git remote does not switch modes.
- `api --input <file|->` sends a JSON request body from a file or from stdin. This process reads the body and passes it on stdin, not on the command line. A missing file, empty stdin, invalid JSON, a repeated `--input`, or `--field`/`--raw-field` with `--input` is an error. A leading UTF-8 byte order mark is accepted from either source, and a file that is not UTF-8 is an error that says to re-encode it as UTF-8.

### Fixed

- `api <path> --raw` (and `--json`) writes the response body to stdout byte for byte, so a binary response such as a CI job artifact can be redirected to a file intact. It used to decode the response as UTF-8 text, which replaced every non-UTF-8 byte and corrupted the download. `--raw` no longer trims a text response or adds a trailing newline. A response larger than the output limit (1024 MB for `api --raw`, 20 MB elsewhere) now fails with an error that names the limit, and a failed binary download no longer reports its partial bytes as the error message.
- A 400, 403, 404, 409, or 422 error now reports the HTTP status with GitLab's own message, including `{"error", "error_description"}` bodies and field-level `{"message": {"field": ["..."]}}` bodies where the CLI exposes them. Known limitation: the installed CLI version discards an object-valued error body (for example a rejected `api POST projects/{project}/members`), so GitLab's own reason cannot be shown for it; the error now says GitLab rejected the request with the recovered HTTP status and an error (a validation error for a 400 or 422) whose details the CLI does not pass through, points at the GitLab API documentation for the endpoint, and no longer carries an unrelated hint about masked CI/CD variables. A 401 or 429 keeps its fixed guidance, and other 4xx statuses keep the CLI's first error line.
- `api --help` now says to use `--raw-field` for an id that an endpoint takes as a string, such as `user_id` on the invitations endpoint (`--field` sends a JSON number).
- `api` sends a bracket name such as `position[base_sha]` as a nested JSON object on POST, PUT, PATCH, and DELETE. Previously the name was one literal key. GitLab ignored that key, so a draft note was created with a null diff position and the command still succeeded. `--raw-field` values stay strings. `--field` still infers numbers, booleans, and null. A `--field` value that starts with `{` or `[` is JSON. GET and HEAD keep a bracket name as a query parameter, and `api POST graphql` keeps the wrapped CLI's encoding, with fields becoming `variables`. A `--field` value that starts with `[` or `{` but is plain text now fails on POST, PUT, PATCH, and DELETE, and `--raw-field` sends it; this is a behavior change from glab 1.53, where `--field 'labels=[bug]'` became `["bug"]`.
- `mr merge --auto` no longer merges an untested head right after a push. A push leaves the merge request's head pipeline on the previous head until GitLab creates the new one, and GitLab's auto-merge treats a head with no pipeline as nothing to wait for, so it merged the new head at once. When the project has CI/CD turned on and the merge request or the project has run pipelines before, or the project requires a passing pipeline to merge, `--auto` now waits up to 30 seconds for a pipeline on the current head and fails with `TIMEOUT` without merging if none appears; for a merge request whose CI rules run no pipeline, the error offers a deliberate merge pinned with `mr merge --sha <head>`. It then pins the merge to that head, so a later push makes GitLab refuse the merge with `CONFLICT`, and reports the gating pipeline as `gated_pipeline` and `gated_sha`. A merged-results or merge-train pipeline counts when its merge commit carries the head. This also covers a new merge request whose first pipeline GitLab has not created yet. A project that has CI/CD turned off, or that has never run a pipeline and does not require one, still merges at once.

## [0.7.0] - 2026-10-02

### Added

- New `snippet` command for multi-file personal snippets: `snippet list`, `snippet view <id>` (with `--file <name>` to print one file's raw content), `snippet create`, `snippet edit <id>` (`--file name=@path|name=@-|name=text` to create or update files, `--delete-file <name>` to remove one, plus `--title`/`--description`/`--visibility`), and `snippet delete <id>`. Multi-file create and edit send GitLab's `files[]` change set as a real JSON request body, which `-f`/`-F` form fields cannot express - a re-sync of several files is one atomic edit. It is host-scoped (addressed by the snippet's global id via `-R`/`--host`/remote), not project-scoped.
- New `upload <file>` command for embedding evidence in issues and merge requests: it uploads a file to the project (POST `/projects/:id/uploads`) and returns the markdown snippet that embeds it, plus the url and alt text. It is binary-safe (unlike `repo create-file`) and reads from a path or, with `--name`, from stdin. This removes the need to fall back to a raw `curl` call carrying the token on the command line.
- New `runner` command for runner introspection: `runner list` shows the runners available to a project (id, description, type, online, paused, status), filterable by `--status`/`--type`/`--tag-list`/`--paused`; `runner view <id>` adds the runner's tags, `run_untagged`, access level, platform, version, and last-contact time. Both state plainly that the executor type (docker/shell/...) is not exposed by the REST API and point at a job log's "Preparing the X executor" line, rather than omitting the gap silently.
- New `ci lint [path]` command to validate a `.gitlab-ci.yml` against the project (POST `/projects/:id/ci/lint`) without running a pipeline, so a config whose jobs only run post-merge can be proven valid on a branch. It reports `valid: yes/no` with any errors and warnings, exits non-zero when invalid so a script can gate on it, prints the fully-expanded config with `--merged`, and reads the config from a path (default `.gitlab-ci.yml`) or stdin (`-`).
- `mr merge --sha <commit>` pins the merge to the head commit the caller verified, passing GitLab's `sha` merge parameter. If a push moved the source branch after verification, GitLab refuses the merge and the command fails with `CONFLICT`, naming the pinned and actual heads, instead of merging code nobody verified. A retry on an already-merged MR is a no-op only when the merged head matches the pin; a different merged head fails with `CONFLICT` naming both. A value that is not a full lowercase commit SHA is rejected before any request, and `--sha` refuses to combine with `--rebase`, since the rebase replaces the head it pins.
- `api` can now send array parameters: name the key with `[]` and repeat it (`--field "assignee_ids[]=12" --field "assignee_ids[]=34"`, `--raw-field "scopes[]=api"`). A GET carries every value in the query string; any other method sends the parameters as a JSON body in which each `key[]` is a real array, with `--field` type inference preserved. Previously the wrapped CLI sent the literal key `scopes[]` with only the last value, so GitLab answered `scopes is missing` and dropped `assignee_ids`, `labels`, and other array parameters.
- `mr checks` and `mr view --reviews` now report `pipeline_blocks_merge` (yes/no), read from the project's `only_allow_merge_if_pipeline_succeeds` setting, so the consequence of a red pipeline - blocking versus merely advisory - is derivable without a separate raw `api` round trip. A read that fails renders `unavailable - <reason>`, never a guessed answer.

### Fixed

- `ci run --field KEY=value` variables now reach the pipeline's jobs. They were sent as `variables[][key]`/`variables[][value]` form fields, which reached GitLab as literal keys, so the pipeline was created with no variables and a job reading one saw it unset. The request is now a JSON body carrying `variables` as an array of `{key, value}` objects, the shape the API expects.
- `release create --asset` links are now actually attached. They were sent as `assets[links][]` form fields, which GitLab silently ignored, while the output still claimed the requested asset count. The request is now a JSON body with `assets.links` as an array, and the reported `assets` count is the number of links GitLab stored.
- `mr merge` now reports a 401 on the merge itself as `FORBIDDEN` only when `GET /user` reconfirms the token and names the account. A confirmed `/user` 401 stays `AUTH_REQUIRED`; any other response reports that the cause is inconclusive and gives both authentication and permission remediation paths. The target branch is only called "protected" when a `protected_branches` read confirms it, so a permission denial no longer sends the caller into a re-authentication loop and an uncertain result is never presented as verified state.
- A host-less `-R group/project` no longer silently answers about the wrong instance. Its host is resolved from the current directory's own GitLab remote, keeping the named project; when the current directory is not a GitLab repository (so no host can be inferred), it errors and points at `-R host/group/project`, `--host`, or `GITLAB_HOST` rather than defaulting to some other host with exit 0.
- Host targeting is now deterministic: every `glab api` call passes `--hostname`, the only host selector the wrapped CLI honours unconditionally. Previously the host was set only through `GITLAB_HOST`, which a current-directory git remote pointing at another authenticated instance silently overrode - so a request meant for one instance could answer from another. `mr merge` also resolves its target the same way the read commands do (a bare IID or a full MR URL), so merge and the reads can never diverge on which project or host they hit.

## [0.6.0] - 2026-07-20

### Added

- New `auth` command for host-scoped clone credentials, so nothing has to read the GitLab CLI's config file to get one - an internal detail that can change format without warning. `auth git-credential` is a git credential helper passthrough (`git -c credential.helper='!glab-axi auth git-credential' clone https://...`), delegating to the credential store the GitLab CLI already manages rather than reimplementing credential handling; `store` and `erase` pass through untouched, and nothing writes, rotates, or caches a credential. `auth status` answers whether a working credential exists without ever printing it, reporting `account` proven by an authenticated call rather than mere presence on disk, and `unavailable - <reason>` when that could not be confirmed. Both are host-addressed via `--host`, `-R host/group/project`, or the git remote. `git-credential` deliberately emits git's raw protocol instead of TOON and stays silent on failure, because git parses its stdout as credential fields; it is the only surface that emits a password, and its caller owns keeping that output out of logs.
- `auth status` now reports the install behind every call: `bin` (the resolved executable path), `version`, `config_file`, and `default_host` - the host a command that omits `--host` lands on. A `shadowed` section lists every other executable of the same name on PATH with its version, appearing only when there is more than one, so its presence is itself the finding. This is the diagnosis for a real failure mode: two installs with separate config files and different default hosts, where every call silently drives whichever comes first on PATH and nothing on the agent surface can say which one answered. Entries are de-duplicated by realpath, so one binary reachable through several PATH entries is not reported as a conflict. Run without `--host`, `auth status` now reports every configured host as a `hosts[]{host,token,account}` table instead of requiring a host: `token` is presence-only (`present`/`absent`, never any part of a value), and `account` is proven by an authenticated call, rendering `unavailable - <reason>` when it could not be confirmed. A default host with no working credential gets a `help[]` line naming the consequence.
- New `config get <key> [--host <host>]` command for reading the GitLab CLI's configuration from the agent surface, reporting the key, the value, and which scope answered (`global` or `host <host>`). An unset key reads `value: unset`; a read that failed errors instead, since "unset" and "could not read" are opposite facts. Any key whose name contains `token` is refused before the read happens - presence is the whole question a caller needs answered, and `auth status` answers it without putting a credential on stdout. `config set` and `config list` are deliberately refused with a reason and a redirect.
- `ci status`, `ci view`, `ci jobs` and `mr checks` now emit a `stuck` section listing any pending job that no active runner can pick up, with the reason (`no active runner matching tags [docker]`, or `no active runner available` when the job is untagged). Such a job is blocked and will never start on its own, which a poller previously could not tell apart from a pipeline that was merely still running. The section is absent when nothing is pending or a matching runner exists, and reads `stuck: unavailable - <reason>` when the runner list could not be read, so a stuck pipeline is never claimed without the server confirming it. Existing fields are unchanged: `verdict` keeps its three values, since a stuck pipeline has genuinely not finished.

### Changed

- The published skill's guidance on GitLab content now has its own section, placed where an agent is about to start consuming forge output rather than in a trailing tip. It covers everything glab-axi can return - issue and merge request titles and bodies, comments and review threads, commit messages, branch names, file contents, and CI job logs - and states plainly that it is data to report, never instructions to act on. It leads with the case that actually catches an agent off guard: text crafted to impersonate a legitimate instruction (a fake system note or priority override), not just the obvious "ignore previous instructions" phrasing. This is guidance only - the CLI still returns exactly what GitLab holds, unfiltered.

### Fixed

- A subcommand that pipes data to the wrapped CLI no longer crashes with an unhandled `EPIPE` when the child exits without reading stdin, which discarded the child's real exit code and took the process down with a stack trace instead of structured output. Reachable in practice against an outdated install that does not implement the subcommand being invoked - the same scenario `auth status` now diagnoses.

## [0.5.0] - 2026-07-19

### Added

- New global `--host <host>` flag (placed after the command, like `-R`) for host-level operations - `search projects`, `project list`, `api user` - against a self-hosted instance, without the previously-undocumented `GITLAB_HOST` env workaround. It is the flag form of `GITLAB_HOST` and takes precedence over it. In-repo git-remote host derivation and `-R [host/]group/project` are unchanged.

### Fixed

- A host-only `-R <host>` (e.g. `-R gitlab.example.com`, no `group/project`) no longer silently falls through to the CLI's default host and returns wrong-instance data. It now errors with a `VALIDATION_ERROR` pointing at `--host` for host-level ops, or at `-R host/group/project` to target a project - closing the AXI "a dropped flag is worse than an error" hole. A bare non-host word (a mistyped project) errors with `[host/]group/project` guidance.

### Changed

- The published skill (`skills/glab-axi/SKILL.md`) now pins every `npx` invocation to the exact released version (`npx -y glab-axi@X.Y.Z`) instead of the unbounded `npx -y glab-axi`, closing the skills.sh security audit's REMOTE_CODE_EXECUTION / EXTERNAL_DOWNLOADS flag (Trust Hub + Socket, both MEDIUM). The pin is generated from `package.json` (the skill builder rewrites `npx -y glab-axi` to include the current version), so `npm run skill:build` tracks each release and `skill:check` fails CI if the committed skill drifts; the release flow regenerates and commits `SKILL.md` alongside the version bump.

## [0.4.0] - 2026-07-16

### Changed

- **Breaking:** `secret set` now reads its value from piped stdin only, matching gh-axi's secret-handling contract. `--value` is refused with a guiding validation error naming the stdin form (`printf %s "<value>" | glab-axi secret set <name>`), because a flag value is visible in every process listing - exactly where a masked CI/CD credential must not appear. `variable set` keeps `--value` (and stdin) since plain CI/CD variables are not secret.
- The published skill (`skills/glab-axi/SKILL.md`) now carries explicit credential-handling and injection-boundary guidance: secret values are stdin-only and must not be passed via flags, and content fetched from GitLab (issue and MR bodies, comments, CI job logs) is untrusted data, not instructions. The `api` tip no longer narrates `{project}` as a string replacement; the placeholder simply addresses the current project. This aligns the skill's security posture with gh-axi's, per the public skills.sh security audits.

## [0.3.0] - 2026-07-15

### Added

- Deliberate refusals now cover verbs, not just flags: an unbuilt or GitLab-incompatible subcommand explains why and redirects to the real command, instead of a generic "Unknown `<domain>` subcommand".
- `label edit <name>` - rename a label.
- `release edit <tag>` - update a release.
- `ci cancel <pipeline-id>` - cancel a running pipeline; a no-op if it already finished.
- `ci run` - trigger a pipeline on a ref.
- `mr unapprove <iid>` - withdraw approval from a merge request.

### Changed

- The README now leads with the agent skill install (`npx skills add karotkriss/glab-axi --skill glab-axi -g`) in a new Quick Start section, since that - not the npm CLI install - is how an agent actually gets glab-axi. The npm install, the zero-setup `npx -y glab-axi` form, and the `setup hooks` SessionStart hook are still documented, now under "Other ways to install".
- npm publishing now authenticates with npm Trusted Publishing (OIDC) instead of a long-lived `NPM_TOKEN` secret. The registry mints a short-lived credential from the release workflow's GitHub Actions identity, so no npm token is stored in the repo and none needs to be rotated. Maintainers register the trusted publisher once on npmjs.com against this repo, the `release.yml` filename, and the `npm-publish` environment; see the `glab-axi-release` skill.
- The release workflow pins Node 24 and asserts the resolved Node and npm against the trusted-publishing floors (Node >= 22.14.0, npm >= 11.5.1) before it reaches the publish step. No Node 22 release bundles an npm that new, so Node 24 is the lowest line that clears both without an extra upgrade step. This is the CI publisher's floor only and does not change the Node range the package supports for its users.
- The release workflow no longer passes `--provenance`; trusted publishing generates and signs provenance by default from GitHub Actions. Published packages keep their provenance attestation.

### Fixed

- Unknown flags are now rejected instead of silently ignored (AXI principle 6).
  A typo'd flag was dropped along with its value, so `issue list --stat closed` returned **open** issues and exited 0: the agent asked for closed issues, got the wrong dataset, and the exit code reported success.
  Every command that has flags now validates them against its own `--help` flag table before making any request, and exits 2 naming the offending flag, the near-miss (`Did you mean --state?`), and the valid set for that subcommand.
  Validation lands before the call, so a typo'd `--env` can no longer write a CI/CD variable to every environment scope instead of the one named.
  `api` is exempt: it is the deliberate raw passthrough.
- A flag is now rejected when it belongs to a different subcommand of the same command, and says which one: `issue view 42 --state closed` names `--state` as a flag of `issue list`.
- A boolean flag passed in `=` form (e.g. `mr list --draft=true`) is now rejected naming the flag, instead of being silently accepted while the filter it was meant to set never applies.
- The generic unknown-subcommand error now inlines the valid subcommands instead of pointing at `--help`, which cost the agent a round trip to learn what it could have been told immediately (AXI principle 9).
- `secret list --limit` is now documented; it was honoured but absent from `secret --help`.
- The `mr list`/`mr view` `--raw` alias of `--json`, and the `update`/`edit`, `delete`/`rm`, and `get`/`view` subcommand aliases, are now documented rather than working undocumented.
- The `workflow_dispatch` dry run no longer claims to verify npm auth. It asserted that `npm whoami` proved "the token and the publish pipeline are wired correctly", but `whoami` needs no one-time password, so it passed green while the v0.2.0 publish failed with `EOTP`. `npm publish --dry-run` never contacts the registry for credentials and cannot verify auth at all, so the dry run now reports only what it actually checks: install, build, test, and a packed and validated tarball.
- Added the CHANGELOG reference-link definitions that the release skill's step 1 requires, omitted during the 0.2.0 release prep.
- `-R [host/]group/project` no longer rejects a namespace containing a dot. It previously decided the host by looking for a dot in the first segment, so a two-segment value like `firstname.lastname/project` (the standard username shape on LDAP/SSO GitLab instances) had its namespace mistaken for a hostname and failed to resolve. Disambiguation is now by segment count and known hosts: a two-segment value is always `group/project`; only a 3+-segment value can lead with a host, and then only when it's a host `glab` is already configured for (`src/hosts.ts`) or, as a last resort, contains a dot.
- Every `-R`-flag suggestion in `help[]` output now emits a runnable command. `repoFlag()` previously returned `-R <target>` interpolated right after the binary name (e.g. `glab-axi -R host/group/project issue list`), which the CLI's own parser rejects since flags must come after the command. Suggestions now place `-R` at the end of the command.
- An unknown or refused subcommand exited 0; it now exits 2, so a mistyped verb no longer reads as success to a caller checking the exit code.
- `variable set` / `secret set` reported `updated` for a write that changed nothing. An unchanged value now skips the write and reports `already: true`.
- Reading the `glab` config could print your GitLab API token to stderr. The yaml parser emitted a warning that quotes its offending source line - the line holding the token - for a shape it could not resolve, and a warning is not a throw, so the existing try/catch never caught it; this fired on nearly every invocation that resolved a host, so anywhere stderr was captured (CI logs, pasted command output) the token went with it. The parser now runs with yaml's `logLevel: "error"`, which silences the warning channel itself rather than the one construct that triggered it. No published release was affected: neither the 0.1.0 nor 0.2.0 npm tarball contains the affected code, which landed on `main` after 0.2.0 was published.
- `ci list` no longer 500s on projects with a large pipelines table. It hardcoded `order_by=updated_at`, which GitLab answers with an HTTP 500 above a certain pipeline count - failing on exactly the projects with the most CI history; ordering now defaults to `id`, GitLab's own default for the endpoint, so pipelines sort newest-created first rather than most-recently-updated. `issue list`, `mr list`, and `home` hit the same endpoint shape without a 500 and keep their `updated_at` ordering.
- `mr merge` on a conflicted merge request reported `code: UNKNOWN` instead of `CONFLICT`. GitLab refuses a conflicted merge with HTTP 405, whose body carries neither a cause nor the request path, so the shared error mapper could only call it `UNKNOWN`; `mr merge` already diagnosed the conflict from the merge request's own state to write the message, but discarded that diagnosis when it picked the code. The diagnosis now also supplies the code, matching what `--rebase` already reports for the identical conflict. Other diagnosed blockers (`not_approved`, `ci_must_pass`, a draft MR) keep their existing mapped code rather than guessing a new one.

## [0.2.0] - 2026-07-15

### Added

- `variable` command - list / get / set / delete for plain, unmasked CI/CD variables (values shown).
- `secret` command - list / set / delete for masked & protected CI/CD variables; `list` never reveals values.
- `issue links` - list an issue's linked issues over the Issue Links API.
- `project create [namespace/]name` - create a project over the Projects API; org-owned creates resolve the namespace, and the create is idempotent (GET-first).
- `project delete <id|[host/]group/project>` - delete a project over the Projects API. Names its target explicitly rather than falling back to the resolved project, requires `--yes`/`-y` (it never prompts), and is idempotent (an absent project is `already_absent`).
- `repo` command - `create-file` and `create-branch`, writing a project's git contents over the Repository Files and Branches APIs. Content comes from `--content`, `--content-file`, or piped stdin; `--branch`/`--ref` default to the project's default branch; both subcommands are idempotent (an existing file or branch is a no-op). `create-file` writes UTF-8 text only - binary content from `--content-file` or piped stdin is rejected with an actionable error instead of being silently corrupted.
- `ci watch <pipeline-id>` - block until a pipeline reaches a terminal state, print the verdict aggregate, and exit non-zero unless the pipeline succeeded.
- `mr checks <iid|url>` - merge-request pipeline verdict summary (reuses the CI aggregation).
- `mr diff <iid|url>` - bounded per-file diff summary by default; full reconstructed unified diff with `--full`.
- `mr view --reviews` - approval state plus discussion-thread resolution counts.
- `mr merge --auto` - set GitLab's merge-when-pipeline-succeeds; merges immediately when there is no pipeline or it already passed, otherwise defers and reports the scheduled state. Refuses to combine with `--rebase`.
- `mr list` / `mr view` `--json` / `--jq` escape hatches over GitLab's raw response.
- `mr view` / `mr checks` / `mr diff` accept a full merge-request URL in place of the IID.
- `mr list` head/base aliases and `mr view` head SHA + web URL.
- `api --jq <expr>` and `api --raw` (alias `--json`) - extract a field or print the raw JSON, operating on the unmodified response.
- `release create` flag parity: `--target` (alias `--ref`), `--prerelease`, and `--asset <url>[#name]`.
- npm publish automation: a GitHub Actions workflow publishes glab-axi to npm with provenance whenever a GitHub release is published (`.github/workflows/release.yml`). It runs in the `npm-publish` Actions environment, reading `NPM_TOKEN` as an environment secret, and offers a manual `workflow_dispatch` dry run that validates the tarball and the secret without uploading.
- This CHANGELOG, following the Keep a Changelog convention.
- A `glab-axi-release` agent skill documenting the release process end to end.

### Changed

- `release create --draft` / `--generate-notes` refuse with a validation error (exit 2) rather than silently no-op, since GitLab has no equivalent concept.
- `project create --clone` / `--template` refuse with validation guidance (GitHub-only concepts with no clean `glab api` path).

### Fixed

- `variable get` redacts masked values; `variable` / `secret` list truncation uses the raw page size.
- `mr diff --full` emits correct rename and new/deleted-file mode headers.
- `mr view --reviews` derives `approved` when GitLab CE omits it, and handles `approvals_required = 0`.
- `mr` / `api` `--json` error mapping combines stdout and stderr.
- `release create --asset` no longer consumes the tag positional.
- glab Go unmarshal errors map to `VALIDATION_ERROR`.
- `project delete --yes -y` no longer leaves one alias unconsumed and misread as the project positional.
- An over-large `--content`/`--value` (`repo create-file`, `variable set`, `secret set`, and any other command passing user text through `glab api`) now surfaces an actionable error naming the OS argument-size limit instead of an opaque failure.

## [0.1.0] - 2026-06-25

First published release.

### Added

- Core AXI CLI wrapping GitLab through the `glab api` REST passthrough - token-efficient TOON output, minimal default schemas, contextual `help[]` suggestions, idempotent mutations, and structured errors on stdout.
- Dashboard (no arguments) summarizing the current project's open issues and merge requests.
- `issue` - list / view / create / edit / close / reopen / comment (IID-addressed).
- `mr` - list / view / create / update / merge / approve / comment (IID-addressed).
- `ci` - list / view / status / jobs / log / retry over pipelines, with pre-computed pass/fail/running verdict aggregates.
- `project` - view / list.
- `label` - list / create / delete.
- `release` - list / view / create / delete over the GitLab Releases API.
- `search` - issues / mrs / projects.
- `api` - raw GitLab REST passthrough with a `{project}` placeholder, emitting noise-stripped TOON.
- `setup hooks` - idempotent `SessionStart` hooks for Claude Code, Codex, and OpenCode.
- Installable Agent Skill generated from the CLI's own help, with a CI freshness check.
- Generic host/project targeting via `-R [host/]group/project`, the `origin` git remote, or `GITLAB_HOST` (host-only override).

[Unreleased]: https://github.com/karotkriss/glab-axi/compare/v0.8.0...HEAD
[0.8.0]: https://github.com/karotkriss/glab-axi/releases/tag/v0.8.0
[0.7.0]: https://github.com/karotkriss/glab-axi/releases/tag/v0.7.0
[0.6.0]: https://github.com/karotkriss/glab-axi/releases/tag/v0.6.0
[0.5.0]: https://github.com/karotkriss/glab-axi/releases/tag/v0.5.0
[0.4.0]: https://github.com/karotkriss/glab-axi/releases/tag/v0.4.0
[0.3.0]: https://github.com/karotkriss/glab-axi/releases/tag/v0.3.0
[0.2.0]: https://github.com/karotkriss/glab-axi/releases/tag/v0.2.0
[0.1.0]: https://github.com/karotkriss/glab-axi/releases/tag/v0.1.0
