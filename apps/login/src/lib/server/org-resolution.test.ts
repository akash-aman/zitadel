import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { orgDomainCandidates, resolveOrganization } from "./org-resolution";

vi.mock("./zitadel", () => ({
  getDefaultOrg: vi.fn(),
  getOrgsByDomain: vi.fn(),
}));

vi.mock("./host", () => ({
  getInstanceHost: vi.fn(),
  getPublicHost: vi.fn(),
}));

vi.mock("./logger", () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

const headers = {} as any;
const serviceConfig = { baseUrl: "https://example.com" };

describe("resolveOrganization", () => {
  let mockGetDefaultOrg: any;
  let mockGetOrgsByDomain: any;
  let mockGetInstanceHost: any;
  let mockGetPublicHost: any;

  beforeEach(async () => {
    vi.clearAllMocks();

    const { getDefaultOrg, getOrgsByDomain } = await import("./zitadel");
    const { getInstanceHost, getPublicHost } = await import("./host");

    mockGetDefaultOrg = vi.mocked(getDefaultOrg);
    mockGetOrgsByDomain = vi.mocked(getOrgsByDomain);
    mockGetInstanceHost = vi.mocked(getInstanceHost);
    mockGetPublicHost = vi.mocked(getPublicHost);

    mockGetDefaultOrg.mockResolvedValue({ id: "default-org" });
    mockGetOrgsByDomain.mockResolvedValue({ result: [] });
    mockGetInstanceHost.mockReturnValue(null);
    mockGetPublicHost.mockImplementation(() => {
      throw new Error("no host");
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  test("returns the explicit query organization id (param)", async () => {
    const result = await resolveOrganization({
      headers,
      serviceConfig,
      queryOrganization: "user-org",
    });

    expect(result).toEqual({
      organization: "user-org",
      defaultOrganization: "default-org",
      source: "param",
    });
    expect(mockGetOrgsByDomain).not.toHaveBeenCalled();
  });

  test("looks up organization by primaryDomain query (domain)", async () => {
    mockGetOrgsByDomain.mockResolvedValueOnce({ result: [{ id: "wpx-org" }] });

    const result = await resolveOrganization({
      headers,
      serviceConfig,
      queryPrimaryDomain: "wpx.example.com",
    });

    expect(mockGetOrgsByDomain).toHaveBeenCalledWith({ serviceConfig, domain: "wpx.example.com" });
    expect(result).toEqual({
      organization: "wpx-org",
      defaultOrganization: "default-org",
      source: "domain",
    });
  });

  test("falls back to default when primaryDomain matches multiple orgs", async () => {
    mockGetOrgsByDomain.mockResolvedValueOnce({ result: [{ id: "a" }, { id: "b" }] });

    const result = await resolveOrganization({
      headers,
      serviceConfig,
      queryPrimaryDomain: "shared.example.com",
    });

    expect(result).toEqual({
      organization: "default-org",
      defaultOrganization: "default-org",
      source: "default",
    });
  });

  test("normalizes the primaryDomain query (case + whitespace)", async () => {
    mockGetOrgsByDomain.mockResolvedValueOnce({ result: [{ id: "wpx-org" }] });

    const result = await resolveOrganization({
      headers,
      serviceConfig,
      queryPrimaryDomain: "  WPX.Example.COM  ",
    });

    expect(mockGetOrgsByDomain).toHaveBeenCalledWith({ serviceConfig, domain: "wpx.example.com" });
    expect(result.organization).toBe("wpx-org");
    expect(result.source).toBe("domain");
  });

  test("rejects oversized primaryDomain inputs without calling the API", async () => {
    const result = await resolveOrganization({
      headers,
      serviceConfig,
      queryPrimaryDomain: "a".repeat(254),
    });

    expect(mockGetOrgsByDomain).not.toHaveBeenCalled();
    expect(result.source).toBe("default");
  });

  test("ignores empty / whitespace-only primaryDomain", async () => {
    const result = await resolveOrganization({
      headers,
      serviceConfig,
      queryPrimaryDomain: "   ",
    });

    expect(mockGetOrgsByDomain).not.toHaveBeenCalled();
    expect(result.source).toBe("default");
  });

  test("infers organization from public host (full FQDN matches first)", async () => {
    mockGetPublicHost.mockReturnValue("wpx.auth.example.com");
    mockGetInstanceHost.mockReturnValue("auth.example.com");
    mockGetOrgsByDomain.mockResolvedValueOnce({ result: [{ id: "wpx-org" }] });

    const result = await resolveOrganization({ headers, serviceConfig });

    // First lookup uses the full host (matches ZITADEL's auto-generated
    // <orgname>.<instance> primaryDomain).
    expect(mockGetOrgsByDomain).toHaveBeenCalledWith({ serviceConfig, domain: "wpx.auth.example.com" });
    expect(result).toEqual({
      organization: "wpx-org",
      defaultOrganization: "default-org",
      source: "host",
    });
  });

  test("falls back from full host to leading subdomain label when first lookup misses", async () => {
    mockGetPublicHost.mockReturnValue("wpx.auth.example.com");
    mockGetInstanceHost.mockReturnValue("auth.example.com");
    mockGetOrgsByDomain
      .mockResolvedValueOnce({ result: [] }) // wpx.auth.example.com — no match
      .mockResolvedValueOnce({ result: [{ id: "wpx-org" }] }); // wpx — matches custom domain

    const result = await resolveOrganization({ headers, serviceConfig });

    expect(mockGetOrgsByDomain).toHaveBeenNthCalledWith(1, { serviceConfig, domain: "wpx.auth.example.com" });
    expect(mockGetOrgsByDomain).toHaveBeenNthCalledWith(2, { serviceConfig, domain: "wpx" });
    expect(result.organization).toBe("wpx-org");
    expect(result.source).toBe("host");
  });

  test("matches ZITADEL auto-generated <org>.localhost on test.localhost", async () => {
    // Regression for the case observed against the local docker-compose stack
    // where the test org's primaryDomain is `test.localhost`.
    mockGetPublicHost.mockReturnValue("test.localhost");
    mockGetInstanceHost.mockReturnValue("localhost");
    mockGetOrgsByDomain.mockResolvedValueOnce({ result: [{ id: "test-org" }] });

    const result = await resolveOrganization({ headers, serviceConfig });

    expect(mockGetOrgsByDomain).toHaveBeenCalledWith({ serviceConfig, domain: "test.localhost" });
    expect(result.organization).toBe("test-org");
    expect(result.source).toBe("host");
  });

  test("falls back to default org when host has no unique match", async () => {
    mockGetPublicHost.mockReturnValue("wpx.auth.example.com");
    mockGetInstanceHost.mockReturnValue("auth.example.com");
    mockGetOrgsByDomain.mockResolvedValue({ result: [] });

    const result = await resolveOrganization({ headers, serviceConfig });

    expect(result).toEqual({
      organization: "default-org",
      defaultOrganization: "default-org",
      source: "default",
    });
  });

  test("resolves the org by exact host when host equals instance host", async () => {
    mockGetInstanceHost.mockReturnValue("wpx.auth.example.com");
    mockGetPublicHost.mockReturnValue("wpx.auth.example.com");
    mockGetOrgsByDomain.mockResolvedValueOnce({ result: [{ id: "wpx-org" }] });

    const result = await resolveOrganization({ headers, serviceConfig });

    expect(mockGetOrgsByDomain).toHaveBeenCalledTimes(1);
    expect(mockGetOrgsByDomain).toHaveBeenCalledWith({ serviceConfig, domain: "wpx.auth.example.com" });
    expect(result).toEqual({ organization: "wpx-org", defaultOrganization: "default-org", source: "host" });
  });

  test("uses the default org on the instance host without trying its leading label", async () => {
    mockGetInstanceHost.mockReturnValue("auth.example.com");
    mockGetPublicHost.mockReturnValue("auth.example.com");

    const result = await resolveOrganization({ headers, serviceConfig });

    expect(mockGetOrgsByDomain).toHaveBeenCalledTimes(1);
    expect(mockGetOrgsByDomain).toHaveBeenCalledWith({ serviceConfig, domain: "auth.example.com" });
    expect(result).toEqual({ organization: "default-org", defaultOrganization: "default-org", source: "default" });
  });

  test("returns 'none' source when no default org is configured and nothing else matches", async () => {
    mockGetDefaultOrg.mockResolvedValueOnce(null);

    const result = await resolveOrganization({ headers, serviceConfig });

    expect(result).toEqual({ source: "none" });
  });

  test("query param wins over primaryDomain and host", async () => {
    mockGetPublicHost.mockReturnValue("wpx.auth.example.com");
    mockGetInstanceHost.mockReturnValue("auth.example.com");
    mockGetOrgsByDomain.mockResolvedValue({ result: [{ id: "wpx-org" }] });

    const result = await resolveOrganization({
      headers,
      serviceConfig,
      queryOrganization: "explicit-org",
      queryPrimaryDomain: "wpx.example.com",
    });

    expect(result.organization).toBe("explicit-org");
    expect(result.source).toBe("param");
    expect(mockGetOrgsByDomain).not.toHaveBeenCalled();
  });

  test("getDefaultOrg failures degrade gracefully", async () => {
    mockGetDefaultOrg.mockRejectedValueOnce(new Error("boom"));

    const result = await resolveOrganization({ headers, serviceConfig });

    expect(result).toEqual({ source: "none" });
  });
});

describe("orgDomainCandidates", () => {
  test("returns full FQDN then leading label for org.<instance>", () => {
    expect(orgDomainCandidates("wpx.auth.example.com", "auth.example.com")).toEqual(["wpx.auth.example.com", "wpx"]);
  });

  test("matches the docker-compose case test.localhost on instance localhost", () => {
    expect(orgDomainCandidates("test.localhost", "localhost")).toEqual(["test.localhost", "test"]);
  });

  test("returns only the exact host when host equals instance host", () => {
    expect(orgDomainCandidates("auth.example.com", "auth.example.com")).toEqual(["auth.example.com"]);
    expect(orgDomainCandidates("auth.example.com:443", "auth.example.com")).toEqual(["auth.example.com"]);
    expect(orgDomainCandidates("zitadel", "zitadel")).toEqual([]);
  });

  test("strips port before comparing", () => {
    expect(orgDomainCandidates("wpx.auth.example.com:443", "auth.example.com")).toEqual(["wpx.auth.example.com", "wpx"]);
  });

  test("returns full host plus leading label when no instance context but at least two labels", () => {
    expect(orgDomainCandidates("wpx.example.com", null)).toEqual(["wpx.example.com", "wpx"]);
  });

  test("two-label host without instance context yields full + leading", () => {
    expect(orgDomainCandidates("test.localhost", null)).toEqual(["test.localhost", "test"]);
  });

  test("returns empty list for bare localhost / IPv4 / single-label hosts", () => {
    expect(orgDomainCandidates("localhost", null)).toEqual([]);
    expect(orgDomainCandidates("localhost:3000", null)).toEqual([]);
    expect(orgDomainCandidates("127.0.0.1", null)).toEqual([]);
    expect(orgDomainCandidates("10.0.0.1:3000", null)).toEqual([]);
    expect(orgDomainCandidates("example", null)).toEqual([]);
  });

  test("returns empty list for IPv6 addresses (bracketed and bare)", () => {
    expect(orgDomainCandidates("[::1]", null)).toEqual([]);
    expect(orgDomainCandidates("[::1]:3000", null)).toEqual([]);
    expect(orgDomainCandidates("fe80::1", null)).toEqual([]);
  });
});
