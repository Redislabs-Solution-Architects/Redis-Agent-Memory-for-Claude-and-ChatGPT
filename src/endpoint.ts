import { isIPv4 } from "node:net";

/**
 * A Redis Agent Memory endpoint may carry the store API key, so it must use HTTPS.
 * Plain HTTP is accepted only on the loopback interface, where the key never leaves
 * the machine; that is how a local self-managed deployment (deploy/kind) is reached.
 * URL credentials are refused either way.
 */
export function isAllowedMemoryEndpoint(url: URL): boolean {
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && isLoopbackHost(url.hostname);
}

function isLoopbackHost(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  return isIPv4(hostname) && hostname.startsWith("127.");
}
