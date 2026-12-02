import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { issueCommand } from "../src/commands/issue.js";
import { mrCommand } from "../src/commands/mr.js";
import { releaseCommand } from "../src/commands/release.js";
import type { RepoContext } from "../src/context.js";

// Nothing is mocked: E2BIG comes from the kernel when a real child is spawned,
// so the commands run against a stub executable placed first on PATH.
const ctx: RepoContext = {
  host: "gitlab.example.com",
  project: "group/project",
  source: "flag",
};

/** Over Linux's 128 KiB limit on a single argument. */
const BODY = "0123456789abcde\n".repeat(10_000);

const STUB = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.some((a) => a.endsWith("=@-")))
  fs.writeFileSync(
    __dirname + "/write.json",
    JSON.stringify({ args, stdin: fs.readFileSync(0, "utf8") }),
  );
console.log(JSON.stringify({ iid: 7, state: "opened", title: "T", tag_name: "v1" }));
`;

let dir: string;
let bodyFile: string;
const originalPath = process.env.PATH;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "glab-axi-large-body-"));
  bodyFile = join(dir, "body.md");
  writeFileSync(bodyFile, BODY);
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
  writeFileSync(join(dir, "glab"), STUB, { mode: 0o755 });
  process.env.PATH = `${dir}${delimiter}${originalPath}`;
});

afterAll(() => {
  process.env.PATH = originalPath;
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => rmSync(join(dir, "write.json"), { force: true }));

describe("a body over 128 KiB reaches the child on stdin", () => {
  it.each([
    ["issue create", issueCommand, ["create", "--title", "T"], "description"],
    ["issue edit", issueCommand, ["edit", "7"], "description"],
    ["issue comment", issueCommand, ["comment", "7"], "body"],
    [
      "mr create",
      mrCommand,
      [
        "create",
        "--title",
        "T",
        "--source-branch",
        "s",
        "--target-branch",
        "main",
      ],
      "description",
    ],
    ["mr update", mrCommand, ["update", "7"], "description"],
    ["mr comment", mrCommand, ["comment", "7"], "body"],
    ["mr merge", mrCommand, ["merge", "7", "--squash"], "merge_commit_message"],
    ["release edit", releaseCommand, ["edit", "v1"], "description"],
  ])("%s", async (_name, command, args, param) => {
    await command([...args, "--body-file", bodyFile], ctx);

    expect(existsSync(join(dir, "write.json"))).toBe(true);
    const write = JSON.parse(readFileSync(join(dir, "write.json"), "utf8"));
    expect(write.args).toContain(`${param}=@-`);
    expect(write.stdin === BODY).toBe(true);
  });
});
