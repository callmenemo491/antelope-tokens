import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { domainToUnicode } from "node:url";
import chains from "../chains.json" with { type: "json" };
import { type Token } from "./token-utils.js";

const chainNames = [...new Set(Object.values(chains))].sort();

function git(...args: string[]) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
}

function tokensAt(ref: string, chain: string) {
  const tokens = JSON.parse(git("show", `${ref}:${chain}/tokens.json`)) as Token[];
  return new Map(tokens.map((token) => [`${token.contract}/${token.symbol}`, token]));
}

function logosAt(ref: string) {
  const logos = new Map<string, string>();
  const entries = git("ls-tree", "-rz", ref, "--", ...chainNames.map((chain) => `${chain}/logos`));
  for (const entry of entries.split("\0")) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t([a-z]+\/logos\/[a-z1-5.]+_[a-z0-9]+\.png)$/.exec(entry);
    if (match) logos.set(match[2], match[1]);
  }
  return logos;
}

function code(value: string) {
  const text = value.replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`,
  );
  const fence = "`".repeat(1 + Math.max(0, ...(text.match(/`+/g) ?? []).map((ticks) => ticks.length)));
  return `${fence} ${text} ${fence}`;
}

function fields(token: Token | undefined) {
  if (!token) return new Map<string, string>();
  const { name, description, website, social } = token;
  return new Map(
    Object.entries({ name, description, website }).filter((field): field is [string, string] =>
      typeof field[1] === "string",
    ).concat(Object.entries(social ?? {}).map(([key, value]) => [`social.${key}`, value])),
  );
}

function hostname(website: string | undefined) {
  if (!website) return "";
  const url = URL.parse(website);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    return "";
  }
  return url.hostname.replace(/^www\./, "").replace(/\.$/, "");
}

function differsByOneEdit(first: string, second: string) {
  if (first === second || Math.abs(first.length - second.length) > 1) return false;
  const [shorter, longer] = first.length <= second.length ? [first, second] : [second, first];
  const index = [...shorter].findIndex((character, position) => character !== longer[position]);
  if (index === -1) return true;
  if (shorter.length < longer.length) return shorter.slice(index) === longer.slice(index + 1);
  return shorter.slice(index + 1) === longer.slice(index + 1) ||
    (shorter[index] === longer[index + 1] &&
      shorter[index + 1] === longer[index] &&
      shorter.slice(index + 2) === longer.slice(index + 2));
}

function domainFlags(website: string | undefined, knownDomains: Set<string>) {
  if (!website) return [];
  const host = hostname(website);
  if (!host) return ["Website must be a valid HTTP(S) URL without credentials."];
  const flags: string[] = [];
  if (domainToUnicode(host) !== host) {
    flags.push(`Internationalized hostname ${code(host)}. Verify the domain spelling.`);
  }
  const similar = [...knownDomains].filter((known) => differsByOneEdit(host, known));
  if (similar.length) {
    flags.push(`Hostname ${code(host)} resembles ${similar.slice(0, 3).map(code).join(", ")}.`);
  }
  return flags;
}

function imageAt(repository: string, sha: string, path: string, caption: string) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[a-f0-9]{40}$/.test(sha)) {
    throw new Error("Invalid GitHub repository or commit for logo preview");
  }
  const url = `https://raw.githubusercontent.com/${repository}/${sha}/${path}`;
  return `<img src="${url}" width="80" alt="${caption} logo">`;
}

const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, "utf8"));
const base = git("rev-parse", "HEAD^1").trim();
const head = git("rev-parse", "HEAD^2").trim();
const baseRepo = event.pull_request.base.repo.full_name as string;
const headRepo = event.pull_request.head.repo?.full_name as string | undefined;
const snapshots = chainNames.map((chain) => ({
  chain,
  before: tokensAt(base, chain),
  after: tokensAt("HEAD", chain),
}));
const knownDomains = new Set(snapshots.flatMap(({ before }) =>
  [...before.values()].map((token) => hostname(token.website)).filter(Boolean),
));
const report = ["## Token changes"];

for (const { chain, before, after } of snapshots) {
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const previous = before.get(key);
    const current = after.get(key);
    const oldFields = fields(previous);
    const newFields = fields(current);
    const changes = [...new Set([...oldFields.keys(), ...newFields.keys()])]
      .filter((field) => oldFields.get(field) !== newFields.get(field));
    if (previous && current && changes.length === 0) continue;

    const action = !previous ? "Added" : !current ? "Removed" : "Edited";
    report.push("", `### ${action} ${code(`${chain}/${key}`)}`, "");
    if (previous && (!current || changes.some((field) => field !== "description"))) {
      report.push("- **Review:** Existing token identity changed.");
    }
    for (const field of changes) {
      const from = oldFields.get(field);
      const to = newFields.get(field);
      report.push(`- ${code(field)}: ${from === undefined ? "—" : code(from)} → ${to === undefined ? "—" : code(to)}`);
    }
    if (previous?.website !== current?.website) {
      report.push(...domainFlags(current?.website, knownDomains).map((flag) => `- **Review:** ${flag}`));
    }
  }
}

const oldLogos = logosAt(base);
const newLogos = logosAt("HEAD");
const filesByBlob = new Map<string, string[]>();
for (const [file, blob] of newLogos) {
  const matches = filesByBlob.get(blob);
  if (matches) matches.push(file);
  else filesByBlob.set(blob, [file]);
}

for (const file of new Set([...oldLogos.keys(), ...newLogos.keys()])) {
  const before = oldLogos.get(file);
  const after = newLogos.get(file);
  if (before === after) continue;

  const action = !before ? "Added logo" : !after ? "Removed logo" : "Replaced logo";
  report.push("", `### ${action} ${code(file)}`, "");
  if (before) {
    report.push("- **Review:** Existing token logo changed.");
    report.push(`- Before: ${imageAt(baseRepo, base, file, "Previous")}`);
  }
  if (after) {
    report.push(`- After: ${imageAt(headRepo ?? baseRepo, head, file, "Proposed")}`);
    const duplicates = filesByBlob.get(after)!.filter((other) => other !== file);
    if (duplicates.length) {
      report.push(`- **Review:** Identical logo also used by ${duplicates.slice(0, 5).map(code).join(", ")}.`);
    }
  }
}

if (report.length > 1) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY!, `${report.join("\n")}\n`);
}
