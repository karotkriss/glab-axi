import {
  glApi,
  glApiList,
  glApiResult,
  projectId,
  requireProject,
  errorBody,
  type ExecResult,
  type Json,
} from "../gl.js";
import { AxiError, mapGlError } from "../errors.js";
import type { RepoContext } from "../context.js";
import {
  takeMachineFlags,
  renderMachine,
  type MachineFlags,
} from "../machine.js";
import { resolveMrPipeline, fetchJobs, renderSummary } from "./ci.js";
import { takeBody, truncateBody } from "../body.js";
import { formatCountLine } from "../format.js";
import { getSuggestions, repoFlag } from "../suggestions.js";
import { refuseSubcommand } from "../refusals.js";
import { takeFlag, takeBoolFlag, takeNumber, parseLimit } from "../args.js";
import { parseFields, type FieldSpec } from "../fields.js";
import { resolveUserId, resolveMilestoneId } from "../resolve.js";
import { sleep } from "../sleep.js";
import {
  field,
  pluck,
  lower,
  boolYesNo,
  relativeTime,
  joinArray,
  custom,
  renderList,
  renderDetail,
  renderHelp,
  renderOutput,
  type FieldDef,
} from "../toon.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Map a user-facing state to the GitLab MR state value. */
function mapState(input: string | undefined): string {
  switch ((input ?? "opened").toLowerCase()) {
    case "open":
    case "opened":
      return "opened";
    case "closed":
      return "closed";
    case "merged":
      return "merged";
    case "locked":
      return "locked";
    case "all":
      return "all";
    default:
      return input!.toLowerCase();
  }
}

const DRAFT_PREFIX =
  /^\s*(\[draft\]|\(draft\)|draft:|\[wip\]|\(wip\)|wip:)\s*/i;

/** Strip a leading Draft/WIP prefix from an MR title. */
function stripDraft(title: string): string {
  return title.replace(DRAFT_PREFIX, "").trim();
}

function mrPath(
  ctx: RepoContext | undefined,
  iid: number,
  suffix = "",
): string {
  return `projects/${requireProject(ctx)}/merge_requests/${iid}${suffix}`;
}

/**
 * `--json`/`--jq` escape hatch for read subcommands: fetch the raw GitLab
 * response for `path` and emit it verbatim (or through jq), bypassing the TOON
 * view. Errors surface as AxiErrors just like the parsed path.
 */
async function machineOutput(
  path: string,
  ctx: RepoContext | undefined,
  flags: MachineFlags,
): Promise<string> {
  const result = await glApiResult(path, { ctx });
  if (result.exitCode !== 0) {
    throw mapGlError(errorBody(result), result.exitCode);
  }
  return renderMachine(result.stdout, flags);
}

const MR_URL_RE =
  /^https?:\/\/([^/]+)\/(.+?)\/-\/merge_requests\/(\d+)(?:[/?#].*)?$/;

/** Extract {host, project} from a full MR URL, or undefined if it isn't one. */
function parseMrUrl(
  raw: string,
): { iid: number; ctx: RepoContext } | undefined {
  const m = raw.match(MR_URL_RE);
  if (!m) return undefined;
  return {
    iid: Number(m[3]),
    ctx: { host: m[1], project: m[2], source: "flag" },
  };
}

/**
 * Resolve the MR reference from args: a bare IID, or a full MR URL
 * (https://<host>/<group>/<project>/-/merge_requests/<iid>). A URL also carries
 * its own host/project, which targets the request unless an explicit `-R` flag
 * was given. An explicit `--host` overrides only the host (project precedence:
 * `-R` flag > URL > git remote).
 */
function resolveMrRef(
  args: string[],
  ctx?: RepoContext,
): { iid: number; ctx?: RepoContext } {
  const urlIdx = args.findIndex((a) => parseMrUrl(a) !== undefined);
  if (urlIdx !== -1) {
    const raw = args.splice(urlIdx, 1)[0];
    const fromUrl = parseMrUrl(raw);
    if (!fromUrl) {
      throw new AxiError(
        `Invalid merge request URL: ${raw}`,
        "VALIDATION_ERROR",
      );
    }
    const target =
      ctx?.source === "flag" && ctx.project
        ? ctx
        : ctx?.hostSource === "flag" && ctx.host
          ? { ...fromUrl.ctx, host: ctx.host, hostSource: "flag" as const }
          : fromUrl.ctx;
    return { iid: fromUrl.iid, ctx: target };
  }
  return { iid: takeNumber(args, "merge request"), ctx };
}

// ---------------------------------------------------------------------------
// Diff helpers (mr diff)
// ---------------------------------------------------------------------------

/** Classify a changed file from its GitLab MR change flags. */
function changeStatus(c: Json): string {
  if (c.new_file) return "added";
  if (c.deleted_file) return "deleted";
  if (c.renamed_file) return "renamed";
  return "modified";
}

/** Display path: `old -> new` for a rename, otherwise the file's path. */
function changePath(c: Json): string {
  if (c.renamed_file && c.old_path && c.old_path !== c.new_path) {
    return `${c.old_path} -> ${c.new_path}`;
  }
  return c.new_path ?? c.old_path ?? "";
}

/** Count +/- lines in a hunk body (the `+++`/`---` guards are defensive). */
function countDiffLines(diff: unknown): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  if (typeof diff === "string") {
    for (const line of diff.split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++")) additions++;
      else if (line.startsWith("-") && !line.startsWith("---")) deletions++;
    }
  }
  return { additions, deletions };
}

/**
 * Reconstruct a complete per-file unified diff. GitLab's `changes[].diff` is
 * only the hunk body (starts at `@@`), so we prepend the git/`---`/`+++` header
 * lines it omits, mapping new/deleted files to /dev/null.
 */
function fileDiff(c: Json): string {
  const oldp = c.old_path ?? c.new_path ?? "";
  const newp = c.new_path ?? c.old_path ?? "";
  const lines = [`diff --git a/${oldp} b/${newp}`];
  if (c.new_file) lines.push(`new file mode ${c.b_mode ?? "100644"}`);
  if (c.deleted_file) lines.push(`deleted file mode ${c.a_mode ?? "100644"}`);
  if (c.renamed_file) lines.push(`rename from ${oldp}`, `rename to ${newp}`);
  const body = typeof c.diff === "string" ? c.diff : "";
  if (c.renamed_file && body === "") return lines.join("\n");
  lines.push(c.new_file ? "--- /dev/null" : `--- a/${oldp}`);
  lines.push(c.deleted_file ? "+++ /dev/null" : `+++ b/${newp}`);
  return `${lines.join("\n")}\n${body}`;
}

// ---------------------------------------------------------------------------
// Review helpers (mr view --reviews)
// ---------------------------------------------------------------------------

/** Count resolved vs unresolved resolvable discussion threads. */
function threadResolution(discussions: Json[]): {
  resolved: number;
  unresolved: number;
} {
  let resolved = 0;
  let unresolved = 0;
  for (const d of discussions) {
    const notes: Json[] = Array.isArray(d?.notes) ? d.notes : [];
    const resolvable = notes.filter((n) => n?.resolvable === true);
    if (resolvable.length === 0) continue; // plain comment, not a thread
    if (resolvable.every((n) => n.resolved === true)) resolved++;
    else unresolved++;
  }
  return { resolved, unresolved };
}

/** Fold approval + thread state into a compact review summary object. */
function buildReviewSummary(
  approvals: Json,
  discussions: Json[],
): Record<string, string> {
  const approvers: string[] = (approvals?.approved_by ?? [])
    .map((a: Json) => a?.user?.username)
    .filter(Boolean);
  const required = approvals?.approvals_required ?? 0;
  const given = approvers.length;
  // GitLab CE omits the `approved` bool, so derive it when it's absent.
  const approved =
    typeof approvals?.approved === "boolean"
      ? approvals.approved
      : given >= required;
  const { resolved, unresolved } = threadResolution(discussions);
  const total = resolved + unresolved;
  return {
    approved: approved ? "yes" : "no",
    approvals: `${given}/${required}`,
    approved_by: approvers.length ? approvers.join(",") : "none",
    threads: `${total} total, ${resolved} resolved, ${unresolved} unresolved`,
  };
}

/**
 * Whether a red pipeline actually blocks merging on this project, read from its
 * `only_allow_merge_if_pipeline_succeeds` setting. `mr checks` computes the
 * pipeline verdict but the verdict's *consequence* lives in this project
 * setting, so without it a red pipeline could be blocking or merely advisory and
 * the caller cannot tell which.
 *
 * Returns "yes"/"no", or "unavailable - <reason>" when the setting could not be
 * read - never a guessed "no", per the never-report-unverified-state rule.
 */
async function readPipelineBlocksMerge(ctx?: RepoContext): Promise<string> {
  const res = await glApiResult(`projects/${projectId(ctx)}`, { ctx });
  if (res.exitCode !== 0) {
    return "unavailable - could not read the project's merge settings";
  }
  try {
    const project = JSON.parse(res.stdout);
    const v = project?.only_allow_merge_if_pipeline_succeeds;
    if (typeof v !== "boolean") return "unavailable - setting not reported";
    return v ? "yes" : "no";
  } catch {
    return "unavailable - unexpected response";
  }
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const listSchema: FieldDef[] = [
  field("iid"),
  field("title"),
  lower("state"),
  pluck("author", "username", "author"),
  boolYesNo("draft", "draft"),
];

const LIST_EXTRA_FIELDS: Record<string, FieldSpec> = {
  source_branch: { jsonKey: "source_branch", def: field("source_branch") },
  target_branch: { jsonKey: "target_branch", def: field("target_branch") },
  labels: { jsonKey: "labels", def: joinArray("labels", "name", "labels") },
  milestone: {
    jsonKey: "milestone",
    def: pluck("milestone", "title", "milestone"),
  },
  created: {
    jsonKey: "created_at",
    def: relativeTime("created_at", "created"),
  },
  updated: {
    jsonKey: "updated_at",
    def: relativeTime("updated_at", "updated"),
  },
  merge_status: {
    jsonKey: "detailed_merge_status",
    def: field("detailed_merge_status", "merge_status"),
  },
  url: { jsonKey: "web_url", def: field("web_url", "url") },
  assignees: {
    jsonKey: "assignees",
    def: joinArray("assignees", "username", "assignees"),
  },
};

function viewSchema(full: boolean, includeComments: boolean): FieldDef[] {
  const base: FieldDef[] = [
    field("iid"),
    field("title"),
    lower("state"),
    pluck("author", "username", "author"),
    boolYesNo("draft", "draft"),
    field("source_branch"),
    field("target_branch"),
    field("detailed_merge_status", "merge_status"),
  ];
  if (full) {
    base.push(
      // Source/head SHA - the commit firstmate's merge-poll and teardown
      // containment check verify against (gh-axi `pr view --json headRefOid`).
      custom("head_sha", (m) => m.sha ?? m.diff_refs?.head_sha ?? ""),
      custom("has_conflicts", (m) => (m.has_conflicts ? "yes" : "no")),
      custom("pipeline", (m) => m.head_pipeline?.status ?? "none"),
    );
    // Count hint only when --comments isn't expanding the full notes.
    if (!includeComments) {
      base.push(custom("comments", (m) => m.user_notes_count ?? 0));
    }
    base.push(
      custom("web_url", (m) => m.web_url ?? ""),
      custom("body", (m) =>
        typeof m.description === "string" ? m.description : "",
      ),
    );
  } else {
    if (!includeComments) {
      base.push(
        custom(
          "comments",
          (m) => `${m.user_notes_count ?? 0} — use --comments to read them`,
        ),
      );
    }
    base.push(custom("body", (m) => truncateBody(m.description, 500)));
  }
  return base;
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

export const MR_HELP = `usage: glab-axi mr <subcommand> [flags]
subcommands[10]:
  list, view <iid|url>, create, update <iid>, merge <iid|url>, approve <iid>, unapprove <iid>, checks <iid|url>, diff <iid|url>, comment <iid>
flags{list}:
  --state <opened|closed|merged|all>, --source-branch/--head <b>, --target-branch/--base <b>, --label, --author <user>, --assignee <user>, --milestone <name>, --draft!, --limit <n> (default 30), --fields <a,b,c>, --json!/--raw! (raw JSON), --jq <expr> (jq filter over raw JSON)
flags{view}:
  --comments! (include discussion notes), --reviews! (approvals + thread resolution + whether a red pipeline blocks merge), --full! (head SHA, merge status, pipeline, full body), --json!/--raw! (raw JSON), --jq <expr> (jq filter over raw JSON); accepts an MR URL in place of the iid
flags{diff}:
  --full! (complete unified diff instead of the per-file summary); accepts an MR URL in place of the iid
flags{create}:
  --title <text> (required), --source-branch <b> (required), --target-branch <b> (default: project default), --body <text> or --body-file <path>, --assignee <user>, --reviewer <user>, --label <a,b>, --milestone <name>, --draft!, --remove-source-branch!, --squash!
flags{update,edit}:
  --title, --body or --body-file, --label, --milestone <name>, --assignee <user>, --target-branch, --ready! (clear Draft), --draft! (mark Draft), --close!, --reopen!
flags{merge}:
  --method <merge|squash|rebase>, --merge!, --squash!, --rebase!, --auto! (merge when the pipeline succeeds), --remove-source-branch!/--delete-branch!, --sha <commit> (merge only if the source head is still this full sha), --body or --body-file (merge commit message); accepts an MR URL in place of the iid
flags{approve,unapprove}:
  (none) - GitLab models review as an approval plus discussion threads, so there is no \`mr review\`: approve/unapprove for the verdict, comment for feedback
flags{checks}:
  (none) - prints the MR pipeline's aggregate pass/fail/running counts + verdict, a pipeline_blocks_merge line (whether a red pipeline actually blocks this merge), plus a stuck section for any pending job no active runner can take; accepts an MR URL in place of the iid
flags{comment}:
  --body <text> or --body-file <path> (required)
notes:
  merge diagnoses a refusal (conflicts, draft, unresolved discussions, missing approvals, a pending pipeline, etc.) instead of passing through GitLab's opaque error, and suggests the command that clears it. A merge 401 is reported as FORBIDDEN only when GET /user reconfirms the account; a confirmed /user 401 remains AUTH_REQUIRED, and any other reconfirmation result is reported as inconclusive.
  merge --auto gates on a pipeline for the MR's current head commit: when the MR or the project has run pipelines before, or the project requires a passing one, it waits up to 30s for a pipeline on that head (a push leaves the old head's pipeline in place until the new one starts) and refuses with TIMEOUT if none appears (for an MR whose CI rules run no pipeline, the error offers a deliberate merge pinned with --sha <head>), then pins the merge to that head and reports gated_pipeline and gated_sha. A project with CI/CD turned off, or that has never run a pipeline and does not require one, still merges at once.
  merge --sha pins the merge to the head commit you verified (gh's --match-head-commit): if a push moved the source branch since, GitLab refuses the merge and it fails with CONFLICT instead of merging unverified code. An already-merged MR is a no-op only when its merged head matches the pin; otherwise it fails with CONFLICT naming both heads. It cannot be combined with --rebase, which replaces the head.
examples:
  glab-axi mr list --state all --head feature-1 --limit 1
  glab-axi mr view 42 --full
  glab-axi mr view 42 --reviews
  glab-axi mr view 42 --jq .detailed_merge_status
  glab-axi mr list --state opened --jq '.[].iid'
  glab-axi mr view https://gitlab.example.com/group/project/-/merge_requests/42 --full
  glab-axi mr diff 42
  glab-axi mr diff 42 --full
  glab-axi mr checks 42
  glab-axi mr create --title "Add X" --source-branch feat --target-branch main
  glab-axi mr merge 42 --squash --remove-source-branch
  glab-axi mr merge 42 --auto --squash
  glab-axi mr merge 42 --squash --sha 0123456789abcdef0123456789abcdef01234567
  glab-axi mr update 42 --ready`;

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

async function mrList(args: string[], ctx?: RepoContext): Promise<string> {
  const machine = takeMachineFlags(args);
  const fieldsArg = takeFlag(args, "--fields");
  const { extraDefs } = parseFields(fieldsArg, LIST_EXTRA_FIELDS);
  const state = mapState(takeFlag(args, "--state"));
  // --head/--base are gh-axi-compatible aliases for --source-branch/--target-branch.
  const sourceBranch =
    takeFlag(args, "--source-branch") ?? takeFlag(args, "--head");
  const targetBranch =
    takeFlag(args, "--target-branch") ?? takeFlag(args, "--base");
  const label = takeFlag(args, "--label");
  const author = takeFlag(args, "--author");
  const assignee = takeFlag(args, "--assignee");
  const milestone = takeFlag(args, "--milestone");
  const draft = takeBoolFlag(args, "--draft");
  const limit = parseLimit(takeFlag(args, "--limit"), 30);

  const params = new URLSearchParams();
  if (state !== "all") params.set("state", state);
  if (sourceBranch) params.set("source_branch", sourceBranch);
  if (targetBranch) params.set("target_branch", targetBranch);
  if (label) params.set("labels", label);
  if (author) params.set("author_username", author);
  if (assignee) params.set("assignee_username", assignee);
  if (milestone) params.set("milestone", milestone);
  if (draft) params.set("wip", "yes");
  params.set("per_page", String(limit));
  params.set("order_by", "updated_at");

  const path = `projects/${requireProject(ctx)}/merge_requests?${params.toString()}`;
  if (machine.jqExpr !== undefined || machine.raw) {
    return machineOutput(path, ctx, machine);
  }

  const { data: items, total: totalCount } = await glApiList<Json>(path, {
    ctx,
  });
  const isEmpty = items.length === 0;
  const countLine = formatCountLine({ count: items.length, limit, totalCount });
  const schema =
    extraDefs.length > 0 ? [...listSchema, ...extraDefs] : listSchema;

  if (isEmpty) {
    return renderOutput([
      "merge_requests: 0 matching merge requests found",
      renderHelp(
        getSuggestions({ domain: "mr", action: "list", isEmpty, repo: ctx }),
      ),
    ]);
  }
  return renderOutput([
    countLine,
    renderList("merge_requests", items, schema),
    renderHelp(
      getSuggestions({ domain: "mr", action: "list", isEmpty, repo: ctx }),
    ),
  ]);
}

async function mrView(args: string[], ctx?: RepoContext): Promise<string> {
  const machine = takeMachineFlags(args);
  const includeComments = takeBoolFlag(args, "--comments");
  const includeReviews = takeBoolFlag(args, "--reviews");
  const full = takeBoolFlag(args, "--full");
  const { iid, ctx: target } = resolveMrRef(args, ctx);
  if (machine.jqExpr !== undefined || machine.raw) {
    return machineOutput(mrPath(target, iid), target, machine);
  }
  const mr = await glApi<Json>(mrPath(target, iid), { ctx: target });

  const schema = viewSchema(full, includeComments);
  if (includeComments) {
    const notes = await glApi<Json[]>(
      `${mrPath(target, iid, "/notes")}?per_page=100&sort=asc`,
      { ctx: target },
    );
    const real = (notes ?? []).filter((n) => !n.system);
    schema.push(
      custom("comments", () =>
        real.map((n) => ({
          author: n.author?.username ?? "unknown",
          body: n.body ?? "",
          created: n.created_at ?? "",
        })),
      ),
    );
  }
  if (includeReviews) {
    const approvals = await glApi<Json>(mrPath(target, iid, "/approvals"), {
      ctx: target,
    });
    const discussions = await glApi<Json[]>(
      `${mrPath(target, iid, "/discussions")}?per_page=100`,
      { ctx: target },
    );
    const summary = buildReviewSummary(approvals, discussions ?? []);
    // Whether the pipeline result actually gates this merge (project setting),
    // so the review summary states the consequence of a red pipeline, not just
    // the approvals and threads.
    summary.pipeline_blocks_merge = await readPipelineBlocksMerge(target);
    schema.push(custom("reviews", () => summary));
  }
  return renderOutput([
    renderDetail("merge_request", mr, schema),
    renderHelp(
      getSuggestions({
        domain: "mr",
        action: "view",
        id: iid,
        state: mr.state,
        repo: target,
      }),
    ),
  ]);
}

async function defaultBranch(ctx?: RepoContext): Promise<string> {
  const proj = await glApi<Json>(`projects/${projectId(ctx)}`, { ctx });
  return proj.default_branch ?? "main";
}

async function mrCreate(args: string[], ctx?: RepoContext): Promise<string> {
  requireProject(ctx);
  let title = takeFlag(args, "--title");
  if (!title) throw new AxiError("--title is required", "VALIDATION_ERROR");
  const sourceBranch = takeFlag(args, "--source-branch");
  if (!sourceBranch)
    throw new AxiError("--source-branch is required", "VALIDATION_ERROR", [
      'glab-axi mr create --title "..." --source-branch <branch> [--target-branch <branch>]',
    ]);
  const targetBranch =
    takeFlag(args, "--target-branch") ?? (await defaultBranch(ctx));
  const body = takeBody(args);
  const assignee = takeFlag(args, "--assignee");
  const reviewer = takeFlag(args, "--reviewer");
  const label = takeFlag(args, "--label");
  const milestone = takeFlag(args, "--milestone");
  const draft = takeBoolFlag(args, "--draft");
  const removeSource = takeBoolFlag(args, "--remove-source-branch");
  const squash = takeBoolFlag(args, "--squash");

  if (draft && !DRAFT_PREFIX.test(title)) title = `Draft: ${title}`;

  const rawFields = [
    `source_branch=${sourceBranch}`,
    `target_branch=${targetBranch}`,
    `title=${title}`,
  ];
  const stdinField =
    body !== undefined ? { name: "description", value: body } : undefined;
  if (label) rawFields.push(`labels=${label}`);
  const fields: string[] = [];
  if (assignee)
    fields.push(`assignee_id=${await resolveUserId(assignee, ctx)}`);
  if (reviewer)
    fields.push(`reviewer_ids=${await resolveUserId(reviewer, ctx)}`);
  if (milestone)
    fields.push(`milestone_id=${await resolveMilestoneId(milestone, ctx)}`);
  if (removeSource) fields.push("remove_source_branch=true");
  if (squash) fields.push("squash=true");

  const mr = await glApi<Json>(
    `projects/${requireProject(ctx)}/merge_requests`,
    {
      method: "POST",
      rawFields,
      fields,
      stdinField,
      ctx,
    },
  );
  return renderOutput([
    renderDetail("created", { iid: mr.iid, title: mr.title, url: mr.web_url }, [
      field("iid"),
      field("title"),
      field("url"),
    ]),
    renderHelp(
      getSuggestions({ domain: "mr", action: "create", id: mr.iid, repo: ctx }),
    ),
  ]);
}

async function mrUpdate(args: string[], ctx?: RepoContext): Promise<string> {
  const title = takeFlag(args, "--title");
  const body = takeBody(args);
  const label = takeFlag(args, "--label");
  const milestone = takeFlag(args, "--milestone");
  const assignee = takeFlag(args, "--assignee");
  const targetBranch = takeFlag(args, "--target-branch");
  const ready = takeBoolFlag(args, "--ready");
  const draft = takeBoolFlag(args, "--draft");
  const close = takeBoolFlag(args, "--close");
  const reopen = takeBoolFlag(args, "--reopen");
  const iid = takeNumber(args, "merge request");

  // Reject contradictory transitions before touching the API.
  if (close && reopen) {
    throw new AxiError(
      "Choose only one of --close or --reopen",
      "VALIDATION_ERROR",
    );
  }
  if (ready && draft) {
    throw new AxiError(
      "Choose only one of --ready or --draft",
      "VALIDATION_ERROR",
    );
  }

  const anyFlag =
    title !== undefined ||
    body !== undefined ||
    label !== undefined ||
    milestone !== undefined ||
    assignee !== undefined ||
    targetBranch !== undefined ||
    ready ||
    draft ||
    close ||
    reopen;
  if (!anyFlag) {
    throw new AxiError("No update flags provided", "VALIDATION_ERROR", [
      "Pass at least one of --title, --body, --label, --assignee, --milestone, --target-branch, --ready, --draft, --close, --reopen",
    ]);
  }

  // Fetch current state once — used both for idempotency (skipping transitions
  // already satisfied) and for the draft/ready re-title logic.
  const current = await glApi<Json>(mrPath(ctx, iid), { ctx });
  const curState = current.state;
  const curDraft = current.draft === true;

  const rawFields: string[] = [];
  const fields: string[] = [];
  if (title !== undefined)
    rawFields.push(
      `title=${draft && !DRAFT_PREFIX.test(title) ? `Draft: ${title}` : title}`,
    );
  const stdinField =
    body !== undefined ? { name: "description", value: body } : undefined;
  if (label !== undefined) rawFields.push(`labels=${label}`);
  if (targetBranch !== undefined)
    rawFields.push(`target_branch=${targetBranch}`);
  if (milestone !== undefined)
    fields.push(`milestone_id=${await resolveMilestoneId(milestone, ctx)}`);
  if (assignee !== undefined)
    fields.push(`assignee_id=${await resolveUserId(assignee, ctx)}`);
  // Idempotent: only request a state transition the MR isn't already in.
  if (close && curState !== "closed") fields.push("state_event=close");
  if (reopen && curState !== "opened") fields.push("state_event=reopen");
  // --draft (without an explicit title): re-title current to Draft, if needed.
  if (draft && title === undefined && !curDraft) {
    const t = current.title ?? "";
    if (!DRAFT_PREFIX.test(t)) rawFields.push(`title=Draft: ${t}`);
  }

  let result: Json | undefined;
  if (rawFields.length > 0 || fields.length > 0 || stdinField) {
    result = await glApi<Json>(mrPath(ctx, iid), {
      method: "PUT",
      rawFields,
      fields,
      stdinField,
      ctx,
    });
  }

  // --ready: clear the Draft prefix in a final PUT and render that response
  // (not the stale pre-update state). Skip entirely if already non-draft.
  if (ready) {
    const latestTitle = result?.title ?? current.title ?? "";
    const cleaned = stripDraft(latestTitle);
    const draftNow = (result?.draft ?? curDraft) === true;
    if (draftNow || cleaned !== latestTitle) {
      result = await glApi<Json>(mrPath(ctx, iid), {
        method: "PUT",
        rawFields: [`title=${cleaned}`],
        ctx,
      });
    }
  }

  // Nothing actually needed changing → idempotent no-op (exit 0).
  if (!result) {
    return renderOutput([
      renderDetail(
        "merge_request",
        {
          iid,
          state: curState,
          draft: curDraft ? "yes" : "no",
          already: true,
        },
        [field("iid"), lower("state"), field("draft"), field("already")],
      ),
      renderHelp(
        getSuggestions({ domain: "mr", action: "update", id: iid, repo: ctx }),
      ),
    ]);
  }
  return renderOutput([
    renderDetail(
      "updated",
      {
        iid: result.iid,
        title: result.title,
        state: result.state,
        draft: result.draft ? "yes" : "no",
      },
      [field("iid"), field("title"), lower("state"), field("draft")],
    ),
    renderHelp(
      getSuggestions({ domain: "mr", action: "update", id: iid, repo: ctx }),
    ),
  ]);
}

const REBASE_POLL_INTERVAL_MS = 1500;
const REBASE_POLL_MAX_ATTEMPTS = 30; // ~45s

// detailed_merge_status values that are still settling — the merge endpoint
// rejects a merge while in any of these, so we wait them out after a rebase.
const TRANSIENT_MERGE_STATUS = new Set(["checking", "preparing", "unchecked"]);

/**
 * A rebase is asynchronous: GitLab kicks it off and updates the MR's SHA and
 * merge status in the background. We poll until the rebase finishes AND the
 * merge status settles out of its transient states, otherwise the immediate
 * follow-up merge 422s.
 */
async function waitForRebase(iid: number, ctx?: RepoContext): Promise<Json> {
  for (let attempt = 0; attempt < REBASE_POLL_MAX_ATTEMPTS; attempt++) {
    await sleep(REBASE_POLL_INTERVAL_MS);
    const mr = await glApi<Json>(
      `${mrPath(ctx, iid)}?include_rebase_in_progress=true`,
      {
        ctx,
      },
    );
    if (mr.merge_error) {
      throw new AxiError(`Rebase failed: ${mr.merge_error}`, "CONFLICT");
    }
    const rebaseDone =
      mr.rebase_in_progress === false || mr.rebase_in_progress == null;
    const statusSettled = !TRANSIENT_MERGE_STATUS.has(
      mr.detailed_merge_status ?? "",
    );
    if (rebaseDone && statusSettled) {
      return mr;
    }
  }
  throw new AxiError(
    `Rebase did not finish within ${(REBASE_POLL_INTERVAL_MS * REBASE_POLL_MAX_ATTEMPTS) / 1000}s`,
    "TIMEOUT",
    [
      `Run \`glab-axi mr view ${iid} --full\` to check rebase progress, then retry merge`,
    ],
  );
}

// How long `mr merge --auto` waits for a pipeline to appear on a fresh head.
const PIPELINE_GATE_POLL_INTERVAL_MS = 2000;
const PIPELINE_GATE_POLL_MAX_ATTEMPTS = 15; // ~30s

interface PipelineGate {
  id: number;
  sha: string;
}

/**
 * The MR's head pipeline, but only when it ran on the MR's CURRENT head.
 *
 * `head_pipeline` is not cleared by a push: right after a force-push it still
 * names the pipeline that ran on the previous head until GitLab creates the new
 * one. A merged-results or merge-train pipeline runs on a synthetic merge commit
 * instead of the head itself, so it counts when that commit's parents include
 * the head.
 */
async function headPipelineOf(
  mr: Json,
  ctx?: RepoContext,
): Promise<PipelineGate | undefined> {
  const head = mr.sha;
  const p = mr.head_pipeline;
  if (typeof head !== "string" || typeof p?.id !== "number") return undefined;
  if (p.sha === head) return { id: p.id, sha: head };
  if (
    typeof p.sha === "string" &&
    /^refs\/merge-requests\/\d+\/(?:merge|train)$/.test(String(p.ref ?? ""))
  ) {
    const res = await glApiResult(
      `projects/${projectId(ctx)}/repository/commits/${p.sha}`,
      { ctx },
    );
    if (
      res.exitCode === 0 &&
      (JSON.parse(res.stdout).parent_ids ?? []).includes(head)
    )
      return { id: p.id, sha: head };
  }
  return undefined;
}

/**
 * Whether this MR's merge should wait for a pipeline: the MR has run pipelines
 * before, the project has run any pipeline (a fresh MR's first pipeline starts
 * only after the MR exists), or the project refuses merges without a passing
 * one. A project with CI/CD turned off can run no pipeline (and denies the
 * pipeline lists), and a project that has never run one keeps GitLab's own
 * immediate auto-merge.
 */
async function expectsPipeline(
  mr: Json,
  iid: number,
  ctx?: RepoContext,
): Promise<boolean> {
  const project = await glApi<Json>(`projects/${projectId(ctx)}`, { ctx });
  if (
    project.builds_access_level === "disabled" ||
    project.jobs_enabled === false
  )
    return false;
  if (mr.head_pipeline || project.only_allow_merge_if_pipeline_succeeds)
    return true;
  for (const path of [
    `${mrPath(ctx, iid, "/pipelines")}?per_page=1`,
    `projects/${projectId(ctx)}/pipelines?per_page=1`,
  ]) {
    if ((await glApi<Json[]>(path, { ctx })).length > 0) return true;
  }
  return false;
}

/**
 * Find the pipeline `mr merge --auto` is gated on. GitLab's auto-merge treats a
 * head with no pipeline yet as nothing to wait for and merges it at once, so
 * after a push the merge would land an untested head. When the MR is expected
 * to run pipelines, wait briefly for one on the current head and refuse if none
 * appears. Returns the freshest MR snapshot read along the way.
 */
async function awaitHeadPipeline(
  mr: Json,
  iid: number,
  ctx?: RepoContext,
): Promise<{ mr: Json; gate?: PipelineGate }> {
  const gate = await headPipelineOf(mr, ctx);
  if (gate) return { mr, gate };
  if (!(await expectsPipeline(mr, iid, ctx))) return { mr };
  let latest = mr;
  for (let attempt = 0; attempt < PIPELINE_GATE_POLL_MAX_ATTEMPTS; attempt++) {
    await sleep(PIPELINE_GATE_POLL_INTERVAL_MS);
    latest = await glApi<Json>(mrPath(ctx, iid), { ctx });
    const found = await headPipelineOf(latest, ctx);
    if (found) return { mr: latest, gate: found };
  }
  const r = repoFlag({ domain: "mr", action: "merge", repo: ctx });
  const head = latest.sha;
  throw new AxiError(
    `Merge request !${iid} was not set to auto-merge: no pipeline started on its head ${String(head ?? "unknown")} within ${(PIPELINE_GATE_POLL_INTERVAL_MS * PIPELINE_GATE_POLL_MAX_ATTEMPTS) / 1000}s, and merging now would merge an untested commit`,
    "TIMEOUT",
    [
      `Run \`glab-axi mr checks ${iid}${r}\` to see whether a pipeline has started`,
      `Re-run \`glab-axi mr merge ${iid} --auto${r}\` with the same flags once a pipeline exists on that head`,
      ...(typeof head === "string"
        ? [
            `If this merge request runs no pipeline at all (its CI rules skip it), merge it deliberately pinned to the head with \`glab-axi mr merge ${iid} --sha ${head}${r}\``,
          ]
        : []),
    ],
  );
}

/**
 * Why GitLab refused a merge, and the command that clears it.
 *
 * Keyed on `detailed_merge_status`, GitLab's own field for exactly this, with
 * the coarse flags as a fallback for instances that omit it. Returns undefined
 * when the payload names no cause: the caller then keeps GitLab's own message
 * rather than inventing a diagnosis it cannot support.
 *
 * A blocker may carry the error `code` its cause proves. This is the only place
 * that can: GitLab answers a refused merge with HTTP 405, which `mapGlError`
 * cannot classify from the status alone - the identical 405 also comes back for
 * an already-merged MR - so the code is derived from the MR state we verified,
 * never from the status.
 */
function mergeBlocker(
  mr: Json,
  iid: number,
  ctx?: RepoContext,
): { reason: string; fix?: string; code?: string } | undefined {
  const target = String(mr.target_branch ?? "the target branch");
  const r = repoFlag({ domain: "mr", action: "merge", repo: ctx });
  const conflict = {
    reason: `has conflicts with ${target}`,
    fix: `Resolve the conflicts on ${mr.source_branch ?? "the source branch"} locally, push, then re-run \`glab-axi mr merge ${iid}${r}\``,
    // Matches the code `waitForRebase` already throws when a rebase hits the
    // same conflict, so both paths of `mr merge` report it identically.
    code: "CONFLICT",
  };
  const draft = {
    reason: "is marked draft",
    fix: `Run \`glab-axi mr update ${iid} --ready${r}\` to mark it ready`,
  };
  const discussions = {
    reason: "has unresolved discussion threads",
    fix: `Run \`glab-axi mr view ${iid} --reviews${r}\` to see the unresolved threads`,
  };
  const byStatus: Record<
    string,
    { reason: string; fix?: string; code?: string }
  > = {
    conflict,
    broken_status: conflict,
    draft_status: draft,
    discussions_not_resolved: discussions,
    need_rebase: {
      reason: `needs a rebase onto ${target}`,
      fix: `Run \`glab-axi mr merge ${iid} --rebase${r}\` to rebase and merge in one step`,
    },
    not_approved: {
      reason: "has not met its required approvals",
      fix: `Run \`glab-axi mr view ${iid} --reviews${r}\` to see who still needs to approve`,
    },
    ci_must_pass: {
      reason: "requires its pipeline to pass first",
      fix: `Run \`glab-axi mr checks ${iid}${r}\` to see the failing jobs`,
    },
    ci_still_running: {
      reason: "is waiting for its pipeline to finish",
      fix: `Run \`glab-axi mr merge ${iid} --auto${r}\` to merge automatically once it passes`,
    },
    requested_changes: { reason: "has changes requested by a reviewer" },
    blocked_status: { reason: "is blocked by another merge request" },
    external_status_checks: { reason: "has failing external status checks" },
    jira_association_missing: {
      reason: "is missing a required Jira issue reference",
    },
  };

  const detailed = byStatus[String(mr.detailed_merge_status ?? "")];
  if (detailed) return detailed;
  if (mr.has_conflicts === true) return conflict;
  if (mr.draft === true || mr.work_in_progress === true) return draft;
  if (mr.blocking_discussions_resolved === false) return discussions;
  if (mr.merge_status === "cannot_be_merged")
    return { reason: `cannot be merged into ${target}` };
  return undefined;
}

async function diagnoseMergeAuthFailure(
  mr: Json,
  iid: number,
  ctx: RepoContext | undefined,
  view: string,
): Promise<AxiError> {
  const inconclusive = (): AxiError =>
    new AxiError(
      `Merge request !${iid} cannot be merged because the token could not be reconfirmed after GitLab returned 401; the credential may have expired, or the account may lack permission to merge`,
      "UNKNOWN",
      [
        "Re-authenticate for the target host, then retry",
        `Or ask a user with merge rights to ${String(mr.target_branch ?? "the target branch")} to merge it`,
        view,
      ],
    );

  let who: ExecResult;
  try {
    who = await glApiResult("user", { ctx });
  } catch {
    return inconclusive();
  }
  if (who.exitCode !== 0) {
    if (/HTTP 401|unauthorized/i.test(errorBody(who))) {
      return new AxiError(
        "GitLab authentication required for this host",
        "AUTH_REQUIRED",
        ["Re-authenticate for the target host, then retry", view],
      );
    }
    return inconclusive();
  }

  let account: string | undefined;
  try {
    const parsed = JSON.parse(who.stdout);
    if (typeof parsed?.username === "string" && parsed.username.trim() !== "") {
      account = parsed.username.trim();
    }
  } catch {
    return inconclusive();
  }
  if (!account) return inconclusive();

  const target = String(mr.target_branch ?? "the target branch");
  let isProtected = false;
  if (mr.target_branch) {
    try {
      const protectedRes = await glApiResult(
        `projects/${projectId(ctx)}/protected_branches/${encodeURIComponent(String(mr.target_branch))}`,
        { ctx },
      );
      isProtected = protectedRes.exitCode === 0;
    } catch {
      isProtected = false;
    }
  }
  const reason = isProtected
    ? `account ${account} lacks merge rights on protected branch ${target}`
    : `account ${account} is not permitted to merge into ${target}`;
  return new AxiError(
    `Merge request !${iid} cannot be merged: ${reason}`,
    "FORBIDDEN",
    [
      isProtected
        ? `Ask a user with merge access to ${target} to merge it, or have a maintainer grant ${account} merge rights on that protected branch`
        : `Ask a user with permission to merge into ${target} to merge it`,
      view,
    ],
  );
}

/**
 * Replace GitLab's untranslated "Branch cannot be merged" with the cause the
 * merge request itself reported. `mr merge` GETs the MR before merging for its
 * idempotency check, so the diagnosis costs no extra call - and an error with no
 * resolving suggestion is the clause 9 failure, so even an unnamed cause gets a
 * command that shows the agent where to look.
 */
async function explainMergeFailure(
  err: unknown,
  mr: Json,
  iid: number,
  ctx?: RepoContext,
): Promise<unknown> {
  if (!(err instanceof AxiError)) return err;
  const view = `Run \`glab-axi mr view ${iid} --full${repoFlag({ domain: "mr", action: "merge", repo: ctx })}\` to see merge_status, conflicts, and pipeline state`;
  if (err.code === "AUTH_REQUIRED") {
    return diagnoseMergeAuthFailure(mr, iid, ctx, view);
  }
  const blocker = mergeBlocker(mr, iid, ctx);
  if (!blocker) {
    return new AxiError(err.message, err.code, [...err.suggestions, view]);
  }
  return new AxiError(
    `Merge request !${iid} ${blocker.reason} and cannot be merged`,
    blocker.code ?? err.code,
    [blocker.fix, view].filter((l): l is string => l !== undefined),
  );
}

async function mrMerge(args: string[], ctx?: RepoContext): Promise<string> {
  const explicitMethod = takeFlag(args, "--method");
  const shorthand = (["merge", "squash", "rebase"] as const).filter((m) =>
    takeBoolFlag(args, `--${m}`),
  );
  const removeSource =
    takeBoolFlag(args, "--remove-source-branch") ||
    takeBoolFlag(args, "--delete-branch");
  const auto = takeBoolFlag(args, "--auto");
  const sha = takeFlag(args, "--sha");
  const body = takeBody(args);
  // Resolve the MR reference the same way the read paths do (a bare IID or a
  // full MR URL that carries its own host/project), so `mr merge` and `mr view`
  // never diverge on which project/host a request targets. Reassigning ctx to
  // the resolved target keeps the rest of this function unchanged.
  const ref = resolveMrRef(args, ctx);
  const iid = ref.iid;
  ctx = ref.ctx;
  if (shorthand.length > 1) {
    throw new AxiError(
      "Choose only one merge method: --merge, --squash, or --rebase",
      "VALIDATION_ERROR",
    );
  }
  if (
    explicitMethod &&
    shorthand.length === 1 &&
    explicitMethod !== shorthand[0]
  ) {
    throw new AxiError(
      "Choose either --method or a matching merge shorthand, not both",
      "VALIDATION_ERROR",
    );
  }
  const method = explicitMethod ?? shorthand[0];
  if (method && !["merge", "squash", "rebase"].includes(method)) {
    throw new AxiError(
      "--method must be one of: merge, squash, rebase",
      "VALIDATION_ERROR",
    );
  }
  // Auto-merge ("merge when pipeline succeeds") defers the merge; a rebase is an
  // eager, synchronous operation, so the two can't be combined.
  if (auto && method === "rebase") {
    throw new AxiError(
      "--rebase cannot be combined with --auto (auto-merge does not rebase)",
      "VALIDATION_ERROR",
    );
  }
  if (sha !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
    throw new AxiError(
      "--sha must be the full head commit SHA (40 or 64 lowercase hex characters) the merge is pinned to",
      "VALIDATION_ERROR",
      [
        `Run \`glab-axi mr view ${iid} --full${repoFlag({ domain: "mr", action: "merge", repo: ctx })}\` to read the head sha`,
      ],
    );
  }
  // A rebase rewrites the head commit, so a sha verified before it can never
  // match the head the merge would see.
  if (sha !== undefined && method === "rebase") {
    throw new AxiError(
      "--sha cannot be combined with --rebase (the rebase replaces the pinned head commit)",
      "VALIDATION_ERROR",
      ["Rebase first, verify the new head, then merge with --sha <new-head>"],
    );
  }

  // Idempotent: already merged is a no-op.
  const mr = await glApi<Json>(mrPath(ctx, iid), { ctx });
  if ((mr.state ?? "") === "merged") {
    if (sha !== undefined && mr.sha !== sha) {
      throw new AxiError(
        `Merge request !${iid} is already merged at head ${String(mr.sha ?? "unknown")}, not the pinned ${sha}`,
        "CONFLICT",
        [
          `Run \`glab-axi mr view ${iid} --full${repoFlag({ domain: "mr", action: "merge", repo: ctx })}\` to inspect what was merged`,
        ],
      );
    }
    return renderOutput([
      renderDetail(
        "merge_request",
        {
          iid,
          state: "merged",
          merged_by: mr.merged_by?.username ?? null,
          already: true,
        },
        [field("iid"), field("state"), field("merged_by"), field("already")],
      ),
      renderHelp(
        getSuggestions({ domain: "mr", action: "merge", id: iid, repo: ctx }),
      ),
    ]);
  }
  if ((mr.state ?? "") === "closed") {
    throw new AxiError(
      `Merge request !${iid} is closed and cannot be merged`,
      "VALIDATION_ERROR",
      [
        `Run \`glab-axi mr update ${iid} --reopen${repoFlag({ domain: "mr", action: "merge", repo: ctx })}\` first`,
      ],
    );
  }

  // rebase is asynchronous: kick it off, poll to completion, THEN merge.
  let mergeSnapshot = mr;
  let gate: PipelineGate | undefined;
  if (auto) {
    if (sha !== undefined && mr.sha !== sha) {
      const r = repoFlag({ domain: "mr", action: "merge", repo: ctx });
      throw new AxiError(
        `Merge request !${iid} was not set to auto-merge: its source branch head is ${String(mr.sha ?? "unknown")}, not the pinned ${sha}`,
        "CONFLICT",
        [
          `Run \`glab-axi mr checks ${iid}${r}\` to verify the current head, then merge again with --sha <new-head>`,
          `If ${sha} was just pushed, GitLab may not have recorded it on the merge request yet: re-run \`glab-axi mr merge ${iid} --auto --sha ${sha}${r}\` in a few seconds, which then waits for its pipeline`,
        ],
      );
    }
    ({ mr: mergeSnapshot, gate } = await awaitHeadPipeline(mr, iid, ctx));
  }
  if (method === "rebase") {
    await glApi<Json>(mrPath(ctx, iid, "/rebase"), { method: "PUT", ctx });
    mergeSnapshot = await waitForRebase(iid, ctx);
  }

  const fields: string[] = [];
  const rawFields: string[] = [];
  if (method === "squash") fields.push("squash=true");
  if (removeSource) fields.push("should_remove_source_branch=true");
  // Auto-merge: GitLab merges once the head pipeline succeeds. If the head has
  // no pipeline (or it already passed) GitLab merges immediately instead, which
  // is why awaitHeadPipeline gates it first.
  if (auto) fields.push("merge_when_pipeline_succeeds=true");
  // GitLab refuses the merge (409) unless the source branch head is still this
  // commit, so a push landing after verification cannot be merged unverified.
  // Auto-merge pins the head its gate pipeline ran on the same way.
  const pin = sha ?? gate?.sha;
  if (pin !== undefined) rawFields.push(`sha=${pin}`);

  let merged: Json;
  try {
    merged = await glApi<Json>(mrPath(ctx, iid, "/merge"), {
      method: "PUT",
      fields,
      rawFields,
      stdinField:
        body !== undefined
          ? { name: "merge_commit_message", value: body }
          : undefined,
      ctx,
    });
  } catch (err) {
    // A moved head is the pin doing its job; report it as such rather than
    // letting mergeBlocker attribute it to whatever state the MR is in.
    if (
      pin !== undefined &&
      err instanceof AxiError &&
      /SHA does not match HEAD/i.test(err.message)
    ) {
      const r = repoFlag({ domain: "mr", action: "merge", repo: ctx });
      throw new AxiError(
        sha !== undefined
          ? `Merge request !${iid} was not merged: its source branch head is not the pinned ${sha} (${err.message})`
          : `Merge request !${iid} was not set to auto-merge: its source branch moved past ${pin}, the head pipeline ${gate?.id} ran on (${err.message})`,
        "CONFLICT",
        [
          sha !== undefined
            ? `Run \`glab-axi mr checks ${iid}${r}\` to verify the new head, then merge again with --sha <new-head>`
            : `Re-run \`glab-axi mr merge ${iid} --auto${r}\` to gate on the new head's pipeline`,
        ],
      );
    }
    throw await explainMergeFailure(err, mergeSnapshot, iid, ctx);
  }
  const help = renderHelp(
    getSuggestions({ domain: "mr", action: "merge", id: iid, repo: ctx }),
  );
  const gated = gate ? { gated_pipeline: gate.id, gated_sha: gate.sha } : {};
  const gatedFields = gate ? [field("gated_pipeline"), field("gated_sha")] : [];

  // Auto-merge that didn't merge immediately: report the scheduled state rather
  // than a (nonexistent) merge commit.
  if (auto && (merged.state ?? "") !== "merged") {
    return renderOutput([
      renderDetail(
        "merge_request",
        {
          iid: merged.iid ?? iid,
          state: merged.state ?? "opened",
          auto_merge: "enabled",
          merge_when_pipeline_succeeds:
            merged.merge_when_pipeline_succeeds === true ? "yes" : "no",
          ...gated,
        },
        [
          field("iid"),
          field("state"),
          field("auto_merge"),
          field("merge_when_pipeline_succeeds"),
          ...gatedFields,
        ],
      ),
      help,
    ]);
  }

  return renderOutput([
    renderDetail(
      "merged",
      {
        iid: merged.iid ?? iid,
        state: merged.state ?? "merged",
        method: method ?? "merge",
        merge_commit_sha:
          merged.merge_commit_sha ?? merged.squash_commit_sha ?? null,
        ...gated,
      },
      [
        field("iid"),
        field("state"),
        field("method"),
        field("merge_commit_sha"),
        ...gatedFields,
      ],
    ),
    help,
  ]);
}

/** True when the given username already appears in an approvals payload. */
function isApprovedBy(approvals: Json, username: string | undefined): boolean {
  if (!username) return false;
  const approvers: Json[] = approvals?.approved_by ?? [];
  return approvers.some((entry) => entry?.user?.username === username);
}

async function mrApprove(args: string[], ctx?: RepoContext): Promise<string> {
  const iid = takeNumber(args, "merge request");

  // Idempotent: if the current user has already approved, this is a no-op.
  // Detect that up front via the approvals endpoint, because a repeat POST to
  // /approve surfaces as an auth-style error that mapGlError rewrites, leaving
  // no reliable "already approved" signal to key off afterwards.
  const me = await glApi<Json>("user", { ctx });
  const approvals = await glApi<Json>(mrPath(ctx, iid, "/approvals"), { ctx });
  if (isApprovedBy(approvals, me?.username)) {
    return renderOutput([
      renderDetail("merge_request", { iid, approved: "yes", already: true }, [
        field("iid"),
        field("approved"),
        field("already"),
      ]),
      renderHelp(
        getSuggestions({ domain: "mr", action: "approve", id: iid, repo: ctx }),
      ),
    ]);
  }

  const result = await glApi<Json>(mrPath(ctx, iid, "/approve"), {
    method: "POST",
    ctx,
  });
  return renderOutput([
    renderDetail(
      "approved",
      {
        iid,
        approvals:
          result.approved_by?.length ?? result.approvals_required ?? "ok",
      },
      [field("iid"), field("approvals")],
    ),
    renderHelp(
      getSuggestions({ domain: "mr", action: "approve", id: iid, repo: ctx }),
    ),
  ]);
}

async function mrUnapprove(args: string[], ctx?: RepoContext): Promise<string> {
  const iid = takeNumber(args, "merge request");

  // Idempotent, mirroring mrApprove: if the current user has no approval to
  // withdraw, this is a no-op rather than an error.
  const me = await glApi<Json>("user", { ctx });
  const approvals = await glApi<Json>(mrPath(ctx, iid, "/approvals"), { ctx });
  if (!isApprovedBy(approvals, me?.username)) {
    return renderOutput([
      renderDetail("merge_request", { iid, approved: "no", already: true }, [
        field("iid"),
        field("approved"),
        field("already"),
      ]),
      renderHelp(
        getSuggestions({
          domain: "mr",
          action: "unapprove",
          id: iid,
          repo: ctx,
        }),
      ),
    ]);
  }

  await glApi<Json>(mrPath(ctx, iid, "/unapprove"), { method: "POST", ctx });
  // GitLab's /unapprove returns no useful body, so read the approval state back
  // rather than asserting it: report what the server says, not what we asked for.
  const after = await glApi<Json>(mrPath(ctx, iid, "/approvals"), { ctx });
  return renderOutput([
    renderDetail(
      "unapproved",
      {
        iid,
        approvals: after?.approved_by?.length ?? 0,
        approved: after?.approved === true ? "yes" : "no",
      },
      [field("iid"), field("approvals"), field("approved")],
    ),
    renderHelp(
      getSuggestions({ domain: "mr", action: "unapprove", id: iid, repo: ctx }),
    ),
  ]);
}

async function mrComment(args: string[], ctx?: RepoContext): Promise<string> {
  const body = takeBody(args, { required: true });
  const iid = takeNumber(args, "merge request");
  await glApi<Json>(mrPath(ctx, iid, "/notes"), {
    method: "POST",
    stdinField: { name: "body", value: body ?? "" },
    ctx,
  });
  return renderOutput([
    renderDetail("commented", { iid, status: "ok" }, [
      field("iid"),
      field("status"),
    ]),
    renderHelp(
      getSuggestions({ domain: "mr", action: "comment", id: iid, repo: ctx }),
    ),
  ]);
}

/**
 * `mr checks <iid|url>` — the gh-axi `pr checks` read: the pipeline's aggregate
 * pass/fail/running counts + verdict, keyed on the MR. A thin wrapper over the
 * shared `ci status --mr` pipeline resolution and verdict bucketing.
 */
async function mrChecks(args: string[], ctx?: RepoContext): Promise<string> {
  const { iid, ctx: target } = resolveMrRef(args, ctx);
  const pipeline = await resolveMrPipeline(iid, target);
  const help = renderHelp(
    getSuggestions({ domain: "mr", action: "checks", id: iid, repo: target }),
  );
  // Whether a red pipeline actually blocks this MR's merge (project setting), so
  // the verdict's consequence is derivable from `mr checks` alone.
  const blocksLine = `pipeline_blocks_merge: ${await readPipelineBlocksMerge(target)}`;
  if (!pipeline) {
    return renderOutput([
      `checks: no pipeline found for merge request ${iid}`,
      blocksLine,
      help,
    ]);
  }
  const jobs = await fetchJobs(pipeline.id, target);
  return renderOutput([await renderSummary(jobs, target), blocksLine, help]);
}

/**
 * `mr diff <iid|url>` — the gh-axi `pr diff` read. Default is a bounded per-file
 * summary (path, status, +/- line counts) plus totals; `--full` emits the
 * complete reconstructed unified diff. Backed by the MR changes endpoint, whose
 * `overflow` flag marks a server-truncated diff on very large MRs.
 */
async function mrDiff(args: string[], ctx?: RepoContext): Promise<string> {
  const full = takeBoolFlag(args, "--full");
  const { iid, ctx: target } = resolveMrRef(args, ctx);
  const data = await glApi<Json>(mrPath(target, iid, "/changes"), {
    ctx: target,
  });
  const changes: Json[] = Array.isArray(data?.changes) ? data.changes : [];
  const overflow = data?.overflow === true;

  const nextSteps = getSuggestions({
    domain: "mr",
    action: "diff",
    id: iid,
    repo: target,
  });

  if (changes.length === 0) {
    return renderOutput([
      `diff: no file changes found for merge request ${iid}`,
      renderHelp(nextSteps),
    ]);
  }

  let additions = 0;
  let deletions = 0;
  const files = changes.map((c) => {
    const counts = countDiffLines(c.diff);
    additions += counts.additions;
    deletions += counts.deletions;
    return { path: changePath(c), status: changeStatus(c), ...counts };
  });
  const plural = files.length === 1 ? "" : "s";
  const summary = `diff: ${files.length} file${plural} changed, +${additions} -${deletions}${overflow ? " (server-truncated: very large MR)" : ""}`;

  if (full) {
    const patch = changes.map(fileDiff).join("\n");
    const envelope: Record<string, Json> = {
      iid,
      files_changed: files.length,
      additions,
      deletions,
      diff: patch,
    };
    if (overflow) envelope.truncated = true;
    return renderOutput([
      renderDetail("merge_request_diff", envelope, [
        field("iid"),
        field("files_changed"),
        field("additions"),
        field("deletions"),
        ...(overflow ? [field("truncated")] : []),
        field("diff"),
      ]),
      renderHelp(nextSteps),
    ]);
  }

  const help = renderHelp([
    `Run \`glab-axi mr diff ${iid} --full${repoFlag({ domain: "mr", action: "diff", repo: target })}\` for the complete unified diff`,
    ...nextSteps,
  ]);
  return renderOutput([
    summary,
    renderList("files", files, [
      field("path"),
      field("status"),
      field("additions"),
      field("deletions"),
    ]),
    help,
  ]);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export async function mrCommand(
  args: string[],
  ctx?: RepoContext,
): Promise<string> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "list":
      return mrList(rest, ctx);
    case "view":
      return mrView(rest, ctx);
    case "create":
      return mrCreate(rest, ctx);
    case "update":
    case "edit":
      return mrUpdate(rest, ctx);
    case "merge":
      return mrMerge(rest, ctx);
    case "approve":
      return mrApprove(rest, ctx);
    case "unapprove":
      return mrUnapprove(rest, ctx);
    case "checks":
      return mrChecks(rest, ctx);
    case "diff":
      return mrDiff(rest, ctx);
    case "comment":
      return mrComment(rest, ctx);
    case "--help":
    case "-h":
    case "help":
    case undefined:
      return MR_HELP;
    default:
      return refuseSubcommand("mr", sub, MR_HELP);
  }
}
