// Messages between the content script (isolated world: popup + API) and the
// page script (page world: CodeMirror). Sent with window.postMessage; every
// message after the handshake carries the nonce the content script chose.

export const PAGE_SRC = "overleaf-zotero:page";
export const CONTENT_SRC = "overleaf-zotero:content";

export interface Coords {
  left: number;
  top: number;
  bottom: number;
}

export type ContentToPage =
  | { src: typeof CONTENT_SRC; type: "init"; nonce: string; hotkeys: string[] }
  | { src: typeof CONTENT_SRC; type: "insert"; nonce: string; key: string; id: number }
  | { src: typeof CONTENT_SRC; type: "close"; nonce: string };

export type PageToContent =
  | { src: typeof PAGE_SRC; type: "ready" }
  | {
      src: typeof PAGE_SRC;
      type: "open";
      nonce: string;
      /** "" when the cursor is in an empty slot or outside a cite. */
      partial: string;
      otherKeys: string[];
      inCite: boolean;
      coords: Coords;
      dark: boolean;
      /** "codemirror" when the EditorView was found, else "dom". */
      via: "codemirror" | "dom";
    }
  | { src: typeof PAGE_SRC; type: "inserted"; nonce: string; id: number; ok: boolean; via: string };

export function isPageMessage(d: unknown): d is PageToContent {
  return !!d && typeof d === "object" && (d as { src?: unknown }).src === PAGE_SRC;
}

export function isContentMessage(d: unknown): d is ContentToPage {
  return !!d && typeof d === "object" && (d as { src?: unknown }).src === CONTENT_SRC;
}
