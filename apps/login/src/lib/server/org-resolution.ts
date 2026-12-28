import "server-only";

import { getDefaultOrg, getOrgsByDomain, ServiceConfig } from "@/lib/server/zitadel";
import { ReadonlyHeaders } from "next/dist/server/web/spec-extension/adapters/headers";
import { getInstanceHost, getPublicHost } from "./host";
import { createLogger } from "./logger";

const logger = createLogger("org-resolution");

export type OrgResolutionSource = "param" | "domain" | "host" | "default" | "none";

export type ResolvedOrganization = {
  /**
   * The organization id that should be used for org-scoped settings
   * (login policy, branding, password complexity, IDPs, ...).
   *
   * Undefined when no organization could be resolved at all (e.g. instance
   * has no default org and host/param discovery did not match anything).
   */
  organization?: string;
  /**
   * The instance default organization id. Always set when the instance has a
   * default org configured, regardless of how `organization` was resolved.
   * Callers that need to distinguish between "user-supplied org" and "fallback
   * org" should compare `organization === defaultOrganization`.
   */
  defaultOrganization?: string;
  /** How `organization` was determined. */
  source: OrgResolutionSource;
};

export type ResolveOrganizationCommand = {
  headers: ReadonlyHeaders;
  serviceConfig: ServiceConfig;
  /** Explicit `?organization=<id>` query parameter, if any. */
  queryOrganization?: string;
  /** Explicit `?primaryDomain=<domain>` query parameter, if any. */
  queryPrimaryDomain?: string;
};

/**
 * Resolve the active organization for a public-facing login page.
 *
 * Priority:
 *   1. `queryOrganization` — explicit org id wins.
 *   2. `queryPrimaryDomain` — looked up via the verified-domain index; only
 *      accepted when exactly one org matches.
 *   3. Host / subdomain — the public host (and its leading label) are tried
 *      against the verified-domain index. Only accepted when exactly one org
 *      matches. The leading label is skipped when the public host equals the
 *      instance host.
 *   4. Instance default organization (also returned as `defaultOrganization`).
 *
 * The host-based lookup is best-effort: when there is no unique match we fall
 * through to the instance default so the page never errors out.
 */
export async function resolveOrganization({
  headers,
  serviceConfig,
  queryOrganization,
  queryPrimaryDomain,
}: ResolveOrganizationCommand): Promise<ResolvedOrganization> {
  const defaultOrg = await getDefaultOrg({ serviceConfig }).catch(() => null);
  const defaultOrganization = defaultOrg?.id;

  if (queryOrganization) {
    return { organization: queryOrganization, defaultOrganization, source: "param" };
  }

  if (queryPrimaryDomain) {
    const normalized = normalizeDomain(queryPrimaryDomain);
    if (normalized) {
      const fromDomain = await lookupOrgByDomain(serviceConfig, normalized);
      if (fromDomain) {
        return { organization: fromDomain, defaultOrganization, source: "domain" };
      }
    }
  }

  const fromHost = await lookupOrgFromHost(headers, serviceConfig);
  if (fromHost) {
    return { organization: fromHost, defaultOrganization, source: "host" };
  }

  if (defaultOrganization) {
    return { organization: defaultOrganization, defaultOrganization, source: "default" };
  }

  return { source: "none" };
}

async function lookupOrgByDomain(serviceConfig: ServiceConfig, domain: string): Promise<string | undefined> {
  try {
    const orgs = await getOrgsByDomain({ serviceConfig, domain });
    if (orgs?.result && orgs.result.length === 1) {
      return orgs.result[0].id;
    }
  } catch (error) {
    // Best-effort: domain lookup failures fall through to the next strategy.
    // Logged at debug level so operators can correlate misses with API issues
    // without flooding production logs.
    logger.debug("getOrgsByDomain failed", { domain, error: (error as Error).message });
  }
  return undefined;
}

async function lookupOrgFromHost(headers: ReadonlyHeaders, serviceConfig: ServiceConfig): Promise<string | undefined> {
  let publicHost: string;
  try {
    publicHost = getPublicHost(headers);
  } catch {
    return undefined;
  }

  const candidates = orgDomainCandidates(publicHost, getInstanceHost(headers));
  for (const candidate of candidates) {
    const orgId = await lookupOrgByDomain(serviceConfig, candidate);
    if (orgId) {
      return orgId;
    }
  }
  return undefined;
}

/**
 * Returns the ordered list of host labels that should be tried as verified
 * org domains, or an empty array when host-based discovery should be skipped.
 *
 * Ordering matters: the index of a ZITADEL org's verified domains may contain
 * either the canonical auto-generated FQDN (`<orgname>.<instance>`) or a short
 * custom label, so we try the most-specific candidate first and fall back to
 * the leading label.
 *
 * Skipped scenarios (returns `[]`):
 *   - empty host, bare `localhost`, IP literals (IPv4 and bracketed IPv6),
 *   - single-label hosts.
 *
 * When the public host equals the instance host, only the exact host is tried.
 */
export function orgDomainCandidates(publicHost: string, instanceHost: string | null): string[] {
  const host = stripPort(publicHost).toLowerCase();
  if (!host || host === "localhost" || isIpAddress(host)) {
    return [];
  }

  const instance = instanceHost ? stripPort(instanceHost).toLowerCase() : "";
  // `getInstanceHost` falls back to the `host` header, so without a proxy that
  // sets `x-zitadel-instance-host` both hosts are always equal, also on an org
  // subdomain that is registered as an instance domain. Try the exact host only:
  // the leading label of the real instance host must not select an org.
  if (instance && host === instance) {
    return host.includes(".") ? [host] : [];
  }

  if (instance && host.endsWith(`.${instance}`)) {
    const prefix = host.slice(0, -1 - instance.length);
    return uniqueCandidates(host, prefix);
  }

  // No instance host context: try the full host plus the leading label as
  // long as we have at least two labels. We deliberately allow two-label
  // hosts (e.g. `xyz.localhost`, `xyz.example.com`) because development and
  // single-tenant deployments commonly use them; the org-domain lookup will
  // simply return empty when there is no match.
  const labels = host.split(".");
  if (labels.length >= 2) {
    return uniqueCandidates(host, labels[0]);
  }
  return [];
}

function uniqueCandidates(full: string, prefix: string): string[] {
  if (!prefix || prefix === full) {
    return [full];
  }
  return [full, prefix];
}

/**
 * Normalize a user-supplied domain candidate before sending it to the API.
 *
 * Defense-in-depth — the API would reject malformed input anyway, but bounding
 * the length and normalizing case here:
 *   - avoids wasting RPCs on obviously-invalid input (e.g. 100 KB query strings),
 *   - makes case-insensitive lookups consistent (RFC 4343),
 *   - guarantees the returned `domain` query parameter is well-formed.
 *
 * Returns `undefined` when the candidate is empty or longer than the DNS
 * limit (253 octets per RFC 1035), so callers can skip the lookup entirely.
 */
function normalizeDomain(domain: string): string | undefined {
  const trimmed = domain.trim().toLowerCase();
  if (!trimmed || trimmed.length > 253) {
    return undefined;
  }
  return trimmed;
}

function stripPort(host: string): string {
  // IPv6 literals are wrapped in brackets (`[::1]:3000`) — split after the
  // closing bracket so we don't mistake the address colons for a port marker.
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end === -1 ? host : host.slice(0, end + 1);
  }
  const idx = host.indexOf(":");
  return idx === -1 ? host : host.slice(0, idx);
}

function isIpAddress(host: string): boolean {
  // IPv4
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return true;
  }
  // IPv6 in brackets, or any host that still contains ':' after stripPort()
  // (which only happens for unbracketed IPv6 literals).
  if (host.startsWith("[") || host.includes(":")) {
    return true;
  }
  return false;
}
