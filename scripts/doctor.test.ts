import { describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { envCheck, inspectField, intervalMs, portsCheck, siteUrlCheck, stampTime } from "./doctor.ts";
import { badPort, maskSecret, publicOrigin } from "./urls.ts";

const full = {
  OVERLEAF_INVITE_TOKEN_SECRET: "x",
  OVERLEAF_PORT: "8600",
  OVERLEAF_SITE_URL: "http://127.0.0.1:8600",
  OVERLEAF_VERSION: "6.1.2",
  MCP_TOKEN: "t",
  ZOTERO_SECRET: "z",
  OVERLEAF_EMAIL: "a@b.c",
  OVERLEAF_PASSWORD: "p",
};

describe("doctor", () => {
  test("no .env -> bun run setup", () => {
    expect(envCheck({}, false)).toMatchObject({ ok: false, fix: "bun run setup" });
  });
  test("missing keys are named, values never echoed", () => {
    const c = envCheck({ ...full, MCP_TOKEN: "", OVERLEAF_DOMAIN: "ex.org" }, true);
    expect(c).toMatchObject({ ok: false, fix: "bun run setup --domain ex.org" });
    expect(c.detail).toContain("MCP_TOKEN");
    const secrets = { ...full, MCP_TOKEN: "tok-SECRET-1", OVERLEAF_PASSWORD: "pw-SECRET-2" };
    expect(JSON.stringify(envCheck(secrets, true))).not.toContain("SECRET");
  });
  test("hosted site URL must match domain + https port", () => {
    const hosted = { ...full, OVERLEAF_DOMAIN: "ex.org", COMPOSE_PROFILES: "hosted", OVERLEAF_SITE_URL: "https://ex.org" };
    expect(siteUrlCheck(hosted).ok).toBe(true);
    expect(siteUrlCheck({ ...hosted, OVERLEAF_HTTPS_PORT: "8443" })).toMatchObject({ ok: false, fix: "bun run setup --domain ex.org" });
    expect(siteUrlCheck({ ...hosted, OVERLEAF_HTTPS_PORT: "8443", OVERLEAF_SITE_URL: "https://ex.org:8443" }).ok).toBe(true);
    expect(siteUrlCheck({ ...hosted, COMPOSE_PROFILES: "backup" }).ok).toBe(false);
  });
  test("inspectField reads docker inspect JSON (pulled vs built)", () => {
    expect(inspectField('[{"Image":"sha256:abc","RepoDigests":["sharelatex/sharelatex@sha256:1"]}]', "RepoDigests")).toEqual(["sharelatex/sharelatex@sha256:1"]);
    expect(inspectField('[{"RepoDigests":[]}]', "RepoDigests")).toEqual([]);
    expect(inspectField('[{"Image":"sha256:abc"}]', "Image")).toBe("sha256:abc");
    expect(inspectField("not json", "Image")).toBeUndefined();
  });
  test("stamps and intervals", () => {
    expect(stampTime("2026-01-02T030405Z")).toBe(Date.UTC(2026, 0, 2, 3, 4, 5));
    expect(stampTime("2026-01-02T0304Z")).toBe(Date.UTC(2026, 0, 2, 3, 4, 0));
    expect(stampTime("nope")).toBeNull();
    expect(intervalMs("30m")).toBe(1_800_000);
    expect(intervalMs(undefined)).toBe(6 * 3_600_000);
  });
  test("a taken port fails with a setup command that moves it", async () => {
    const srv = createServer();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;
    try {
      const c = await portsCheck({ OVERLEAF_PORT: String(port) }, new Set(), false);
      expect(c).toMatchObject({ ok: false, fix: `bun run setup --port ${port + 1}` });
      expect((await portsCheck({ OVERLEAF_PORT: String(port) }, new Set([port]), false)).ok).toBe(true);
    } finally {
      srv.close();
    }
  });
});

describe("urls", () => {
  test("publicOrigin adds only a non-default https port", () => {
    expect(publicOrigin({ OVERLEAF_DOMAIN: "ex.org" })).toBe("https://ex.org");
    expect(publicOrigin({ OVERLEAF_DOMAIN: "ex.org", OVERLEAF_HTTPS_PORT: "443" })).toBe("https://ex.org");
    expect(publicOrigin({ OVERLEAF_DOMAIN: "localhost", OVERLEAF_HTTPS_PORT: "8443" })).toBe("https://localhost:8443");
  });
  test("maskSecret keeps the last 4", () => {
    expect(maskSecret("abcdefgh1234")).toBe("***1234");
    expect(maskSecret(undefined)).toBe("");
  });
  test("badPort", () => {
    expect(badPort("https-port", "8443")).toBeNull();
    expect(badPort("https-port", "0")).toContain("--https-port");
    expect(badPort("https-port", "abc")).toContain("abc");
  });
});
