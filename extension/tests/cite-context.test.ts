import { describe, expect, test } from "bun:test";
import { computeInsert, findCiteContext, isEscaped } from "../src/cite-context";

/** "|" marks the cursor. */
function at(s: string) {
  const pos = s.indexOf("|");
  return { text: s.slice(0, pos) + s.slice(pos + 1), pos };
}
function ctx(s: string) {
  const { text, pos } = at(s);
  return findCiteContext(text, pos);
}
function apply(s: string, key: string) {
  const { text, pos } = at(s);
  const c = findCiteContext(text, pos);
  const e = computeInsert(text, pos, key, c);
  const out = text.slice(0, e.from) + e.insert + text.slice(e.to);
  return out.slice(0, e.cursor) + "|" + out.slice(e.cursor);
}

describe("findCiteContext: commands", () => {
  const cmds = [
    "cite", "citep", "citet", "parencite", "textcite", "autocite", "footcite", "nocite",
    "Parencite", "Textcite", "citealp", "citeauthor", "supercite", "smartcite", "Citep",
  ];
  for (const c of cmds) {
    test(`\\${c}{|}`, () => expect(ctx(`see \\${c}{|}`)?.command).toBe(c));
  }
  test("starred \\citet*{|}", () => expect(ctx("\\citet*{|}")?.command).toBe("citet"));
  test("multicite \\cites{a}{|}", () => expect(ctx("\\cites{a}{|}")?.command).toBe("cites"));
  test("not a cite command", () => {
    expect(ctx("\\textbf{|}")).toBeNull();
    expect(ctx("\\ref{|}")).toBeNull();
    expect(ctx("\\excited{|}")).toBeNull();
    expect(ctx("\\citexyz{|}")).toBeNull();
  });
  test("\\cite{a}{|} is not a cite (only multicite takes several groups)", () => {
    expect(ctx("\\cite{a}{|}")).toBeNull();
  });
});

describe("findCiteContext: optional args", () => {
  test("\\cite[p.~3]{|}", () => expect(ctx("\\cite[p.~3]{|}")?.command).toBe("cite"));
  test("\\parencite[see][p.~3]{|}", () => expect(ctx("\\parencite[see][p.~3]{|}")?.command).toBe("parencite"));
  test("space before brace", () => expect(ctx("\\cite [p. 3] {|}")?.command).toBe("cite"));
  test("cursor inside the optional arg is not a cite", () => expect(ctx("\\cite[p.|]{a}")).toBeNull());
  test("optional arg with brackets inside braces", () => expect(ctx("\\cite[{[x]}]{|}")).not.toBeNull());
});

describe("findCiteContext: cursor positions", () => {
  test("empty arg", () => {
    const c = ctx("\\cite{|}")!;
    expect(c.partial).toBe("");
    expect(c.otherKeys).toEqual([]);
    expect(c.closed).toBe(true);
  });
  test("partial key", () => expect(ctx("\\cite{smi|}")!.partial).toBe("smi"));
  test("cursor in the middle of a key", () => expect(ctx("\\cite{smi|th20}")!.partial).toBe("smith20"));
  test("multi-key after comma", () => {
    const c = ctx("\\cite{a,b,|}")!;
    expect(c.partial).toBe("");
    expect(c.otherKeys).toEqual(["a", "b"]);
  });
  test("multi-key with spaces", () => {
    const c = ctx("\\cite{a, b, c|}")!;
    expect(c.partial).toBe("c");
    expect(c.otherKeys).toEqual(["a", "b"]);
  });
  test("multi-key, cursor on first", () => {
    const c = ctx("\\cite{a|,b}")!;
    expect(c.partial).toBe("a");
    expect(c.otherKeys).toEqual(["b"]);
  });
  test("unclosed brace", () => {
    const c = ctx("We know \\cite{knuth|")!;
    expect(c.partial).toBe("knuth");
    expect(c.closed).toBe(false);
  });
  test("after the closing brace is outside", () => expect(ctx("\\cite{a}|")).toBeNull());
  test("before the command is outside", () => expect(ctx("|\\cite{a}")).toBeNull());
  test("between command and brace is outside", () => expect(ctx("\\cite|{a}")).toBeNull());
  test("nested group inside a cite arg", () => expect(ctx("\\cite{a{|}}")).toBeNull());
  test("arg spanning lines", () => expect(ctx("\\cite{a,\n  b,\n  |}")!.otherKeys).toEqual(["a", "b"]));
  test("plain text", () => expect(ctx("hello |world")).toBeNull());
  test("start and end of text", () => {
    expect(findCiteContext("", 0)).toBeNull();
    expect(findCiteContext("\\cite{", 6)?.command).toBe("cite");
  });
  test("out of range", () => expect(findCiteContext("abc", 9)).toBeNull());
});

describe("findCiteContext: escapes and comments", () => {
  test("escaped backslash: \\\\cite{ is a line break then text", () => expect(ctx("a\\\\cite{|}")).toBeNull());
  test("three backslashes: \\\\\\cite{ is a cite", () => expect(ctx("a\\\\\\cite{|}")?.command).toBe("cite"));
  test("escaped open brace is not a group", () => expect(ctx("\\cite\\{|")).toBeNull());
  test("escaped close brace inside does not close", () => {
    // \cite{a\}| : the \} is escaped, so we're still in the cite arg
    expect(ctx("\\cite{a\\}|")?.command).toBe("cite");
  });
  test("escaped brace after cite does not open", () => expect(ctx("\\cite{a} \\{|")).toBeNull());
  test("in a comment", () => expect(ctx("% \\cite{|}")).toBeNull());
  test("escaped percent is not a comment", () => expect(ctx("50\\% \\cite{|}")?.command).toBe("cite"));
  test("isEscaped", () => {
    expect(isEscaped("\\{", 1)).toBe(true);
    expect(isEscaped("\\\\{", 2)).toBe(false);
    expect(isEscaped("{", 0)).toBe(false);
  });
});

describe("computeInsert", () => {
  test("empty arg", () => expect(apply("\\cite{|}", "knuth84")).toBe("\\cite{knuth84|}"));
  test("unclosed arg", () => expect(apply("\\cite{|", "knuth84")).toBe("\\cite{knuth84|"));
  test("replaces the partial key", () => expect(apply("\\cite{knu|}", "knuth84")).toBe("\\cite{knuth84|}"));
  test("replaces the whole key under the cursor", () => expect(apply("\\cite{kn|uth}", "knuth84")).toBe("\\cite{knuth84|}"));
  test("after comma", () => expect(apply("\\cite{a,|}", "b")).toBe("\\cite{a,b|}"));
  test("after comma and space", () => expect(apply("\\cite{a, |}", "b")).toBe("\\cite{a, b|}"));
  test("between keys, empty slot", () => expect(apply("\\cite{a,|,c}", "b")).toBe("\\cite{a,b|,c}"));
  test("before a key, adds trailing comma", () => expect(apply("\\cite{| a}", "b")).toBe("\\cite{b|, a}"));
  test("after a key and a space, adds a comma", () => expect(apply("\\cite{a |}", "b")).toBe("\\cite{a, b|}"));
  test("middle key in multi-key", () => expect(apply("\\cite{a,x|,c}", "b")).toBe("\\cite{a,b|,c}"));
  test("with optional arg", () => expect(apply("\\cite[p.~3]{|}", "k")).toBe("\\cite[p.~3]{k|}"));
  test("outside a cite inserts \\cite{key}", () => expect(apply("as shown |.", "k")).toBe("as shown \\cite{k}|."));
  test("keys with colons and dashes", () => expect(apply("\\citep{doe:2020-a,|}", "x_1")).toBe("\\citep{doe:2020-a,x_1|}"));
});
