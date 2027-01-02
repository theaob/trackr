import dns from "dns/promises";
import net from "net";
import { settingOn } from "@/lib/env";

/**
 * Webhook URLs are operator-supplied but reach out from inside the network, so
 * they are checked against the ranges that make server-side request forgery
 * useful: loopback, link-local (including the cloud metadata address), and
 * private space.
 *
 * Set TAMAM_ALLOW_PRIVATE_WEBHOOKS=1 to permit them, for deployments whose
 * receivers genuinely live on the same private network.
 */
export function privateWebhooksAllowed(): boolean {
  return settingOn("ALLOW_PRIVATE_WEBHOOKS");
}

const internal = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local / cloud metadata
  ["172.16.0.0", 12], // private
  ["192.168.0.0", 16], // private
  ["224.0.0.0", 3], // multicast and reserved
] as const) {
  internal.addSubnet(address, prefix, "ipv4");
  // The same addresses spelled as IPv6: mapped, IPv4-compatible and NAT64.
  for (const start of ["::ffff:", "::", "64:ff9b::"]) internal.addSubnet(`${start}${address}`, 96 + prefix, "ipv6");
}
for (const [address, prefix] of [
  ["::", 127], // unspecified and loopback
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
] as const) {
  internal.addSubnet(address, prefix, "ipv6");
}

/** Whether an address is somewhere inside: this machine, its network, or nowhere a request should go. */
export function isBlockedAddress(address: string): boolean {
  const version = net.isIP(address);
  return version !== 0 && internal.check(address, version === 4 ? "ipv4" : "ipv6");
}

export interface UrlCheckResult {
  ok: boolean;
  error?: string;
}

/** Validate the shape of a webhook URL without resolving it. */
export function checkWebhookUrlShape(rawUrl: string): UrlCheckResult {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, error: "Valid HTTP or HTTPS URL is required" };
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "Valid HTTP or HTTPS URL is required" };
  }

  if (!url.hostname) {
    return { ok: false, error: "Webhook URL must include a hostname" };
  }

  return { ok: true };
}

/**
 * Resolve the URL's host and reject it when it points somewhere internal.
 *
 * This is checked both when a webhook is saved and immediately before each
 * delivery, because DNS answers can change between the two.
 */
export async function checkWebhookUrl(rawUrl: string): Promise<UrlCheckResult> {
  const shape = checkWebhookUrlShape(rawUrl);
  if (!shape.ok) return shape;

  if (privateWebhooksAllowed()) return { ok: true };

  const hostname = new URL(rawUrl).hostname.replace(/^\[|\]$/g, "");

  let addresses: string[];
  if (net.isIP(hostname)) {
    addresses = [hostname];
  } else {
    try {
      const resolved = await dns.lookup(hostname, { all: true });
      addresses = resolved.map((entry) => entry.address);
    } catch {
      return { ok: false, error: `Could not resolve webhook host "${hostname}"` };
    }
  }

  if (addresses.length === 0) {
    return { ok: false, error: `Could not resolve webhook host "${hostname}"` };
  }

  if (addresses.some(isBlockedAddress)) {
    return {
      ok: false,
      error:
        "Webhook URLs may not point at loopback, link-local or private addresses. " +
        "Set TAMAM_ALLOW_PRIVATE_WEBHOOKS=1 to allow them.",
    };
  }

  return { ok: true };
}
