import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { Agent } from "undici";
import { ConnectorError } from "../connector.js";

const refused = () => new ConnectorError("public_host_required");
export function publicAddress(value: string): boolean {
  if (!isIP(value)) return false;
  const ip = ipaddr.parse(value);
  if (ip.range() !== "unicast") return false;
  if (ip.kind() === "ipv6") return ip.match(ipaddr.parse("2000::"), 3) &&
    !["2001::/23","2001:db8::/32","2002::/16","3fff::/20"].some(net => ip.match(ipaddr.parseCIDR(net)));
  return !["192.0.0.0/24","192.88.99.0/24"].some(net => ip.match(ipaddr.parseCIDR(net)));
}
export function hostName(raw: string, personal = false) {
  const host = raw.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (isIP(host)) {
    if (!personal && !publicAddress(host)) throw refused();
  } else if (personal) {
    if (!/^[a-z0-9][a-z0-9.-]{0,252}$/.test(host) || host.includes("..")) throw refused();
  } else if (host.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(host) ||
    /(?:^|\.)(?:localhost|internal|local|lan|home|arpa|onion)$/.test(host)) throw refused();
  return host;
}
export function publicUrl(raw: string, personal = false) {
  let url: URL;
  try { url = new URL(raw); } catch { throw refused(); }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || /[\s\\]/.test(raw)) throw refused();
  hostName(url.hostname,personal);
  return url;
}
export async function resolvePublic(raw: string, resolve = lookup) {
  const host = hostName(raw);
  const answers = await resolve(host, { all: true, verbatim: true }).catch(() => []);
  if (!answers.length || answers.some(a => !publicAddress(a.address))) throw refused();
  return answers;
}

// Validate at socket creation. Never hand an unchecked second DNS lookup to the transport.
const dispatcher = new Agent({ connect: { rejectUnauthorized: true, minVersion: "TLSv1.2",
  lookup(host, options, callback) {
    void resolvePublic(host).then(rows => {
      const matches = rows.filter(row => !options.family || row.family === options.family);
      if (!matches[0]) return callback(refused(), "", 0);
      if (options.all) callback(null, matches);
      else callback(null, matches[0].address, matches[0].family);
    }, () => callback(refused(), "", 0));
  },
} });
export const publicFetch: typeof fetch = (input, init) => {
  publicUrl(input instanceof Request ? input.url : String(input));
  const options = { ...init, redirect: "error" as const, dispatcher };
  return fetch(input, options);
};
