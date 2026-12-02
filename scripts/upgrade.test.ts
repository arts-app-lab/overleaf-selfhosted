import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { currentVersion, defaultVersion, envFor, imageRef, pickTarget } from "./upgrade.ts";

const ROOT = join(import.meta.dir, "..");
const tags = ["5.5.7", "5.5.8", "6.0.0", "6.2.2", "6.3.0", "6.3.4", "7.0.0", "7.1.0", "8.0.0"];

describe("pickTarget", () => {
  test("defaults to the newest release in the same major", () => {
    expect(pickTarget("6.3.0", tags)).toEqual({ target: "6.3.4" });
    expect(pickTarget("5.5.7", tags)).toEqual({ target: "5.5.8" });
  });
  test("on the newest of a major, suggests the next major without picking it", () => {
    const p = pickTarget("6.3.4", tags);
    expect(p.target).toBeNull();
    expect(p.note).toContain("--to 7.1.0");
  });
  test("refuses to skip a major", () => {
    expect(() => pickTarget("6.3.4", tags, "8.0.0")).toThrow(/skip a major/);
  });
  test("crosses a major only from the newest release of the current one", () => {
    expect(() => pickTarget("6.3.0", tags, "7.0.0")).toThrow(/--to 6.3.4/);
    expect(pickTarget("6.3.4", tags, "7.0.0")).toEqual({ target: "7.0.0" });
  });
  test("rejects unknown, older and malformed targets", () => {
    expect(() => pickTarget("6.3.0", tags, "6.9.9")).toThrow(/not a published release/);
    expect(() => pickTarget("6.3.4", tags, "6.3.0")).toThrow(/not newer/);
    expect(() => pickTarget("6.3.0", tags, "6.4")).toThrow(/X.Y.Z/);
  });
});

describe("version source", () => {
  test("OVERLEAF_VERSION, then a semver OVERLEAF_LOCAL_TAG, then the Dockerfile default", () => {
    expect(currentVersion({ OVERLEAF_VERSION: "6.2.2", OVERLEAF_LOCAL_TAG: "6.3.0" }, "6.3.0")).toBe("6.2.2");
    expect(currentVersion({ OVERLEAF_LOCAL_TAG: "6.1.0" }, "6.3.0")).toBe("6.1.0");
    expect(currentVersion({ OVERLEAF_LOCAL_TAG: "mine" }, "6.3.0")).toBe("6.3.0");
    expect(currentVersion({}, "6.3.0")).toBe("6.3.0");
  });
  test("a LOCAL_TAG with a variant suffix still reads as its version", () => {
    expect(currentVersion({ OVERLEAF_LOCAL_TAG: "6.2.2-full" }, "6.3.0")).toBe("6.2.2");
  });
  test("upgrading moves a legacy tag's version, keeps its suffix, drops a stock OVERLEAF_IMAGE", () => {
    expect(envFor({ OVERLEAF_LOCAL_TAG: "6.3.0", OVERLEAF_IMAGE: "sharelatex/sharelatex:6.3.0" }, "6.3.0", "6.3.4")).toEqual({
      OVERLEAF_VERSION: "6.3.4",
      OVERLEAF_LOCAL_TAG: "6.3.4",
      OVERLEAF_IMAGE: undefined,
    });
    expect(envFor({ OVERLEAF_LOCAL_TAG: "6.3.0-full" }, "6.3.0", "6.3.4")).toEqual({ OVERLEAF_VERSION: "6.3.4", OVERLEAF_LOCAL_TAG: "6.3.4-full" });
    expect(envFor({ OVERLEAF_VERSION: "6.3.0" }, "6.3.0", "6.3.4")).toEqual({ OVERLEAF_VERSION: "6.3.4" });
    expect(() => envFor({ OVERLEAF_LOCAL_TAG: "mine" }, "6.3.0", "6.3.4")).toThrow(/custom image tag/);
    expect(() => envFor({ OVERLEAF_IMAGE: "me/overleaf:x" }, "6.3.0", "6.3.4")).toThrow(/custom base image/);
  });
  test("image ref follows OVERLEAF_VERSION + OVERLEAF_TEXLIVE unless LOCAL_TAG pins it", () => {
    expect(imageRef({ OVERLEAF_VERSION: "6.3.4" })).toBe("ghcr.io/arts-app-lab/overleaf-selfhosted:6.3.4-lean");
    expect(imageRef({ OVERLEAF_VERSION: "6.3.4", OVERLEAF_TEXLIVE: "full" })).toBe("ghcr.io/arts-app-lab/overleaf-selfhosted:6.3.4-full");
    expect(imageRef({ OVERLEAF_VERSION: "6.3.4", OVERLEAF_LOCAL_TAG: "6.3.4", OVERLEAF_IMAGE_NAME: "sharelatex/sharelatex" })).toBe("sharelatex/sharelatex:6.3.4");
  });
  test("the version is only hard-coded in docker/Dockerfile", () => {
    const v = defaultVersion();
    expect(v).toMatch(/^\d+\.\d+\.\d+$/);
    for (const f of ["docker-compose.yml", ".github/workflows/image.yml", ".env.example"]) {
      const text = readFileSync(join(ROOT, f), "utf8");
      expect(text).not.toContain(v);
      expect(text).not.toMatch(/sharelatex:\d/);
    }
  });
});
