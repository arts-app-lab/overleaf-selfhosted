import { describe, expect, test } from "bun:test";
import { planImport, versionProblem } from "./toolkit.ts";

describe("planImport", () => {
  test("overleaf-runtime backup.sh tarball", () => {
    const r = planImport(["mongo.archive.gz", "overleaf-data.tar", "version"]);
    expect(r.plan).toEqual({
      format: "overleaf-runtime",
      mongo: { kind: "archive", member: "mongo.archive.gz", gzip: true },
      data: { kind: "tar", member: "overleaf-data.tar" },
      version: "version",
    });
  });

  test("tarred toolkit folder with an archive dump, ./ spelling kept for extraction", () => {
    const r = planImport([
      "./",
      "./mongo.archive.gz",
      "./config/version",
      "./data/overleaf/",
      "./data/overleaf/data/user_files/abc_def",
      "./data/overleaf/data/history/overleaf-project-blobs/x",
      "./data/mongo/WiredTiger",
    ]);
    expect(r.plan?.format).toBe("toolkit");
    expect(r.plan?.mongo).toEqual({ kind: "archive", member: "./mongo.archive.gz", gzip: true });
    expect(r.plan?.data).toEqual({ kind: "dir", member: "./data/overleaf/data", root: "data/overleaf" });
    expect(r.plan?.version).toBe("./config/version");
  });

  test("mongodump --out directory and a bare data dir at the root", () => {
    const r = planImport([
      "dump/sharelatex/users.bson.gz",
      "dump/sharelatex/users.metadata.json.gz",
      "dump/sharelatex/projects.bson.gz",
      "data/template_files/t1",
      "data/history/chunks/1",
    ]);
    expect(r.plan?.mongo).toEqual({ kind: "dir", member: "dump/sharelatex", parent: "dump", gzip: true });
    expect(r.plan?.data).toEqual({ kind: "dir", member: "data", root: "" });
    expect(r.plan?.version).toBeUndefined();
  });

  test("dump directory at the top level restores from .", () => {
    const r = planImport(["sharelatex/users.bson", "overleaf/data/user_files/a"]);
    expect(r.plan?.mongo).toEqual({ kind: "dir", member: "sharelatex", parent: ".", gzip: false });
    expect(r.plan?.data).toEqual({ kind: "dir", member: "overleaf/data", root: "overleaf" });
  });

  test("raw mongo files without a dump are refused with the export recipe", () => {
    const r = planImport(["data/mongo/WiredTiger", "data/mongo/collection-0.wt", "data/overleaf/data/user_files/a"]);
    expect(r.error).toMatch(/raw data files/);
    expect(r.next).toContain("mongodump");
  });

  test("missing Overleaf files", () => {
    const r = planImport(["mongo.archive.gz", "version"]);
    expect(r.error).toMatch(/No Overleaf files/);
  });

  test("ambiguous dumps", () => {
    expect(planImport(["a.archive.gz", "b.archive", "overleaf-data.tar"]).error).toMatch(/Two Mongo dumps/);
  });
});

describe("versionProblem", () => {
  test("6.1.2 toolkit into 6.3.0 is fine", () => expect(versionProblem("6.1.2", "6.3.0")).toBeNull());
  test("newer source is refused", () => expect(versionProblem("6.4.0", "6.3.0")).toMatchObject({ next: "bun run upgrade --to 6.4.0   (then rerun this import)" }));
  test("one major behind warns", () => expect(versionProblem("5.5.4", "6.3.0")).toHaveProperty("warn"));
  test("two majors behind is refused", () => expect(versionProblem("4.2.0", "6.3.0")).toHaveProperty("error"));
  test("unknown version warns", () => expect(versionProblem(undefined, "6.3.0")).toHaveProperty("warn"));
});
