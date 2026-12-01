// Wiring for the hosted server (src/http.ts): background sync + the extension HTTP API.
import type { AppContext } from "../context.js";
import { ZoteroHttpApi } from "./http-api.js";
import { zoteroService } from "./service.js";

/** ZOTERO_SYNC=0 turns the background runner off; the HTTP API and tools still work. */
export function startZotero(context: AppContext, homeDir?: string): ZoteroHttpApi {
  const service = zoteroService(context, homeDir);
  if ((process.env.ZOTERO_SYNC ?? "1") !== "0") service.start();
  return new ZoteroHttpApi(service);
}
