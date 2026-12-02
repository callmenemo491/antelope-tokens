import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import chains from "../chains.json" with { type: "json" };

test("reports an identity edit, lookalike hostname, and both versions of a reused logo", () => {
  const repo = mkdtempSync(join(tmpdir(), "token-pr-report-"));
  const git = (...args: string[]) => execFileSync(
    "git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
  const write = (path: string, text: string) => writeFileSync(join(repo, path), text);

  try {
    git("init", "--quiet");
    for (const chain of new Set(Object.values(chains))) {
      mkdirSync(join(repo, chain, "logos"), { recursive: true });
      write(`${chain}/tokens.json`, "[]");
    }
    const token = { contract: "test.token", symbol: "TEST", name: "Test", website: "https://token.example" };
    write("wax/tokens.json", JSON.stringify([token]));
    write("wax/logos/test.token_test.png", "previous");
    write("eos/logos/test.token_test.png", "replacement");
    git("add", ".");
    git("commit", "--quiet", "-m", "Base");
    const base = git("rev-parse", "HEAD");

    write("wax/tokens.json", JSON.stringify([{
      ...token, name: "Changed `name`\n# Heading", website: "https://t0ken.example",
      social: { twitter: "changed" },
    }]));
    write("wax/logos/test.token_test.png", "replacement");
    git("add", ".");
    git("commit", "--quiet", "-m", "PR head");
    const head = git("rev-parse", "HEAD");
    const merge = git("commit-tree", "HEAD^{tree}", "-p", base, "-p", head, "-m", "PR merge");
    git("checkout", "--quiet", "--detach", merge);

    write("event.json", JSON.stringify({ pull_request: {
      base: { repo: { full_name: "owner/repo" } },
      head: { repo: { full_name: "contributor/repo" } },
    } }));
    execFileSync(process.execPath, [
      "--import", import.meta.resolve("tsx"),
      fileURLToPath(new URL("./report-token-pr.ts", import.meta.url)),
    ], {
      cwd: repo,
      env: {
        ...process.env,
        GITHUB_EVENT_PATH: join(repo, "event.json"),
        GITHUB_STEP_SUMMARY: join(repo, "summary.md"),
      },
    });

    const report = readFileSync(join(repo, "summary.md"), "utf8");
    expect(report).toContain("Existing token identity changed.");
    expect(report).toContain("Changed `name`\\u{a}# Heading");
    expect(report).toContain("social.twitter");
    expect(report).toContain("resembles ` token.example `");
    expect(report).toContain(`/owner/repo/${base}/wax/logos/test.token_test.png`);
    expect(report).toContain(`/contributor/repo/${head}/wax/logos/test.token_test.png`);
    expect(report).toContain("Identical logo also used by ` eos/logos/test.token_test.png `");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
