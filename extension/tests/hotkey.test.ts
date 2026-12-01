import { describe, expect, test } from "bun:test";
import { formatHotkey, matchHotkey, parseHotkey } from "../src/hotkey";

const ev = (code: string, mods: Partial<Record<"ctrlKey" | "altKey" | "shiftKey" | "metaKey", boolean>> = {}) => ({
  code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods,
});

describe("hotkeys", () => {
  test("Ctrl+Space", () => {
    const hk = parseHotkey("Ctrl+Space");
    expect(hk).toEqual({ ctrl: true, alt: false, shift: false, meta: false, code: "Space" });
    expect(matchHotkey(ev("Space", { ctrlKey: true }), hk)).toBe(true);
    expect(matchHotkey(ev("Space", { ctrlKey: true, shiftKey: true }), hk)).toBe(false);
    expect(matchHotkey(ev("Space", { metaKey: true }), hk)).toBe(false);
  });
  test("Alt+Z matches by code (macOS gives key=\u03a9)", () => {
    expect(matchHotkey(ev("KeyZ", { altKey: true }), parseHotkey("alt+z"))).toBe(true);
  });
  test("aliases and format", () => {
    expect(formatHotkey(parseHotkey("control+shift+k")!)).toBe("Ctrl+Shift+K");
    expect(formatHotkey(parseHotkey("Option+1")!)).toBe("Alt+1");
    expect(parseHotkey("Cmd+.")!.code).toBe("Period");
    expect(parseHotkey("F2")!.code).toBe("F2");
  });
  test("rejects bare keys and junk", () => {
    expect(parseHotkey("")).toBeNull();
    expect(parseHotkey("z")).toBeNull();
    expect(parseHotkey("Hyper+Z")).toBeNull();
    expect(parseHotkey("Ctrl+Banana")).toBeNull();
    expect(matchHotkey(ev("Space"), null)).toBe(false);
  });
});
