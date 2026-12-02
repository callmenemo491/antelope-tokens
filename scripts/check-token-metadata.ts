import { appendFileSync, readFileSync } from "node:fs";
import { APIClient } from "@wharfkit/antelope";
import chains from "../chains.json" with { type: "json" };
import index from "../index.json" with { type: "json" };
import rpc from "../rpc.json" with { type: "json" };
import { currencyChecker } from "./currency-health.js";
import { type Token } from "./token-utils.js";
import { checkWebsite } from "./website-health.js";

export type Finding = {
  status: "issue" | "inconclusive";
  detail: string;
};

const findings = { issue: [] as string[], inconclusive: [] as string[] };

function report(label: string, finding: Finding | null) {
  if (finding) findings[finding.status].push(
    `${label} — ${finding.detail}`.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " "),
  );
}

async function forEachConcurrent<T>(
  items: T[],
  concurrency: number,
  visit: (item: T) => Promise<void>,
) {
  const remaining = items.values();
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (const item of remaining) await visit(item);
  }));
}

async function checkChain(chain: keyof typeof rpc, tokens: Token[]) {
  const client = new APIClient({
    url: rpc[chain],
    fetch: (input: string, init: RequestInit) =>
      fetch(input, { ...init, redirect: "error", signal: AbortSignal.timeout(7_000) }),
  });

  try {
    const id = (await client.v1.chain.get_info()).chain_id.toString();
    if (chains[id as keyof typeof chains] !== chain) throw new Error(`Unexpected chain ID ${id}`);
  } catch (error) {
    report(chain, {
      status: "inconclusive",
      detail: `Skipped ${tokens.length} currency checks. RPC could not verify the chain: ${error}`,
    });
    return;
  }

  const checkCurrency = currencyChecker(client.v1.chain);
  await forEachConcurrent(tokens, 3, async (token) => {
    report(`${chain}/${token.contract}/${token.symbol}`, await checkCurrency(token));
  });
}

const lists = (Object.keys(index.chains) as (keyof typeof index.chains)[]).map((chain) => ({
  chain,
  tokens: JSON.parse(readFileSync(index.chains[chain].tokens, "utf8")) as Token[],
}));
const websites = new Map<string, string[]>();
for (const { chain, tokens } of lists) {
  for (const { contract, symbol, website } of tokens) {
    if (!website) continue;
    const label = `${chain}/${contract}/${symbol}`;
    const matches = websites.get(website);
    if (matches) matches.push(label);
    else websites.set(website, [label]);
  }
}

await Promise.all([
  ...lists.map(({ chain, tokens }) => checkChain(chain, tokens)),
  forEachConcurrent([...websites], 6, async ([url, tokens]) => {
    report(`${tokens.join(", ")} ${url}`, await checkWebsite(url));
  }),
]);

const tokenCount = lists.reduce((total, { tokens }) => total + tokens.length, 0);
const summary = [
  "## Token metadata audit",
  "",
  `Scope: ${tokenCount} token entries and ${websites.size} distinct websites.`,
  "",
  `### Issues (${findings.issue.length})`,
  "",
  ...findings.issue.sort().map((line) => `    ${line}`),
  "",
  `### Inconclusive (${findings.inconclusive.length})`,
  "",
  ...findings.inconclusive.sort().map((line) => `    ${line}`),
  "",
].join("\n");
const summaryPath = process.env.GITHUB_STEP_SUMMARY;
if (summaryPath) appendFileSync(summaryPath, summary);
console.log(summary);
process.exitCode = findings.issue.length > 0 ? 1 : 0;
