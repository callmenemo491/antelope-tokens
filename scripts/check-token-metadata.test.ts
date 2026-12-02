import { API, type ChainAPI } from "@wharfkit/antelope";
import { expect, test, vi } from "vitest";
import { currencyChecker } from "./currency-health.js";
import { checkWebsite, probeWebsite } from "./website-health.js";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:http", () => ({ request }));

const token = { contract: "test.token", symbol: "TEST", name: "Test" };

test("verifies the exact symbol and distinguishes missing standard stats from unavailable RPC data", async () => {
  const getStats = vi.fn<ChainAPI["get_currency_stats"]>()
    .mockResolvedValueOnce({
      TEST: API.v1.GetCurrencyStatsItemResponse.from({
        supply: "1.0000 TEST", max_supply: "2.0000 TEST", issuer: token.contract,
      }),
    })
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(new Error("HTTP 429"));
  const getAbi = vi.fn<ChainAPI["get_abi"]>()
    .mockResolvedValueOnce({
      account_name: token.contract,
      abi: {
        version: "eosio::abi/1.2",
        tables: [{ name: "stat", type: "currency_stats", index_type: "i64", key_names: [], key_types: [] }],
        structs: [{
          name: "currency_stats", base: "",
          fields: [{ name: "supply", type: "asset" }, { name: "max_supply", type: "asset" }, { name: "issuer", type: "name" }],
        }],
        types: [], variants: [], actions: [], ricardian_clauses: [], action_results: [],
      },
    })
    .mockResolvedValueOnce({ account_name: "custom.token" });
  const check = currencyChecker({ get_abi: getAbi, get_currency_stats: getStats });

  await expect(check(token)).resolves.toBeNull();
  expect(getStats).toHaveBeenCalledWith(token.contract, token.symbol);
  await expect(check(token)).resolves.toMatchObject({ status: "issue" });
  await expect(check({ ...token, contract: "custom.token" })).resolves.toMatchObject({ status: "inconclusive" });
  await expect(check(token)).resolves.toMatchObject({ status: "inconclusive", detail: expect.stringContaining("429") });
  expect(getAbi).toHaveBeenCalledTimes(2);
});

function mockResponse(statusCode: number, location?: string) {
  request.mockImplementationOnce((_url, options, callback) => {
    const lookup = vi.fn();
    options.lookup("ignored", {}, lookup);
    expect(lookup).toHaveBeenCalledWith(null, "1.1.1.1", 4);
    return {
      once: vi.fn(),
      end: () => callback({ statusCode, headers: { location }, destroy: vi.fn() }),
    };
  });
}

test("rechecks each redirect destination and refuses private addresses", async () => {
  request.mockClear();
  mockResponse(302, "http://127.0.0.1/private");
  await expect(probeWebsite("http://1.1.1.1")).resolves.toMatchObject({
    status: "issue",
    detail: "Non-public destination 127.0.0.1.",
  });
  await expect(probeWebsite("http://[::ffff:127.0.0.1]")).resolves.toMatchObject({ status: "issue" });
  expect(request).toHaveBeenCalledTimes(1);
});

test("retries a broken website and clears the finding if it recovers", async () => {
  mockResponse(404);
  mockResponse(200);
  await expect(checkWebsite("http://1.1.1.1")).resolves.toBeNull();
});
