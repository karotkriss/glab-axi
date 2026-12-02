import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the gl executor so no real glab/network/jq is touched.
vi.mock("../src/gl.js", () => {
  const glApi = vi.fn();
  return {
    glApi,
    // `glApiList` is `glApi` plus GitLab's X-Total header. Delegate so the path
    // and rendering assertions below stay meaningful, and override it per-test
    // to exercise the total. Real header parsing is covered in gl.test.ts.
    glApiList: vi.fn(async (path: string, opts?: unknown) => ({
      data: (await glApi(path, opts)) ?? [],
      total: null,
    })),
    glRaw: vi.fn(),
    glApiResult: vi.fn(),
    runJq: vi.fn(),
    projectId: (ctx?: { project: string }) =>
      ctx ? encodeURIComponent(ctx.project) : "{project}",
    requireProject: (ctx?: { project: string }) => {
      if (!ctx) throw new Error("no project");
      return encodeURIComponent(ctx.project);
    },
    errorBody: (result: { stderr: string; stdout: string }) =>
      [result.stderr, result.stdout].filter(Boolean).join("\n"),
  };
});

// The --auto pipeline gate and the rebase poll wait between reads; resolve the
// delay at once so the tests exercise the loop, not the clock.
vi.mock("../src/sleep.js", () => ({
  sleep: vi.fn().mockResolvedValue(undefined),
}));

import { mrCommand } from "../src/commands/mr.js";
import { glApi, glApiResult, runJq } from "../src/gl.js";
import { AxiError, exitCodeForError, mapGlError } from "../src/errors.js";
import type { RepoContext } from "../src/context.js";

const glApiMock = glApi as unknown as ReturnType<typeof vi.fn>;
const glApiResultMock = glApiResult as unknown as ReturnType<typeof vi.fn>;
const runJqMock = runJq as unknown as ReturnType<typeof vi.fn>;
const ctx: RepoContext = {
  host: "gitlab.example.com",
  project: "group/project",
  source: "flag",
};
const PID = encodeURIComponent("group/project");

beforeEach(() => {
  glApiMock.mockReset();
  glApiResultMock.mockReset();
  runJqMock.mockReset();
});

function mr(overrides: Record<string, unknown> = {}) {
  return {
    iid: 42,
    title: "Add feature",
    state: "opened",
    draft: false,
    source_branch: "feature",
    target_branch: "main",
    detailed_merge_status: "mergeable",
    author: { username: "alice" },
    user_notes_count: 2,
    description: "MR body",
    web_url: "https://gitlab.example.com/group/project/-/merge_requests/42",
    head_pipeline: { status: "success" },
    has_conflicts: false,
    ...overrides,
  };
}

describe("mr list", () => {
  it("requests opened MRs and renders a TOON list with a count", async () => {
    glApiMock.mockResolvedValueOnce([mr(), mr({ iid: 43, title: "Second" })]);
    const out = await mrCommand(["list"], ctx);
    const path = glApiMock.mock.calls[0][0] as string;
    expect(path).toContain(`projects/${PID}/merge_requests`);
    expect(path).toContain("state=opened");
    expect(path).toContain("per_page=30");
    expect(out).toContain("count: 2");
    expect(out).toContain("merge_requests[2]");
    expect(out).toContain("alice");
  });

  it("passes --source-branch as source_branch (find-by-branch)", async () => {
    glApiMock.mockResolvedValueOnce([mr()]);
    await mrCommand(["list", "--source-branch", "feature"], ctx);
    expect(glApiMock.mock.calls[0][0]).toContain("source_branch=feature");
  });

  it("accepts --head as an alias for --source-branch", async () => {
    glApiMock.mockResolvedValueOnce([mr()]);
    await mrCommand(["list", "--head", "feature"], ctx);
    expect(glApiMock.mock.calls[0][0]).toContain("source_branch=feature");
  });

  it("accepts --base as an alias for --target-branch", async () => {
    glApiMock.mockResolvedValueOnce([mr()]);
    await mrCommand(["list", "--base", "main"], ctx);
    expect(glApiMock.mock.calls[0][0]).toContain("target_branch=main");
  });

  it("maps --state open to opened and all drops the filter", async () => {
    glApiMock.mockResolvedValueOnce([]);
    await mrCommand(["list", "--state", "all"], ctx);
    expect(glApiMock.mock.calls[0][0]).not.toContain("state=");
  });

  it("gives a definitive empty state", async () => {
    glApiMock.mockResolvedValueOnce([]);
    const out = await mrCommand(["list"], ctx);
    expect(out).toContain("0 matching merge requests");
  });

  it("falls back to default limit on non-numeric --limit", async () => {
    glApiMock.mockResolvedValueOnce([]);
    await mrCommand(["list", "--limit", "abc"], ctx);
    expect(glApiMock.mock.calls[0][0]).toContain("per_page=30");
    expect(glApiMock.mock.calls[0][0]).not.toContain("per_page=NaN");
  });

  it("supports --fields extras", async () => {
    glApiMock.mockResolvedValueOnce([mr()]);
    const out = await mrCommand(
      ["list", "--fields", "source_branch,labels"],
      ctx,
    );
    expect(out).toContain("source_branch");
  });
});

describe("mr view", () => {
  it("renders default detail with truncated body and comment hint", async () => {
    glApiMock.mockResolvedValueOnce(mr());
    const out = await mrCommand(["view", "42"], ctx);
    expect(glApiMock.mock.calls[0][0]).toBe(
      `projects/${PID}/merge_requests/42`,
    );
    expect(out).toContain("merge_request");
    expect(out).toContain("use --comments");
  });

  it("--full surfaces detailed_merge_status and pipeline", async () => {
    glApiMock.mockResolvedValueOnce(mr());
    const out = await mrCommand(["view", "42", "--full"], ctx);
    expect(out).toContain("merge_status: mergeable");
    expect(out).toContain("pipeline: success");
  });

  it("--full exposes the head SHA from `sha`", async () => {
    glApiMock.mockResolvedValueOnce(mr({ sha: "abc1234def" }));
    const out = await mrCommand(["view", "42", "--full"], ctx);
    expect(out).toContain("head_sha: abc1234def");
  });

  it("--full falls back to diff_refs.head_sha for the head SHA", async () => {
    glApiMock.mockResolvedValueOnce(
      mr({ sha: undefined, diff_refs: { head_sha: "fromdiffrefs" } }),
    );
    const out = await mrCommand(["view", "42", "--full"], ctx);
    expect(out).toContain("head_sha: fromdiffrefs");
  });

  it("emits a machine-readable state", async () => {
    glApiMock.mockResolvedValueOnce(mr({ state: "merged" }));
    const out = await mrCommand(["view", "42"], ctx);
    expect(out).toContain("state: merged");
  });

  it("resolves an MR URL to its iid", async () => {
    glApiMock.mockResolvedValueOnce(mr());
    await mrCommand(
      ["view", "https://gitlab.example.com/group/project/-/merge_requests/42"],
      ctx,
    );
    expect(glApiMock.mock.calls[0][0]).toBe(
      `projects/${PID}/merge_requests/42`,
    );
  });

  it("derives project/host from the URL when no -R flag is given", async () => {
    glApiMock.mockResolvedValueOnce(mr());
    // No ctx: the URL's own namespace must target the request.
    await mrCommand([
      "view",
      "https://gitlab.example.com/team/sub/app/-/merge_requests/7",
    ]);
    expect(glApiMock.mock.calls[0][0]).toBe(
      `projects/${encodeURIComponent("team/sub/app")}/merge_requests/7`,
    );
  });

  it("--comments fetches notes and filters system notes", async () => {
    glApiMock.mockResolvedValueOnce(mr());
    glApiMock.mockResolvedValueOnce([
      {
        author: { username: "bob" },
        body: "looks good",
        created_at: "x",
        system: false,
      },
      {
        author: { username: "sys" },
        body: "changed",
        created_at: "y",
        system: true,
      },
    ]);
    const out = await mrCommand(["view", "42", "--comments"], ctx);
    expect(glApiMock.mock.calls[1][0]).toContain("/notes");
    expect(out).toContain("bob");
    expect(out).not.toContain("sys");
  });
});

describe("mr create", () => {
  it("requires --title", async () => {
    await expect(
      mrCommand(["create", "--source-branch", "x"], ctx),
    ).rejects.toThrow("--title is required");
  });

  it("requires --source-branch", async () => {
    await expect(mrCommand(["create", "--title", "x"], ctx)).rejects.toThrow(
      "--source-branch is required",
    );
  });

  it("defaults target_branch to the project default branch", async () => {
    glApiMock.mockResolvedValueOnce({ default_branch: "develop" }); // project lookup
    glApiMock.mockResolvedValueOnce(mr({ iid: 7 })); // create
    await mrCommand(["create", "--title", "T", "--source-branch", "f"], ctx);
    const createCall = glApiMock.mock.calls[1];
    expect(createCall[1].rawFields).toContain("target_branch=develop");
    expect(createCall[1].rawFields).toContain("source_branch=f");
    expect(createCall[1].method).toBe("POST");
  });

  it("prefixes Draft: when --draft is set", async () => {
    glApiMock.mockResolvedValueOnce(mr({ iid: 7 })); // create (target provided)
    await mrCommand(
      [
        "create",
        "--title",
        "T",
        "--source-branch",
        "f",
        "--target-branch",
        "main",
        "--draft",
      ],
      ctx,
    );
    const createCall = glApiMock.mock.calls[0];
    expect(createCall[1].rawFields).toContain("title=Draft: T");
  });
});

const OLD_HEAD = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);
const MERGE_REF = "c".repeat(40);

/** An MR whose head pipeline ran on its current head. */
function gatedMr(overrides: Record<string, unknown> = {}) {
  return mr({
    sha: NEW_HEAD,
    head_pipeline: { id: 101, sha: NEW_HEAD, status: "pending" },
    ...overrides,
  });
}

describe("mr merge", () => {
  it("combines a full MR URL's project with an explicit host-only selector", async () => {
    glApiMock.mockResolvedValueOnce(
      mr({ iid: 7, state: "merged", merged_by: { username: "alice" } }),
    );
    await mrCommand(
      ["merge", "https://gitlab.example.com/team/app/-/merge_requests/7"],
      {
        host: "override.example.com",
        source: "flag",
        hostSource: "flag",
      },
    );
    expect(glApiMock.mock.calls[0][0]).toBe(
      `projects/${encodeURIComponent("team/app")}/merge_requests/7`,
    );
    expect(glApiMock.mock.calls[0][1].ctx).toMatchObject({
      host: "override.example.com",
      project: "team/app",
    });
  });

  it("keeps an explicit host override when the project came from git", async () => {
    glApiMock.mockResolvedValueOnce(
      mr({ iid: 7, state: "merged", merged_by: { username: "alice" } }),
    );
    await mrCommand(
      ["merge", "https://gitlab.example.com/team/app/-/merge_requests/7"],
      {
        host: "override.example.com",
        project: "cwd/project",
        source: "git",
        hostSource: "flag",
      },
    );
    expect(glApiMock.mock.calls[0][0]).toBe(
      `projects/${encodeURIComponent("team/app")}/merge_requests/7`,
    );
    expect(glApiMock.mock.calls[0][1].ctx).toMatchObject({
      host: "override.example.com",
      project: "team/app",
    });
  });

  it("rejects a URL-like reference without a scheme before merging", async () => {
    await expect(
      mrCommand(
        ["merge", "gitlab.example.com/team/app/-/merge_requests/7"],
        ctx,
      ),
    ).rejects.toThrow("Missing merge request number");
    expect(glApiMock).not.toHaveBeenCalled();
  });

  it("is idempotent when already merged", async () => {
    glApiMock.mockResolvedValueOnce(
      mr({ state: "merged", merged_by: { username: "alice" } }),
    );
    const out = await mrCommand(["merge", "42"], ctx);
    expect(out).toContain("already: true");
    // Only the state GET — no merge PUT.
    expect(glApiMock.mock.calls.length).toBe(1);
  });

  it("--sha keeps the already-merged no-op when the merged head is the pin", async () => {
    const head = "a".repeat(40);
    glApiMock.mockResolvedValueOnce(mr({ state: "merged", sha: head }));
    const out = await mrCommand(["merge", "42", "--sha", head], ctx);
    expect(out).toContain("already: true");
    expect(glApiMock.mock.calls.length).toBe(1);
  });

  it("--sha fails with CONFLICT when the MR was merged at a different head", async () => {
    const pinned = "a".repeat(40);
    const merged = "b".repeat(40);
    glApiMock.mockResolvedValueOnce(mr({ state: "merged", sha: merged }));
    const err = (await mrCommand(["merge", "42", "--sha", pinned], ctx).catch(
      (e: unknown) => e,
    )) as AxiError;
    expect(err.code).toBe("CONFLICT");
    expect(exitCodeForError(err)).not.toBe(0);
    expect(err.message).toContain(pinned);
    expect(err.message).toContain(merged);
    expect(glApiMock.mock.calls.length).toBe(1);
  });

  it("squash sets squash=true on the merge call", async () => {
    glApiMock.mockResolvedValueOnce(mr()); // state check
    glApiMock.mockResolvedValueOnce(mr({ state: "merged" })); // merge
    await mrCommand(["merge", "42", "--squash"], ctx);
    const mergeCall = glApiMock.mock.calls[1];
    expect(mergeCall[0]).toContain("/merge");
    expect(mergeCall[1].fields).toContain("squash=true");
  });

  it("--sha pins the merge to the verified head commit", async () => {
    const head = "a".repeat(40);
    glApiMock.mockResolvedValueOnce(mr()); // state check
    glApiMock.mockResolvedValueOnce(mr({ state: "merged" })); // merge
    await mrCommand(["merge", "42", "--sha", head], ctx);
    const mergeCall = glApiMock.mock.calls[1];
    expect(mergeCall[0]).toContain("/merge");
    expect(mergeCall[1].rawFields).toContain(`sha=${head}`);
  });

  it("--sha fails with CONFLICT when a push moved the head, never merging", async () => {
    const pinned = "a".repeat(40);
    glApiMock.mockResolvedValueOnce(
      mr({ detailed_merge_status: "ci_still_running" }),
    );
    glApiMock.mockRejectedValueOnce(
      new AxiError(
        `SHA does not match HEAD of source branch: ${"b".repeat(40)}`,
        "CONFLICT",
      ),
    );
    const err = (await mrCommand(["merge", "42", "--sha", pinned], ctx).catch(
      (e: unknown) => e,
    )) as AxiError;
    expect(err.code).toBe("CONFLICT");
    // The moved head is reported as such, not as the pipeline still running.
    expect(err.message).toContain(`not the pinned ${pinned}`);
    expect(err.message).not.toContain("pipeline");
    expect(err.suggestions.join("\n")).toContain("glab-axi mr checks 42");
  });

  it("--sha reports a moved head as CONFLICT even when the new head contains 401", async () => {
    const pinned = "a".repeat(40);
    const moved = "b401".padEnd(40, "c");
    glApiMock.mockResolvedValueOnce(mr());
    glApiMock.mockRejectedValueOnce(
      mapGlError(
        `PUT .../merge: 409 Conflict (HTTP 409)\n{"message":"SHA does not match HEAD of source branch: ${moved}"}`,
        1,
      ),
    );
    const err = (await mrCommand(["merge", "42", "--sha", pinned], ctx).catch(
      (e: unknown) => e,
    )) as AxiError;
    expect(err.code).toBe("CONFLICT");
    expect(err.message).toContain(`not the pinned ${pinned}`);
    expect(err.message).toContain(moved);
  });

  it("rejects a --sha that is not a full commit SHA before any request", async () => {
    await expect(
      mrCommand(["merge", "42", "--sha", "abc1234"], ctx),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(glApiMock).not.toHaveBeenCalled();
  });

  it("rejects an uppercase --sha, since GitLab compares the head case-sensitively", async () => {
    await expect(
      mrCommand(["merge", "42", "--sha", "A".repeat(40)], ctx),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(glApiMock).not.toHaveBeenCalled();
  });

  it("refuses --sha with --rebase, since the rebase replaces the head", async () => {
    await expect(
      mrCommand(["merge", "42", "--rebase", "--sha", "a".repeat(40)], ctx),
    ).rejects.toThrow("--sha cannot be combined with --rebase");
    expect(glApiMock).not.toHaveBeenCalled();
  });

  it("rebase rebases, polls, then merges", async () => {
    glApiMock.mockResolvedValueOnce(mr()); // state check
    glApiMock.mockResolvedValueOnce({}); // rebase PUT
    glApiMock.mockResolvedValueOnce(mr({ rebase_in_progress: false })); // poll
    glApiMock.mockResolvedValueOnce(mr({ state: "merged" })); // merge
    const out = await mrCommand(["merge", "42", "--rebase"], ctx);
    expect(glApiMock.mock.calls[1][0]).toContain("/rebase");
    expect(glApiMock.mock.calls[3][0]).toContain("/merge");
    expect(out).toContain("merged");
  });

  it("diagnoses a post-rebase merge failure from the settled state, not the pre-rebase snapshot", async () => {
    // Pre-rebase GET still needs a rebase; the poll settles onto a DIFFERENT
    // blocker (missing approvals) after the rebase actually completes.
    glApiMock.mockResolvedValueOnce(
      mr({ detailed_merge_status: "need_rebase" }),
    ); // state check
    glApiMock.mockResolvedValueOnce({}); // rebase PUT
    glApiMock.mockResolvedValueOnce(
      mr({ rebase_in_progress: false, detailed_merge_status: "not_approved" }),
    ); // poll (settled, post-rebase)
    glApiMock.mockRejectedValueOnce(
      new AxiError("Branch cannot be merged", "VALIDATION_ERROR"),
    ); // merge PUT still refused
    const err = await mrCommand(["merge", "42", "--rebase"], ctx).catch(
      (e) => e as AxiError,
    );
    expect(err).toBeInstanceOf(AxiError);
    expect((err as AxiError).message).toContain(
      "has not met its required approvals",
    );
    expect((err as AxiError).message).not.toContain("needs a rebase");
  });

  // GitLab refuses a conflicted merge with HTTP 405, which carries no cause and
  // no path, so `mapGlError` can only call it UNKNOWN. The verb layer knows both
  // and must supply the code. Verbatim live output, gitlab.com 2026-07-15.
  const merge405 = () =>
    mapGlError(
      'glab: 405 Method Not Allowed (HTTP 405)\n{"message":"405 Method Not Allowed"}',
      1,
    );

  it("types a conflicted merge as CONFLICT, not UNKNOWN", async () => {
    expect(merge405().code).toBe("UNKNOWN"); // what the status alone can prove
    glApiMock.mockResolvedValueOnce(
      mr({ detailed_merge_status: "conflict", has_conflicts: true }),
    ); // state check
    glApiMock.mockRejectedValueOnce(merge405()); // merge PUT refused
    const err = (await mrCommand(["merge", "42"], ctx).catch(
      (e) => e,
    )) as AxiError;
    expect(err.code).toBe("CONFLICT");
    expect(err.message).toContain("has conflicts with");
    // Same conflict, same command: --rebase already reports CONFLICT, so the
    // plain path must agree rather than exit differently on an unrelated flag.
    expect(exitCodeForError(err)).toBe(1);
  });

  it("keeps a non-conflict blocker's own code rather than calling it CONFLICT", async () => {
    glApiMock.mockResolvedValueOnce(
      mr({ detailed_merge_status: "not_approved" }),
    );
    glApiMock.mockRejectedValueOnce(merge405());
    const err = (await mrCommand(["merge", "42"], ctx).catch(
      (e) => e,
    )) as AxiError;
    expect(err.code).toBe("UNKNOWN");
    expect(err.message).toContain("has not met its required approvals");
  });

  it("rejects more than one merge method", async () => {
    await expect(
      mrCommand(["merge", "42", "--squash", "--rebase"], ctx),
    ).rejects.toThrow("only one merge method");
  });

  it("--auto sets merge_when_pipeline_succeeds and reports the scheduled state", async () => {
    glApiMock.mockResolvedValueOnce(gatedMr()); // state check
    glApiMock.mockResolvedValueOnce(
      mr({ state: "opened", merge_when_pipeline_succeeds: true }),
    ); // merge PUT
    const out = await mrCommand(["merge", "42", "--auto"], ctx);
    const mergeCall = glApiMock.mock.calls[1];
    expect(mergeCall[0]).toContain("/merge");
    expect(mergeCall[1].fields).toContain("merge_when_pipeline_succeeds=true");
    expect(out).toContain("auto_merge: enabled");
    expect(out).toContain("merge_when_pipeline_succeeds: yes");
    expect(out).not.toContain("merge_commit_sha");
  });

  it("--auto merges immediately when GitLab reports the MR merged", async () => {
    glApiMock.mockResolvedValueOnce(gatedMr()); // state check
    glApiMock.mockResolvedValueOnce(
      mr({ state: "merged", merge_commit_sha: "abc123" }),
    ); // merge PUT merged right away
    const out = await mrCommand(["merge", "42", "--auto"], ctx);
    expect(out).toContain("merged");
    expect(out).toContain("abc123");
  });

  it("--auto combines with --squash", async () => {
    glApiMock.mockResolvedValueOnce(gatedMr()); // state check
    glApiMock.mockResolvedValueOnce(mr({ state: "opened" })); // merge PUT
    await mrCommand(["merge", "42", "--auto", "--squash"], ctx);
    const fields = glApiMock.mock.calls[1][1].fields;
    expect(fields).toContain("squash=true");
    expect(fields).toContain("merge_when_pipeline_succeeds=true");
  });

  it("--auto reports the head pipeline it is gated on and pins the merge to its sha", async () => {
    glApiMock.mockResolvedValueOnce(gatedMr()); // state check
    glApiMock.mockResolvedValueOnce(mr({ state: "opened" })); // merge PUT
    const out = await mrCommand(["merge", "42", "--auto"], ctx);
    expect(glApiMock.mock.calls[1][1].rawFields).toContain(`sha=${NEW_HEAD}`);
    expect(out).toContain("gated_pipeline: 101");
    expect(out).toContain(`gated_sha: ${NEW_HEAD}`);
  });

  it("--auto right after a force-push waits for the new head's pipeline instead of merging the untested head", async () => {
    // The MR already moved to the force-pushed head, but its head_pipeline is
    // still the one that passed on the pre-push head: GitLab sees no pipeline
    // for the new head and would merge it at once.
    const stale = mr({
      sha: NEW_HEAD,
      head_pipeline: { id: 100, sha: OLD_HEAD, status: "success" },
    });
    glApiMock.mockResolvedValueOnce(stale); // state check
    glApiMock.mockResolvedValueOnce({ builds_access_level: "enabled" }); // project
    glApiMock.mockResolvedValueOnce(stale); // poll 1: no pipeline yet
    glApiMock.mockResolvedValueOnce(gatedMr()); // poll 2: pipeline created
    glApiMock.mockResolvedValueOnce(
      mr({ state: "opened", merge_when_pipeline_succeeds: true }),
    ); // merge PUT
    const out = await mrCommand(["merge", "42", "--auto"], ctx);
    const paths = glApiMock.mock.calls.map((c) => c[0]);
    expect(paths.filter((p) => p.endsWith("/merge"))).toHaveLength(1);
    expect(paths.at(-1)).toBe(`projects/${PID}/merge_requests/42/merge`);
    expect(glApiMock.mock.calls.at(-1)![1].rawFields).toContain(
      `sha=${NEW_HEAD}`,
    );
    expect(out).toContain("auto_merge: enabled");
    expect(out).toContain("gated_pipeline: 101");
    expect(out).toContain(`gated_sha: ${NEW_HEAD}`);
  });

  it("--auto refuses without merging when no pipeline appears on the new head", async () => {
    const stale = mr({
      sha: NEW_HEAD,
      head_pipeline: { id: 100, sha: OLD_HEAD, status: "success" },
    });
    glApiMock.mockResolvedValue(stale);
    const err = await mrCommand(["merge", "42", "--auto"], ctx).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AxiError);
    expect((err as AxiError).code).toBe("TIMEOUT");
    expect((err as AxiError).message).toContain(NEW_HEAD);
    expect((err as AxiError).suggestions.join("\n")).toContain(
      "glab-axi mr checks 42",
    );
    expect((err as AxiError).suggestions.join("\n")).toContain(
      `glab-axi mr merge 42 --sha ${NEW_HEAD}`,
    );
    expect(
      glApiMock.mock.calls.some((c) => String(c[0]).endsWith("/merge")),
    ).toBe(false);
  });

  it("--auto waits for a first pipeline when the project requires one to merge", async () => {
    const fresh = mr({ sha: NEW_HEAD, head_pipeline: null });
    glApiMock.mockImplementation(async (path: string) => {
      if (path === `projects/${PID}/merge_requests/42/pipelines?per_page=1`)
        return [];
      if (path === `projects/${PID}/pipelines?per_page=1`) return [];
      if (path === `projects/${PID}`)
        return { only_allow_merge_if_pipeline_succeeds: true };
      if (path.endsWith("/merge")) return mr({ state: "opened" });
      return glApiMock.mock.calls.filter((c) => c[0] === path).length > 1
        ? gatedMr()
        : fresh;
    });
    const out = await mrCommand(["merge", "42", "--auto"], ctx);
    expect(out).toContain("gated_pipeline: 101");
  });

  it("--auto waits for a new MR's first pipeline in a project that runs pipelines", async () => {
    // push, `mr create`, then `mr merge --auto` at once: GitLab has not created
    // the MR's first pipeline yet and the project does not require one, but
    // the project has run pipelines before, so merging now skips CI.
    const fresh = mr({ sha: NEW_HEAD, head_pipeline: null });
    glApiMock.mockImplementation(async (path: string) => {
      if (path === `projects/${PID}/merge_requests/42/pipelines?per_page=1`)
        return [];
      if (path === `projects/${PID}/pipelines?per_page=1`)
        return [{ id: 7, sha: OLD_HEAD, ref: "main", status: "success" }];
      if (path === `projects/${PID}`)
        return { only_allow_merge_if_pipeline_succeeds: false };
      if (path.endsWith("/merge")) return mr({ state: "opened" });
      return glApiMock.mock.calls.filter((c) => c[0] === path).length > 2
        ? gatedMr()
        : fresh;
    });
    const out = await mrCommand(["merge", "42", "--auto"], ctx);
    const put = glApiMock.mock.calls.find((c) => c[0].endsWith("/merge"))!;
    expect(put[1].rawFields).toContain(`sha=${NEW_HEAD}`);
    expect(out).toContain("gated_pipeline: 101");
    expect(out).toContain(`gated_sha: ${NEW_HEAD}`);
  });

  it("--auto merges at once in a project with CI/CD turned off, whose pipeline lists are forbidden", async () => {
    glApiMock.mockImplementation(async (path: string) => {
      if (path.includes("/pipelines"))
        throw new AxiError("403 Forbidden", "FORBIDDEN");
      if (path === `projects/${PID}`)
        return {
          builds_access_level: "disabled",
          only_allow_merge_if_pipeline_succeeds: false,
        };
      if (path.endsWith("/merge"))
        return mr({ state: "merged", merge_commit_sha: "abc123" });
      return mr({ sha: NEW_HEAD, head_pipeline: null });
    });
    const out = await mrCommand(["merge", "42", "--auto"], ctx);
    const put = glApiMock.mock.calls.find((c) => c[0].endsWith("/merge"))!;
    expect(put[1].rawFields).not.toContain(`sha=${NEW_HEAD}`);
    expect(out).toContain("abc123");
    expect(out).not.toContain("gated_pipeline");
  });

  it("--auto keeps merging at once in a project that has never run a pipeline", async () => {
    glApiMock.mockImplementation(async (path: string) => {
      if (path === `projects/${PID}/merge_requests/42/pipelines?per_page=1`)
        return [];
      if (path === `projects/${PID}/pipelines?per_page=1`) return [];
      if (path === `projects/${PID}`)
        return { only_allow_merge_if_pipeline_succeeds: false };
      if (path.endsWith("/merge"))
        return mr({ state: "merged", merge_commit_sha: "abc123" });
      return mr({ sha: NEW_HEAD, head_pipeline: null });
    });
    const out = await mrCommand(["merge", "42", "--auto"], ctx);
    const put = glApiMock.mock.calls.find((c) => c[0].endsWith("/merge"))!;
    expect(put[1].rawFields).not.toContain(`sha=${NEW_HEAD}`);
    expect(out).toContain("abc123");
    expect(out).not.toContain("gated_pipeline");
  });

  it("--auto accepts a merged-results pipeline whose merge commit carries the head", async () => {
    glApiResultMock.mockImplementation(async (path: string) =>
      path === `projects/${PID}/repository/commits/${MERGE_REF}`
        ? {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              id: MERGE_REF,
              parent_ids: [OLD_HEAD, NEW_HEAD],
            }),
          }
        : { exitCode: 1, stderr: "404 Not Found", stdout: "" },
    );
    glApiMock.mockImplementation(async (path: string) => {
      if (path.endsWith("/merge")) return mr({ state: "opened" });
      return mr({
        sha: NEW_HEAD,
        head_pipeline: {
          id: 102,
          sha: MERGE_REF,
          ref: "refs/merge-requests/42/merge",
          status: "running",
        },
      });
    });
    const out = await mrCommand(["merge", "42", "--auto"], ctx);
    expect(out).toContain("gated_pipeline: 102");
    expect(out).toContain(`gated_sha: ${NEW_HEAD}`);
  });

  it("--auto keeps waiting, then refuses, when a stale merged-results pipeline's merge commit is gone", async () => {
    glApiResultMock.mockResolvedValue({
      exitCode: 1,
      stderr: "404 Commit Not Found",
      stdout: "",
    });
    glApiMock.mockImplementation(async (path: string) => {
      if (path === `projects/${PID}`) return { builds_access_level: "enabled" };
      if (path.endsWith("/merge")) return mr({ state: "merged" });
      return mr({
        sha: NEW_HEAD,
        head_pipeline: {
          id: 100,
          sha: MERGE_REF,
          ref: "refs/merge-requests/42/merge",
          status: "success",
        },
      });
    });
    const err = await mrCommand(["merge", "42", "--auto"], ctx).catch(
      (e: unknown) => e,
    );
    expect((err as AxiError).code).toBe("TIMEOUT");
    expect(
      glApiMock.mock.calls.some((c) => String(c[0]).endsWith("/merge")),
    ).toBe(false);
  });

  it("--auto --sha fails with CONFLICT at once when the pinned sha is not the current head", async () => {
    glApiMock.mockImplementation(async (path: string) => {
      if (path.endsWith("/merge")) return mr({ state: "merged" });
      if (path === `projects/${PID}/pipelines?per_page=1`)
        return [{ id: 7, sha: OLD_HEAD, ref: "main", status: "success" }];
      if (path.endsWith("/pipelines?per_page=1")) return [];
      return mr({ sha: NEW_HEAD, head_pipeline: null });
    });
    const err = await mrCommand(
      ["merge", "42", "--auto", "--sha", OLD_HEAD],
      ctx,
    ).catch((e: unknown) => e);
    expect((err as AxiError).code).toBe("CONFLICT");
    expect((err as AxiError).message).toContain(OLD_HEAD);
    expect((err as AxiError).suggestions.join("\n")).not.toContain(
      `--sha ${NEW_HEAD}`,
    );
    expect(
      glApiMock.mock.calls.some((c) => String(c[0]).endsWith("/merge")),
    ).toBe(false);
    expect(
      glApiMock.mock.calls.filter(
        (c) => c[0] === `projects/${PID}/merge_requests/42`,
      ),
    ).toHaveLength(1);
  });

  it("--auto fails with CONFLICT when the head moves past the gated sha before the merge", async () => {
    glApiMock.mockResolvedValueOnce(gatedMr()); // state check
    glApiMock.mockRejectedValueOnce(
      new AxiError("SHA does not match HEAD of source branch", "CONFLICT"),
    ); // merge PUT
    const err = await mrCommand(["merge", "42", "--auto"], ctx).catch(
      (e: unknown) => e,
    );
    expect((err as AxiError).code).toBe("CONFLICT");
    expect((err as AxiError).message).toContain(NEW_HEAD);
    expect((err as AxiError).suggestions.join("\n")).toContain(
      "glab-axi mr merge 42 --auto",
    );
  });

  it("rejects --auto combined with --rebase", async () => {
    await expect(
      mrCommand(["merge", "42", "--auto", "--rebase"], ctx),
    ).rejects.toThrow("cannot be combined with --auto");
    // Rejected before any API call.
    expect(glApiMock.mock.calls.length).toBe(0);
  });
});

describe("mr list/view --json and --jq", () => {
  it("list --json prints the raw JSON response verbatim (no TOON)", async () => {
    const raw = JSON.stringify([{ iid: 42, state: "opened" }]);
    glApiResultMock.mockResolvedValueOnce({
      stdout: raw,
      stderr: "",
      exitCode: 0,
    });
    const out = await mrCommand(["list", "--json"], ctx);
    expect(out).toBe(raw);
    // Took the raw glApiResult path, not the parsed/TOON glApi path.
    expect(glApiMock).not.toHaveBeenCalled();
    expect(glApiResultMock.mock.calls[0][0]).toContain(
      `projects/${PID}/merge_requests`,
    );
  });

  it("list --jq runs jq over the raw response", async () => {
    glApiResultMock.mockResolvedValueOnce({
      stdout: "[{}]",
      stderr: "",
      exitCode: 0,
    });
    runJqMock.mockResolvedValueOnce({
      stdout: "42\n43\n",
      stderr: "",
      exitCode: 0,
    });
    const out = await mrCommand(["list", "--jq", ".[].iid"], ctx);
    expect(runJqMock.mock.calls[0][1]).toBe(".[].iid");
    expect(out).toBe("42\n43");
    expect(glApiMock).not.toHaveBeenCalled();
  });

  it("view --json returns the raw MR object", async () => {
    const raw = JSON.stringify({ iid: 42, detailed_merge_status: "mergeable" });
    glApiResultMock.mockResolvedValueOnce({
      stdout: raw,
      stderr: "",
      exitCode: 0,
    });
    const out = await mrCommand(["view", "42", "--json"], ctx);
    expect(out).toBe(raw);
    expect(glApiResultMock.mock.calls[0][0]).toBe(
      `projects/${PID}/merge_requests/42`,
    );
    expect(glApiMock).not.toHaveBeenCalled();
  });

  it("view --jq filters the raw MR object", async () => {
    glApiResultMock.mockResolvedValueOnce({
      stdout: "{}",
      stderr: "",
      exitCode: 0,
    });
    runJqMock.mockResolvedValueOnce({
      stdout: "mergeable\n",
      stderr: "",
      exitCode: 0,
    });
    const out = await mrCommand(
      ["view", "42", "--jq", ".detailed_merge_status"],
      ctx,
    );
    expect(out).toBe("mergeable");
  });

  it("rejects --jq without an expression", async () => {
    await expect(mrCommand(["view", "42", "--jq"], ctx)).rejects.toThrow(
      "requires an expression",
    );
    expect(glApiResultMock).not.toHaveBeenCalled();
  });

  it("maps a jq program error to a validation error", async () => {
    glApiResultMock.mockResolvedValueOnce({
      stdout: "{}",
      stderr: "",
      exitCode: 0,
    });
    runJqMock.mockResolvedValueOnce({
      stdout: "",
      stderr: "jq: error: syntax error",
      exitCode: 3,
    });
    await expect(mrCommand(["view", "42", "--jq", ".["], ctx)).rejects.toThrow(
      "syntax error",
    );
  });

  it("surfaces an API error on the --json path", async () => {
    glApiResultMock.mockResolvedValueOnce({
      stdout: "",
      stderr: "404 Not Found",
      exitCode: 1,
    });
    await expect(mrCommand(["view", "999", "--json"], ctx)).rejects.toThrow(
      "Resource not found",
    );
  });

  it("combines stdout and stderr for error mapping on the --json path", async () => {
    glApiResultMock.mockResolvedValueOnce({
      stdout: '{"message":"403 Forbidden"}',
      stderr: "request failed",
      exitCode: 1,
    });
    await expect(mrCommand(["view", "999", "--json"], ctx)).rejects.toThrow(
      "403 Forbidden",
    );
  });
});

describe("mr update", () => {
  it("--ready clears the Draft prefix and renders the final state", async () => {
    // No general updates; --ready re-GETs title then PUTs the cleaned title.
    glApiMock.mockResolvedValueOnce(mr({ title: "Draft: Add feature" })); // GET current
    glApiMock.mockResolvedValueOnce(mr({ title: "Add feature", draft: false })); // final PUT
    const out = await mrCommand(["update", "42", "--ready"], ctx);
    const finalPut = glApiMock.mock.calls[1];
    expect(finalPut[1].method).toBe("PUT");
    expect(finalPut[1].rawFields).toContain("title=Add feature");
    expect(out).toContain("Add feature");
    expect(out).not.toContain("Draft:");
  });

  it("--close sets state_event=close", async () => {
    glApiMock.mockResolvedValueOnce(mr({ state: "opened" })); // GET current
    glApiMock.mockResolvedValueOnce(mr({ state: "closed" })); // PUT
    await mrCommand(["update", "42", "--close"], ctx);
    expect(glApiMock.mock.calls[1][1].fields).toContain("state_event=close");
  });

  it("is idempotent: --close on an already-closed MR is a no-op", async () => {
    glApiMock.mockResolvedValueOnce(mr({ state: "closed" })); // GET current
    const out = await mrCommand(["update", "42", "--close"], ctx);
    // Only the GET — no PUT, no state_event re-issued.
    expect(glApiMock.mock.calls.length).toBe(1);
    expect(out).toContain("already: true");
  });

  it("is idempotent: --reopen on an already-open MR is a no-op", async () => {
    glApiMock.mockResolvedValueOnce(mr({ state: "opened" })); // GET current
    const out = await mrCommand(["update", "42", "--reopen"], ctx);
    expect(glApiMock.mock.calls.length).toBe(1);
    expect(out).toContain("already: true");
  });

  it("rejects contradictory --close and --reopen", async () => {
    await expect(
      mrCommand(["update", "42", "--close", "--reopen"], ctx),
    ).rejects.toThrow("only one of --close or --reopen");
  });

  it("rejects contradictory --ready and --draft", async () => {
    await expect(
      mrCommand(["update", "42", "--ready", "--draft"], ctx),
    ).rejects.toThrow("only one of --ready or --draft");
  });

  it("applies the Draft prefix to a provided --title when --draft is set", async () => {
    glApiMock.mockResolvedValueOnce(mr({ title: "New", draft: false })); // GET current
    glApiMock.mockResolvedValueOnce(mr({ title: "Draft: New", draft: true })); // PUT
    await mrCommand(["update", "42", "--title", "New", "--draft"], ctx);
    expect(glApiMock.mock.calls[1][1].rawFields).toContain("title=Draft: New");
  });

  it("takes the iid even when a numeric flag value precedes it", async () => {
    glApiMock.mockResolvedValueOnce(mr({ iid: 42, title: "old" })); // GET current
    glApiMock.mockResolvedValueOnce(mr({ iid: 42, title: "5" })); // PUT
    await mrCommand(["update", "--title", "5", "42"], ctx);
    expect(glApiMock.mock.calls[0][0]).toBe(
      `projects/${PID}/merge_requests/42`,
    );
    expect(glApiMock.mock.calls[1][1].rawFields).toContain("title=5");
  });
});

describe("mr unapprove", () => {
  it("POSTs /unapprove then reads the approval state back from the server", async () => {
    glApiMock
      .mockResolvedValueOnce({ username: "alice" }) // GET /user
      .mockResolvedValueOnce({ approved_by: [{ user: { username: "alice" } }] }) // GET /approvals
      .mockResolvedValueOnce({}) // POST /unapprove
      .mockResolvedValueOnce({ approved_by: [], approved: false }); // GET /approvals again
    const out = await mrCommand(["unapprove", "42"], ctx);
    const postCall = glApiMock.mock.calls.find(
      (c) => c[1]?.method === "POST" && String(c[0]).endsWith("/unapprove"),
    );
    expect(postCall).toBeTruthy();
    expect(out).toContain("unapproved:");
    expect(out).toContain("approved: no");
  });

  it("is a no-op when the current user has no approval to withdraw", async () => {
    glApiMock
      .mockResolvedValueOnce({ username: "alice" })
      .mockResolvedValueOnce({ approved_by: [] });
    const out = await mrCommand(["unapprove", "42"], ctx);
    expect(out).toContain("already: true");
    expect(glApiMock.mock.calls.length).toBe(2);
    expect(glApiMock.mock.calls.some((c) => c[1]?.method === "POST")).toBe(
      false,
    );
  });
});

describe("mr approve / comment", () => {
  it("approve POSTs to /approve after confirming the user has not approved", async () => {
    glApiMock.mockResolvedValueOnce({ username: "alice" }); // GET /user
    glApiMock.mockResolvedValueOnce({ approved_by: [] }); // GET /approvals
    glApiMock.mockResolvedValueOnce({
      approved_by: [{ user: { username: "alice" } }],
    }); // POST /approve
    const out = await mrCommand(["approve", "42"], ctx);
    const postCall = glApiMock.mock.calls.find(
      (c) => c[1]?.method === "POST" && String(c[0]).endsWith("/approve"),
    );
    expect(postCall).toBeTruthy();
    expect(out).toContain("approved");
  });

  it("approve is a no-op when the current user has already approved", async () => {
    glApiMock.mockResolvedValueOnce({ username: "alice" }); // GET /user
    glApiMock.mockResolvedValueOnce({
      approved_by: [{ user: { username: "alice" } }],
    }); // GET /approvals
    const out = await mrCommand(["approve", "42"], ctx);
    expect(out).toContain("already: true");
    // Only the two GETs — no approve POST.
    expect(glApiMock.mock.calls.length).toBe(2);
    expect(glApiMock.mock.calls.some((c) => c[1]?.method === "POST")).toBe(
      false,
    );
  });

  it("comment requires a body", async () => {
    await expect(mrCommand(["comment", "42"], ctx)).rejects.toThrow(
      "is required",
    );
  });

  it("comment POSTs a note", async () => {
    glApiMock.mockResolvedValueOnce({});
    await mrCommand(["comment", "42", "--body", "hi"], ctx);
    expect(glApiMock.mock.calls[0][0]).toContain("/notes");
    expect(glApiMock.mock.calls[0][1].stdinField).toEqual({
      name: "body",
      value: "hi",
    });
  });
});

describe("mr checks", () => {
  // mr checks now reads the project's only_allow_merge_if_pipeline_succeeds via
  // glApiResult; default it to "blocking" so the pipeline_blocks_merge line has
  // a source. Individual tests override it to assert the field.
  beforeEach(() => {
    glApiResultMock.mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({ only_allow_merge_if_pipeline_succeeds: true }),
      stderr: "",
    });
  });

  it("renders the aggregate pass/fail counts + verdict for the MR pipeline", async () => {
    glApiMock.mockResolvedValueOnce(
      mr({ head_pipeline: { id: 999, status: "failed" } }),
    ); // GET mr
    glApiMock.mockResolvedValueOnce([
      { status: "success" },
      { status: "success" },
      { status: "failed", allow_failure: false },
    ]); // jobs
    const out = await mrCommand(["checks", "42"], ctx);
    expect(out).toContain("checks: 2 passed, 1 failed");
    expect(out).toContain("verdict: failing");
    // Jobs fetched from the head pipeline's id.
    expect(glApiMock.mock.calls[1][0]).toContain("/pipelines/999/jobs");
  });

  it("reports pipeline_blocks_merge yes when the project setting is enabled", async () => {
    glApiMock.mockResolvedValueOnce(
      mr({ head_pipeline: { id: 999, status: "failed" } }),
    );
    glApiMock.mockResolvedValueOnce([
      { status: "failed", allow_failure: false },
    ]);
    const out = await mrCommand(["checks", "42"], ctx);
    expect(out).toContain("pipeline_blocks_merge: yes");
  });

  it("reports pipeline_blocks_merge no when a red pipeline is merely advisory", async () => {
    glApiResultMock.mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({ only_allow_merge_if_pipeline_succeeds: false }),
      stderr: "",
    });
    glApiMock.mockResolvedValueOnce(
      mr({ head_pipeline: { id: 999, status: "failed" } }),
    );
    glApiMock.mockResolvedValueOnce([
      { status: "failed", allow_failure: false },
    ]);
    const out = await mrCommand(["checks", "42"], ctx);
    expect(out).toContain("pipeline_blocks_merge: no");
  });

  it("reports pipeline_blocks_merge unavailable when the project read fails, never a guessed no", async () => {
    glApiResultMock.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "403 Forbidden",
    });
    glApiMock.mockResolvedValueOnce(
      mr({ head_pipeline: { id: 999, status: "failed" } }),
    );
    glApiMock.mockResolvedValueOnce([
      { status: "failed", allow_failure: false },
    ]);
    const out = await mrCommand(["checks", "42"], ctx);
    expect(out).toContain("pipeline_blocks_merge: unavailable");
  });

  it("counts running jobs and reports a running verdict", async () => {
    glApiMock.mockResolvedValueOnce(
      mr({ head_pipeline: { id: 5, status: "running" } }),
    );
    glApiMock.mockResolvedValueOnce([
      { status: "success" },
      { status: "running" },
    ]);
    const out = await mrCommand(["checks", "42"], ctx);
    expect(out).toContain("checks: 1 passed, 0 failed, 1 running");
    expect(out).toContain("verdict: running");
  });

  it("falls back to the MR's pipelines list when there is no head pipeline", async () => {
    glApiMock.mockResolvedValueOnce(mr({ head_pipeline: null })); // GET mr
    glApiMock.mockResolvedValueOnce([{ id: 77, status: "success" }]); // GET .../pipelines
    glApiMock.mockResolvedValueOnce([{ status: "success" }]); // jobs
    const out = await mrCommand(["checks", "42"], ctx);
    expect(glApiMock.mock.calls[1][0]).toContain(
      "/merge_requests/42/pipelines",
    );
    expect(glApiMock.mock.calls[2][0]).toContain("/pipelines/77/jobs");
    expect(out).toContain("checks: 1 passed, 0 failed");
    expect(out).toContain("verdict: passing");
  });

  it("gives a definitive message when the MR has no pipeline", async () => {
    glApiMock.mockResolvedValueOnce(mr({ head_pipeline: null })); // GET mr
    glApiMock.mockResolvedValueOnce([]); // GET .../pipelines (empty)
    const out = await mrCommand(["checks", "42"], ctx);
    expect(out).toContain("no pipeline found for merge request 42");
  });
});

describe("mr view --reviews", () => {
  // --reviews now folds in the project's only_allow_merge_if_pipeline_succeeds
  // (via glApiResult) as pipeline_blocks_merge; default it so the extra read has
  // a source.
  beforeEach(() => {
    glApiResultMock.mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({ only_allow_merge_if_pipeline_succeeds: true }),
      stderr: "",
    });
  });

  it("surfaces approval state and thread resolution", async () => {
    glApiMock.mockResolvedValueOnce(mr()); // GET mr
    glApiMock.mockResolvedValueOnce({
      approvals_required: 2,
      approved_by: [{ user: { username: "alice" } }],
    }); // GET /approvals
    glApiMock.mockResolvedValueOnce([
      { notes: [{ resolvable: true, resolved: true }] }, // resolved thread
      { notes: [{ resolvable: true, resolved: false }] }, // unresolved thread
      { notes: [{ resolvable: false }] }, // plain comment, not a thread
    ]); // GET /discussions
    const out = await mrCommand(["view", "42", "--reviews"], ctx);
    expect(glApiMock.mock.calls[1][0]).toContain("/approvals");
    expect(glApiMock.mock.calls[2][0]).toContain("/discussions");
    expect(out).toContain("reviews:");
    // approvals_required=2, given=1 → not approved
    expect(out).toContain("approved: no");
    expect(out).toContain("approvals: 1/2");
    expect(out).toContain("approved_by: alice");
    expect(out).toContain("2 total, 1 resolved, 1 unresolved");
    // The merge-gating consequence of the pipeline is folded in.
    expect(out).toContain("pipeline_blocks_merge: yes");
  });

  it("reports approved when the GitLab `approved` bool is present", async () => {
    glApiMock.mockResolvedValueOnce(mr());
    glApiMock.mockResolvedValueOnce({
      approved: true,
      approvals_required: 1,
      approved_by: [{ user: { username: "bob" } }],
    });
    glApiMock.mockResolvedValueOnce([]);
    const out = await mrCommand(["view", "42", "--reviews"], ctx);
    expect(out).toContain("approved: yes");
    expect(out).toContain("0 total, 0 resolved, 0 unresolved");
  });

  it("shows approved_by none with no approvers", async () => {
    glApiMock.mockResolvedValueOnce(mr());
    glApiMock.mockResolvedValueOnce({ approvals_required: 1, approved_by: [] });
    glApiMock.mockResolvedValueOnce([]);
    const out = await mrCommand(["view", "42", "--reviews"], ctx);
    expect(out).toContain("approved: no");
    expect(out).toContain("approved_by: none");
  });

  it("derives approved when no approval rule is configured", async () => {
    glApiMock.mockResolvedValueOnce(mr());
    glApiMock.mockResolvedValueOnce({ approvals_required: 0, approved_by: [] });
    glApiMock.mockResolvedValueOnce([]);
    const out = await mrCommand(["view", "42", "--reviews"], ctx);
    expect(out).toContain("approved: yes");
    expect(out).toContain("approvals: 0/0");
  });
});

describe("mr diff", () => {
  function change(overrides: Record<string, unknown> = {}) {
    return {
      old_path: "src/a.ts",
      new_path: "src/a.ts",
      new_file: false,
      renamed_file: false,
      deleted_file: false,
      diff: "@@ -1,2 +1,3 @@\n ctx\n-old\n+new1\n+new2\n",
      ...overrides,
    };
  }

  it("hits the /changes endpoint and renders a per-file summary with totals", async () => {
    glApiMock.mockResolvedValueOnce({
      changes: [
        change(), // +2 -1
        change({
          old_path: "new.ts",
          new_path: "new.ts",
          new_file: true,
          diff: "@@ -0,0 +1,2 @@\n+a\n+b\n", // +2 -0
        }),
      ],
    });
    const out = await mrCommand(["diff", "42"], ctx);
    expect(glApiMock.mock.calls[0][0]).toBe(
      `projects/${PID}/merge_requests/42/changes`,
    );
    expect(out).toContain("diff: 2 files changed, +4 -1");
    expect(out).toContain("files[2]");
    expect(out).toContain("src/a.ts");
    expect(out).toContain("added");
    // The summary points at the complete diff.
    expect(out).toContain("mr diff 42 --full");
  });

  it("--full emits a reconstructed unified diff with git headers", async () => {
    glApiMock.mockResolvedValueOnce({
      changes: [
        change({
          old_path: "new.ts",
          new_path: "new.ts",
          new_file: true,
          diff: "@@ -0,0 +1,2 @@\n+a\n+b\n",
        }),
        change({
          old_path: "gone.ts",
          new_path: "gone.ts",
          deleted_file: true,
          diff: "@@ -1,2 +0,0 @@\n-x\n-y\n",
        }),
      ],
    });
    const out = await mrCommand(["diff", "42", "--full"], ctx);
    expect(out).toContain("merge_request_diff");
    expect(out).toContain("files_changed: 2");
    expect(out).toContain("diff --git a/new.ts b/new.ts");
    expect(out).toContain("new file mode 100644");
    expect(out).toContain("deleted file mode 100644");
    // new file: old side maps to /dev/null; deleted file: new side does.
    expect(out).toContain("--- /dev/null");
    expect(out).toContain("+++ /dev/null");
  });

  it("renders a rename as `old -> new`", async () => {
    glApiMock.mockResolvedValueOnce({
      changes: [
        change({
          old_path: "old.ts",
          new_path: "renamed.ts",
          renamed_file: true,
          diff: "",
        }),
      ],
    });
    const out = await mrCommand(["diff", "42"], ctx);
    expect(out).toContain("old.ts -> renamed.ts");
    expect(out).toContain("renamed");
  });

  it("--full emits rename headers with no trailing garbage for a pure rename", async () => {
    glApiMock.mockResolvedValueOnce({
      changes: [
        change({
          old_path: "old.ts",
          new_path: "renamed.ts",
          renamed_file: true,
          diff: "",
        }),
      ],
    });
    const out = await mrCommand(["diff", "42", "--full"], ctx);
    expect(out).toContain("rename from old.ts");
    expect(out).toContain("rename to renamed.ts");
    expect(out).not.toContain("--- a/old.ts");
  });

  it("gives a definitive empty state when there are no changes", async () => {
    glApiMock.mockResolvedValueOnce({ changes: [] });
    const out = await mrCommand(["diff", "42"], ctx);
    expect(out).toContain("no file changes found for merge request 42");
  });

  it("flags a server-truncated (overflow) diff in the summary", async () => {
    glApiMock.mockResolvedValueOnce({ changes: [change()], overflow: true });
    const out = await mrCommand(["diff", "42"], ctx);
    expect(out).toContain("server-truncated");
  });

  it("resolves an MR URL to its iid", async () => {
    glApiMock.mockResolvedValueOnce({ changes: [change()] });
    await mrCommand(
      ["diff", "https://gitlab.example.com/group/project/-/merge_requests/42"],
      ctx,
    );
    expect(glApiMock.mock.calls[0][0]).toBe(
      `projects/${PID}/merge_requests/42/changes`,
    );
  });
});

describe("mr router", () => {
  it("returns help for no subcommand", async () => {
    const out = await mrCommand([], ctx);
    expect(out).toContain("usage: glab-axi mr");
  });

  it("errors on unknown subcommand", async () => {
    await expect(mrCommand(["bogus"], ctx)).rejects.toThrow(
      "Unknown mr subcommand",
    );
  });
});

describe("mr merge failure diagnosis (AXI clause 6 + 9)", () => {
  /** GET-first returns a blocked MR; the merge PUT is then refused, as GitLab does. */
  function mergeRefused(mr: Record<string, unknown>) {
    glApiMock.mockResolvedValueOnce({
      iid: 1,
      state: "opened",
      source_branch: "audit-feature",
      target_branch: "main",
      ...mr,
    });
    glApiMock.mockRejectedValueOnce(
      new AxiError("Branch cannot be merged", "VALIDATION_ERROR"),
    );
  }

  async function mergeError(mr: Record<string, unknown>): Promise<AxiError> {
    mergeRefused(mr);
    try {
      await mrCommand(["merge", "1"], ctx);
    } catch (err) {
      return err as AxiError;
    }
    throw new Error("merge should have failed");
  }

  it("names the conflict instead of passing through 'Branch cannot be merged'", async () => {
    const err = await mergeError({
      detailed_merge_status: "conflict",
      has_conflicts: true,
    });
    expect(err.message).toBe(
      "Merge request !1 has conflicts with main and cannot be merged",
    );
    expect(err.message).not.toContain("Branch cannot be merged");
  });

  it("always leaves a resolving suggestion - clause 9 fails on an error with none", async () => {
    const err = await mergeError({ detailed_merge_status: "conflict" });
    expect(err.suggestions.length).toBeGreaterThan(0);
    expect(err.suggestions.join("\n")).toContain("glab-axi mr view 1 --full");
  });

  it("suggests the command that clears a draft", async () => {
    const err = await mergeError({ detailed_merge_status: "draft_status" });
    expect(err.message).toContain("is marked draft");
    expect(err.suggestions.join("\n")).toContain(
      "glab-axi mr update 1 --ready",
    );
  });

  it("points a pipeline block at the failing jobs", async () => {
    const err = await mergeError({ detailed_merge_status: "ci_must_pass" });
    expect(err.message).toContain("requires its pipeline to pass first");
    expect(err.suggestions.join("\n")).toContain("glab-axi mr checks 1");
  });

  it("diagnoses from the coarse flags when the instance omits detailed_merge_status", async () => {
    const err = await mergeError({ has_conflicts: true });
    expect(err.message).toContain("has conflicts with main");
  });

  it("keeps GitLab's own message when the payload names no cause, rather than inventing one", async () => {
    const err = await mergeError({ detailed_merge_status: "mergeable" });
    expect(err.message).toBe("Branch cannot be merged");
    // Undiagnosed still gets somewhere to look.
    expect(err.suggestions.join("\n")).toContain("glab-axi mr view 1 --full");
  });

  it("carries -R forward so the suggested command targets the same project", async () => {
    const err = await mergeError({ detailed_merge_status: "draft_status" });
    expect(err.suggestions.join("\n")).toContain(
      "-R gitlab.example.com/group/project",
    );
  });

  it("costs no extra call - the diagnosis reuses the idempotency GET", async () => {
    await mergeError({ detailed_merge_status: "conflict" });
    expect(glApiMock).toHaveBeenCalledTimes(2);
  });

  // A 401 on the merge PUT, when the reads in the same command already worked,
  // is a permission denial (no merge rights on the protected branch), not an
  // auth problem - reporting AUTH_REQUIRED sends the caller into a re-auth loop
  // that cannot fix it.
  it("reports a 401 on the merge as FORBIDDEN (permission), not AUTH_REQUIRED", async () => {
    glApiMock.mockResolvedValueOnce({
      iid: 1,
      state: "opened",
      source_branch: "feat",
      target_branch: "main",
    }); // GET mr (idempotency) succeeds
    glApiMock.mockRejectedValueOnce(
      new AxiError(
        "GitLab authentication required for this host",
        "AUTH_REQUIRED",
      ),
    ); // merge PUT 401
    // The token still works (names the account), and the target branch is
    // confirmed protected.
    glApiResultMock.mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({ username: "test-user" }),
      stderr: "",
    }); // GET /user
    glApiResultMock.mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({ name: "main" }),
      stderr: "",
    }); // GET /protected_branches/main
    const err = (await mrCommand(["merge", "1"], ctx).catch(
      (e) => e,
    )) as AxiError;
    expect(err.code).toBe("FORBIDDEN");
    expect(err.message).toContain("test-user");
    expect(err.message).toContain("protected branch main");
    expect(err.message).not.toContain("authentication required");
  });

  it("keeps AUTH_REQUIRED when the token genuinely does not work (even /user 401s)", async () => {
    glApiMock.mockResolvedValueOnce({
      iid: 1,
      state: "opened",
      source_branch: "feat",
      target_branch: "main",
    });
    glApiMock.mockRejectedValueOnce(
      new AxiError(
        "GitLab authentication required for this host",
        "AUTH_REQUIRED",
      ),
    );
    glApiResultMock.mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "401 Unauthorized",
    }); // GET /user also fails
    const err = (await mrCommand(["merge", "1"], ctx).catch(
      (e) => e,
    )) as AxiError;
    expect(err.code).toBe("AUTH_REQUIRED");
  });

  it("reports an inconclusive result when /user returns 500", async () => {
    glApiMock.mockResolvedValueOnce({
      iid: 1,
      state: "opened",
      source_branch: "feat",
      target_branch: "main",
    });
    glApiMock.mockRejectedValueOnce(
      new AxiError(
        "GitLab authentication required for this host",
        "AUTH_REQUIRED",
      ),
    );
    glApiResultMock.mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "500 Internal Server Error",
    });
    const err = (await mrCommand(["merge", "1"], ctx).catch(
      (e) => e,
    )) as AxiError;
    expect(err.code).toBe("UNKNOWN");
    expect(err.message).toContain("token could not be reconfirmed");
    expect(err.message).toContain("credential may have expired");
    expect(err.message).toContain("may lack permission to merge");
    expect(err.message).not.toContain("the authenticated account");
    expect(err.suggestions.join("\n")).toContain("Re-authenticate");
    expect(err.suggestions.join("\n")).toContain("merge rights");
  });

  it("does not read a 401 inside a /user 500 body as an auth failure", async () => {
    glApiMock.mockResolvedValueOnce({
      iid: 1,
      state: "opened",
      source_branch: "feat",
      target_branch: "main",
    });
    glApiMock.mockRejectedValueOnce(
      new AxiError(
        "GitLab authentication required for this host",
        "AUTH_REQUIRED",
      ),
    );
    glApiResultMock.mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "500 Internal Server Error (HTTP 500) request_id=7f401c2e",
    });
    const err = (await mrCommand(["merge", "1"], ctx).catch(
      (e) => e,
    )) as AxiError;
    expect(err.code).toBe("UNKNOWN");
    expect(err.message).toContain("token could not be reconfirmed");
  });

  it("reports an inconclusive result when /user has no username", async () => {
    glApiMock.mockResolvedValueOnce({
      iid: 1,
      state: "opened",
      source_branch: "feat",
      target_branch: "main",
    });
    glApiMock.mockRejectedValueOnce(
      new AxiError(
        "GitLab authentication required for this host",
        "AUTH_REQUIRED",
      ),
    );
    glApiResultMock.mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({ name: "Test User" }),
      stderr: "",
    });
    const err = (await mrCommand(["merge", "1"], ctx).catch(
      (e) => e,
    )) as AxiError;
    expect(err.code).toBe("UNKNOWN");
    expect(err.message).toContain("token could not be reconfirmed");
    expect(err.message).not.toContain("the authenticated account");
    expect(glApiResultMock).toHaveBeenCalledTimes(1);
  });

  it("does not over-claim 'protected' when the branch protection cannot be confirmed", async () => {
    glApiMock.mockResolvedValueOnce({
      iid: 1,
      state: "opened",
      source_branch: "feat",
      target_branch: "main",
    });
    glApiMock.mockRejectedValueOnce(
      new AxiError(
        "GitLab authentication required for this host",
        "AUTH_REQUIRED",
      ),
    );
    glApiResultMock.mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({ username: "test-user" }),
      stderr: "",
    }); // GET /user ok
    glApiResultMock.mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "404 Not Found",
    }); // GET /protected_branches/main → not protected / not readable
    const err = (await mrCommand(["merge", "1"], ctx).catch(
      (e) => e,
    )) as AxiError;
    expect(err.code).toBe("FORBIDDEN");
    expect(err.message).toContain("not permitted to merge into main");
    expect(err.message).not.toContain("protected");
  });
});
