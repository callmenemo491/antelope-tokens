import { Resolver } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { type Finding } from "./check-token-metadata.js";

const resolver = new Resolver({ timeout: 3_000, tries: 1 });
const reserved = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) {
  reserved.addSubnet(network, prefix);
}
const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");
for (const [network, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) {
  reserved.addSubnet(network, prefix, "ipv6");
}

function isPublicAddress(address: string) {
  const family = isIP(address);
  return family === 4
    ? !reserved.check(address)
    : family === 6 && globalIpv6.check(address, "ipv6") && !reserved.check(address, "ipv6");
}

async function resolveAddress(hostname: string) {
  const host = hostname.replace(/^\[(.*)\]$/, "$1");
  if (isIP(host)) return isPublicAddress(host) ? host : undefined;
  if (!host.includes(".") || /(?:^|\.)(?:localhost|local|internal)\.?$/.test(host)) return;

  const results = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
  const addresses = results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
  if (addresses.length > 0) return addresses.find(isPublicAddress);
  const failures = results.flatMap((result) => result.status === "rejected"
    ? [result.reason as NodeJS.ErrnoException]
    : []);
  throw failures.find((error) => error.code !== "ENOTFOUND") ?? failures[0] ??
    new Error("No DNS addresses returned");
}

function requestHeaders(url: URL, address: string) {
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  const family = isIP(address);
  return new Promise<{ status: number; location?: string }>((resolve, reject) => {
    const connection = request(url, {
      agent: false,
      family,
      signal: AbortSignal.timeout(5_000),
      headers: { "User-Agent": "antelope-tokens metadata audit" },
      // Use the validated address without resolving the hostname again.
      lookup: (_host, _options, callback) => callback(null, address, family),
    }, (response) => {
      resolve({ status: response.statusCode ?? 0, location: response.headers.location });
      response.destroy();
    });
    connection.once("error", reject);
    connection.end();
  });
}

function hostname(url: URL) {
  return url.hostname.replace(/^www\./, "").replace(/\.$/, "");
}

export async function probeWebsite(website: string): Promise<Finding | null> {
  let url = URL.parse(website);
  const initialHost = url && hostname(url);
  const redirects = new Set<string>();

  for (let hop = 0; hop <= 5; hop += 1) {
    if (!url || !["https:", "http:"].includes(url.protocol) ||
        url.username || url.password || url.port) {
      return { status: "issue", detail: "URL or redirect is outside standard public HTTP(S)." };
    }
    const host = url.hostname;
    try {
      const address = await resolveAddress(host);
      if (!address) return { status: "issue", detail: `Non-public destination ${host}.` };

      const { status, location } = await requestHeaders(url, address);
      if (status === 404 || status === 410) {
        return { status: "issue", detail: `HTTP ${status} at ${host}.` };
      }
      if ([301, 302, 303, 307, 308].includes(status) && location) {
        url = URL.parse(location, url);
        if (url && hostname(url) !== initialHost) redirects.add(hostname(url));
        continue;
      }
      if (redirects.size > 0) {
        return { status: "issue", detail: `Redirect to another hostname: ${[...redirects].join(", ")}.` };
      }
      return status >= 200 && status < 300
        ? null
        : { status: "inconclusive", detail: `HTTP ${status} at ${host}.` };
    } catch (failure) {
      const error = failure as NodeJS.ErrnoException;
      return error.code === "ENOTFOUND"
        ? { status: "issue", detail: `DNS name not found: ${host}.` }
        : { status: "inconclusive", detail: `${host}: ${error.code ?? error.message}.` };
    }
  }
  return { status: "issue", detail: "Too many redirects." };
}

export async function checkWebsite(website: string) {
  const first = await probeWebsite(website);
  if (!first) return null;

  await delay(2_000);
  const second = await probeWebsite(website);
  if (second?.status === "issue" && (first.status !== "issue" || second.detail !== first.detail)) {
    return { status: "inconclusive", detail: `Finding did not repeat: ${second.detail}` } as const;
  }
  return second;
}
