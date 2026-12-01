export type LibraryType = "user" | "group";
export type BibFormat = "bibtex" | "biblatex";

export interface LibraryRef {
  type: LibraryType;
  id: string;
}

/** A Zotero library (or one collection of it) kept in sync with one .bib file in one Overleaf project. */
export interface ZoteroLink {
  projectId: string;
  projectName?: string;
  /** Overleaf user id the link acts as when writing the project (see ZoteroService.contextFor). */
  ownerUserId: string;
  library: LibraryRef;
  collectionKey?: string;
  collectionName?: string;
  /** AES-256-GCM encrypted Zotero API key (see crypto.ts). */
  apiKeyEnc: string;
  file: string;
  format: BibFormat;
  /** Zotero library version of the last successful sync; 0 = never synced. */
  version: number;
  /** Items outside the linked collection that were added with zotero_cite / POST cite. */
  pinned: string[];
  itemCount: number;
  lastSync?: string;
  lastWrite?: string;
  lastError?: string;
  /** sha256 of the bib content last written to Overleaf. */
  lastHash?: string;
  createdAt: string;
}

/** The subset of a Zotero item we keep locally, enough to render the bib and search it. */
export interface CachedItem {
  key: string;
  citekey: string;
  title: string;
  authors: string;
  year: string;
  type: string;
  collections: string[];
  /** The exported entry, with the citation key already rewritten. */
  entry: string;
}

/** One item as returned by GET .../items?format=json&include=data,bibtex (or biblatex). */
export interface ZoteroApiItem {
  key: string;
  version: number;
  data: {
    key?: string;
    itemType?: string;
    title?: string;
    shortTitle?: string;
    caseName?: string;
    nameOfAct?: string;
    subject?: string;
    date?: string;
    extra?: string;
    citationKey?: string;
    collections?: string[];
    deleted?: boolean | number;
    parentItem?: string;
    creators?: { creatorType?: string; firstName?: string; lastName?: string; name?: string }[];
  };
  bibtex?: string;
  biblatex?: string;
}

export interface SearchResult {
  key: string;
  zoteroKey: string;
  title: string;
  authors: string;
  year: string;
  type: string;
  inBib: boolean;
}
