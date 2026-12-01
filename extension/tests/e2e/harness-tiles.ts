// @codemirror/view >= 6.39 (cmTile on DOM nodes), in case Overleaf upgrades.
import { EditorView, ViewPlugin } from "cm-view-tiles";
import { setup } from "./harness";
setup({ EditorView, ViewPlugin });
