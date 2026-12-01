// Hotkeys like "Ctrl+Space" or "Alt+Z". Matched on KeyboardEvent.code so
// Alt+Z works on macOS (where event.key would be "Ω").

export interface Hotkey {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  /** KeyboardEvent.code, e.g. "Space", "KeyZ", "Digit1", "F2". */
  code: string;
}

export const DEFAULT_HOTKEY = "Ctrl+Space";
export const DEFAULT_ALT_HOTKEY = "Alt+Z";

const NAMED: Record<string, string> = {
  space: "Space",
  enter: "Enter",
  tab: "Tab",
  period: "Period",
  comma: "Comma",
  slash: "Slash",
  semicolon: "Semicolon",
  quote: "Quote",
  backquote: "Backquote",
  minus: "Minus",
  equal: "Equal",
  ".": "Period",
  ",": "Comma",
  "/": "Slash",
  ";": "Semicolon",
  "'": "Quote",
  "`": "Backquote",
  "-": "Minus",
  "=": "Equal",
};

/** Parse "Ctrl+Shift+K". Returns null for empty or invalid strings. */
export function parseHotkey(spec: string): Hotkey | null {
  const parts = spec
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) return null;
  const hk: Hotkey = { ctrl: false, alt: false, shift: false, meta: false, code: "" };
  for (const [idx, raw] of parts.entries()) {
    const p = raw.toLowerCase();
    const last = idx === parts.length - 1;
    if (!last) {
      if (p === "ctrl" || p === "control") hk.ctrl = true;
      else if (p === "alt" || p === "option" || p === "opt") hk.alt = true;
      else if (p === "shift") hk.shift = true;
      else if (p === "meta" || p === "cmd" || p === "command" || p === "super") hk.meta = true;
      else return null;
      continue;
    }
    if (/^[a-z]$/.test(p)) hk.code = `Key${p.toUpperCase()}`;
    else if (/^[0-9]$/.test(p)) hk.code = `Digit${p}`;
    else if (/^f([1-9]|1[0-2])$/.test(p)) hk.code = p.toUpperCase();
    else if (NAMED[p]) hk.code = NAMED[p]!;
    else if (/^(Key[A-Z]|Digit[0-9])$/.test(raw)) hk.code = raw;
    else return null;
  }
  // Require a modifier (a bare letter would break typing), except F-keys.
  if (!hk.ctrl && !hk.alt && !hk.meta && !/^F\d+$/.test(hk.code)) return null;
  return hk;
}

export function formatHotkey(hk: Hotkey): string {
  const mods = [hk.ctrl && "Ctrl", hk.alt && "Alt", hk.shift && "Shift", hk.meta && "Cmd"].filter(Boolean);
  const key = hk.code.replace(/^Key/, "").replace(/^Digit/, "");
  return [...mods, key].join("+");
}

export interface KeyLike {
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}

export function matchHotkey(e: KeyLike, hk: Hotkey | null): boolean {
  if (!hk) return false;
  return (
    e.code === hk.code && e.ctrlKey === hk.ctrl && e.altKey === hk.alt && e.shiftKey === hk.shift && e.metaKey === hk.meta
  );
}
