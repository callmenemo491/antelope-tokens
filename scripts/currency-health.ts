import { type ChainAPI } from "@wharfkit/antelope";
import { type Finding } from "./check-token-metadata.js";
import { type Token } from "./token-utils.js";

export function currencyChecker(client: Pick<ChainAPI, "get_abi" | "get_currency_stats">) {
  const standards = new Map<string, Promise<boolean>>();

  function usesStandardStats(contract: string) {
    let check = standards.get(contract);
    if (!check) {
      check = client.get_abi(contract).then(({ abi }) => {
        const stat = abi?.tables.find((table) => table.name.toString() === "stat");
        const fields = abi?.structs.find((struct) => struct.name === stat?.type)?.fields;
        return ["supply", "max_supply", "issuer"].every((name) =>
          fields?.some((field) => field.name === name),
        );
      }).catch((error) => {
        standards.delete(contract);
        throw error;
      });
      standards.set(contract, check);
    }
    return check;
  }

  return async (token: Token): Promise<Finding | null> => {
    try {
      const stats = await client.get_currency_stats(token.contract, token.symbol);
      if (stats[token.symbol]?.supply.symbol.code.toString() === token.symbol) return null;
      if (await usesStandardStats(token.contract)) {
        return { status: "issue", detail: "Symbol missing from the contract's standard currency stats." };
      }
      return { status: "inconclusive", detail: "No matching currency stats or standard stat table found." };
    } catch (error) {
      return {
        status: "inconclusive",
        detail: `RPC could not verify currency stats: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };
}
