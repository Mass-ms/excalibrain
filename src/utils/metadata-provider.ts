/**
 * MetadataProvider abstraction layer.
 *
 * Supports three backends (in order of preference):
 *   1. Datacore  – window.datacore global (2-10x faster than Dataview)
 *   2. Dataview  – getAPI() / window.DataviewAPI
 *   3. Native    – app.metadataCache only (frontmatter; no inline fields)
 */
import { App, moment, TFile } from "obsidian";
import type ExcaliBrain from "src/excalibrain-main";
import { linkRegex } from "src/graph/URLParser";

// ─────────────────────────────────────────────
// Shared low-level helpers
// ─────────────────────────────────────────────

const getPathOrSelf = (app: App, link: string, hostPath: string): string => {
  const f = app.metadataCache.getFirstLinkpathDest(link, hostPath);
  return f ? f.path : link;
};

const readLinksFromString = (
  app: App,
  data: string,
  hostPath: string,
): string[] => {
  const res = new Set<string>();
  const linkReg =
    /[^[]*\[\[(?<wikiLink>[^#\]\|]*)[^\]]*]]|\[[^\]]*]\((?<mdLink>[^)]*)\)/g;
  const m = data.matchAll(linkReg);
  let r;
  while (!(r = m.next()).done) {
    if (r?.value?.groups?.wikiLink) {
      const p = getPathOrSelf(app, r.value.groups.wikiLink, hostPath);
      if (p) res.add(p);
    }
    if (r?.value?.groups?.mdLink) {
      try {
        const p = getPathOrSelf(
          app,
          decodeURIComponent(r.value.groups.mdLink),
          hostPath,
        );
        if (p) res.add(p);
      } catch (_) {
        // ignore malformed URI
      }
    }
  }
  let match;
  while ((match = linkRegex.exec(data)) !== null) {
    res.add(match[2] ?? match[4]);
  }
  return Array.from(res);
};

/**
 * Expand exact tags to all ancestor levels.
 * e.g. ["#a/b/c"] → ["#a", "#a/b", "#a/b/c"]
 */
export const expandTags = (tags: string[]): string[] => {
  const result = new Set<string>();
  for (const tag of tags) {
    const base = tag.startsWith("#") ? tag.substring(1) : tag;
    const parts = base.split("/");
    for (let i = 1; i <= parts.length; i++) {
      result.add("#" + parts.slice(0, i).join("/"));
    }
  }
  return Array.from(result);
};

// ─────────────────────────────────────────────
// PageMeta – normalised metadata for one file
// ─────────────────────────────────────────────

export interface PageMeta {
  /** Display aliases (from frontmatter `aliases:` key). */
  aliases: string[];
  /** Exact tags present in the file, e.g. ["#topic/sub"]. */
  tags: string[];
  /** All ancestor tags, e.g. ["#topic", "#topic/sub"]. */
  etags: string[];
  /** Return resolved file paths for all links found in the named field. */
  getFieldLinks(fieldName: string): string[];
  /** Return the string representation of the named field's value, or null. */
  getFieldStringValue(fieldName: string): string | null;
  /** The raw page object from the underlying backend (for customNodeLabel). */
  raw: any;
}

// ─────────────────────────────────────────────
// MetadataProvider interface
// ─────────────────────────────────────────────

export interface MetadataProvider {
  /** Human-readable backend name shown in Settings. */
  readonly name: string;
  /** Return normalised metadata for a file, or null if unavailable. */
  getPage(file: TFile): PageMeta | null;
  /**
   * Return paths of all files that carry `tag` (exact match) or any sub-tag.
   * `tag` is in "#a/b/c" form (with leading #).
   */
  getFilesByTag(tag: string): string[];
  /** Return all distinct field/property names in the vault (for Settings UI). */
  getAllFieldNames(): string[];
  /** Resolves when the backend index is ready for querying. */
  isReady(): Promise<void>;
}

// ─────────────────────────────────────────────
// DatacoreProvider
// ─────────────────────────────────────────────

export class DatacoreProvider implements MetadataProvider {
  readonly name = "Datacore";
  private dc: any;
  /**
   * Cache of inline field links parsed directly from file content.
   * Datacore's $infields is Record<string, InlineField> (one value per key),
   * so duplicate inline fields (e.g. two `北:: [[X]]` lines) are silently
   * dropped.  This cache preserves ALL occurrences.
   * Map<filePath, Map<fieldNameLower, resolvedLinkPaths[]>>
   */
  private inlineFieldsCache = new Map<string, Map<string, string[]>>();

  constructor(private plugin: ExcaliBrain) {
    this.dc = (window as any).datacore;
  }

  getPage(file: TFile): PageMeta | null {
    const page = this.dc.page(file.path);
    if (!page) return null;

    const app = this.plugin.app;
    const tags: string[] = page.$tags ?? [];
    const etags = expandTags(tags);

    const aliases: string[] = (() => {
      const v = page.value?.("aliases");
      if (v == null) return [];
      if (Array.isArray(v)) return v.map((a: any) => String(a)).filter(Boolean);
      return [String(v)];
    })();

    const cachedFields = this.inlineFieldsCache.get(file.path);

    return {
      aliases,
      tags,
      etags,
      getFieldLinks: (fieldName: string) => {
        const results = new Set<string>();
        // 1. Datacore value (frontmatter + first inline field)
        readDatacoreFieldLinks(app, page, file.path, fieldName)
          .forEach((l) => results.add(l));
        // 2. Inline field cache (all occurrences, including duplicates)
        if (cachedFields) {
          const links = cachedFields.get(fieldName.toLowerCase());
          if (links) links.forEach((l) => results.add(l));
        }
        return Array.from(results);
      },
      getFieldStringValue: (fieldName: string) => {
        const v = page.value?.(fieldName);
        return v != null ? String(v) : null;
      },
      raw: page,
    };
  }

  getFilesByTag(tag: string): string[] {
    // tag is like "#a/b/c"; include exact match and sub-tags
    return this.plugin.app.vault
      .getMarkdownFiles()
      .filter((file) => {
        const page = this.dc.page(file.path);
        return page?.$tags?.some(
          (t: string) => t === tag || t.startsWith(tag + "/"),
        );
      })
      .map((file) => file.path);
  }

  getAllFieldNames(): string[] {
    const fieldSet = new Set<string>();
    this.plugin.app.vault.getMarkdownFiles().forEach((file) => {
      const page = this.dc.page(file.path);
      if (!page) return;
      if (page.$frontmatter) {
        Object.keys(page.$frontmatter).forEach((k: string) =>
          fieldSet.add(k),
        );
      }
      if (page.$infields) {
        Object.keys(page.$infields).forEach((k: string) => fieldSet.add(k));
      }
    });
    return Array.from(fieldSet).filter(
      (k) =>
        !k.contains(",") && !(k.startsWith("**") && k.endsWith("**")),
    );
  }

  async isReady(): Promise<void> {
    // Datacore is already available, but we need to build the inline field
    // cache to work around Datacore dropping duplicate inline field names.
    const files = this.plugin.app.vault.getMarkdownFiles();
    for (const file of files) {
      const content = await this.plugin.app.vault.cachedRead(file);
      const fields = this.parseInlineFieldLinks(content, file.path);
      if (fields.size > 0) {
        this.inlineFieldsCache.set(file.path, fields);
      }
    }
  }

  /**
   * Parse ALL inline fields from raw file content, correctly handling
   * duplicate field names that Datacore's index silently drops.
   */
  private parseInlineFieldLinks(
    content: string,
    hostPath: string,
  ): Map<string, string[]> {
    const result = new Map<string, string[]>();
    const app = this.plugin.app;
    const lines = content.split("\n");
    let inCodeBlock = false;
    let inFrontmatter = false;
    let frontmatterSeen = 0;

    for (const line of lines) {
      const trimmed = line.trim();

      // Track frontmatter fences
      if (trimmed === "---") {
        frontmatterSeen++;
        inFrontmatter = frontmatterSeen === 1;
        if (frontmatterSeen === 2) inFrontmatter = false;
        continue;
      }
      if (inFrontmatter) continue;

      // Track code fences
      if (trimmed.startsWith("```")) {
        inCodeBlock = !inCodeBlock;
        continue;
      }
      if (inCodeBlock) continue;

      // Standalone inline field:  key:: value
      const standalone = line.match(
        /^[\s>]*(?:[-*+]\s+(?:\[.\]\s*)?)?([^\n:]+?)\s*::\s*(.+)$/u,
      );
      if (standalone) {
        this.addParsedFieldLinks(
          result,
          app,
          standalone[1],
          standalone[2],
          hostPath,
        );
      }

      // Parenthesized inline field:  (key:: value)
      // Allow ) inside [[wikilinks]] (e.g. [[topic ('86)|alias]])
      const parenRe = /\(([^\n:()]+?)\s*::\s*((?:\[\[.*?\]\]|[^)\n])+)\)/gu;
      let pm;
      while ((pm = parenRe.exec(line)) !== null) {
        this.addParsedFieldLinks(result, app, pm[1], pm[2], hostPath);
      }
    }
    return result;
  }

  private addParsedFieldLinks(
    result: Map<string, string[]>,
    app: App,
    rawKey: string,
    rawValue: string,
    hostPath: string,
  ) {
    const key = rawKey.trim().toLowerCase();
    const links = readLinksFromString(app, rawValue.trim(), hostPath);
    if (links.length === 0) return;
    const existing = result.get(key) ?? [];
    existing.push(...links);
    result.set(key, existing);
  }
}

// Datacore field-link extraction helpers
const readDatacoreFieldLinks = (
  app: App,
  page: any,
  hostPath: string,
  fieldName: string,
): string[] => {
  const value = page.value?.(fieldName);
  if (value == null) return [];
  return readDatacoreLiteral(app, value, hostPath);
};

const readDatacoreLiteral = (
  app: App,
  value: any,
  hostPath: string,
): string[] => {
  if (value == null) return [];
  // Datacore Link object: { path, type: "file"|"header"|"block" }
  if (
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof value.path === "string" &&
    (value.type === "file" ||
      value.type === "header" ||
      value.type === "block")
  ) {
    const resolved = getPathOrSelf(app, value.path, hostPath);
    return resolved ? [resolved] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item: any) =>
      readDatacoreLiteral(app, item, hostPath),
    );
  }
  if (typeof value === "string") {
    return readLinksFromString(app, value, hostPath);
  }
  return [];
};

// ─────────────────────────────────────────────
// DataviewProvider
// ─────────────────────────────────────────────

export class DataviewProvider implements MetadataProvider {
  readonly name = "Dataview";

  constructor(
    private plugin: ExcaliBrain,
    private dvApi: any,
  ) {}

  getPage(file: TFile): PageMeta | null {
    const dvPage = this.dvApi.page(file.path);
    if (!dvPage) return null;

    const tags: string[] = Array.from(
      dvPage.file?.tags?.values ?? [],
    ) as string[];
    const etags = expandTags(
      Array.from(dvPage.file?.etags?.values ?? []) as string[],
    );
    const aliases: string[] = Array.from(
      dvPage.file?.aliases?.values ?? [],
    ) as string[];

    // handle colons in aliases (Dataview parses "key: value" as object)
    const normalizedAliases = aliases.map((a) => {
      if (a === "[object Object]") {
        if (dvPage.aliases?.[0]) {
          return Object.entries(dvPage.aliases[0])[0].join(": ");
        }
        return "";
      }
      return String(a);
    }).filter(Boolean);

    return {
      aliases: normalizedAliases,
      tags,
      etags,
      getFieldLinks: (fieldName: string) =>
        readDVFieldLinks(this.plugin, dvPage, fieldName),
      getFieldStringValue: (fieldName: string) => {
        const v = dvPage[fieldName];
        return v != null ? String(v) : null;
      },
      raw: dvPage,
    };
  }

  getFilesByTag(tag: string): string[] {
    // Use Dataview's etags inverted index for accuracy
    const invMap = this.dvApi.index?.etags?.getInverse(tag);
    if (!invMap) return [];
    return Array.from(invMap) as string[];
  }

  getAllFieldNames(): string[] {
    const fieldSet = new Set<string>();
    this.dvApi.index?.pages?.forEach((p: any) => {
      const keys: IterableIterator<string> = p?.fields?.keys();
      if (!keys) return;
      let f;
      while (!(f = keys.next()).done) {
        if (
          !f.value.contains(",") &&
          !(f.value.startsWith("**") && f.value.endsWith("**"))
        ) {
          fieldSet.add(f.value);
        }
      }
    });
    return Array.from(fieldSet);
  }

  async isReady(): Promise<void> {
    let counter = 0;
    while (this.dvApi.index?.importer?.reloadQueue?.length > 0) {
      if (counter++ % 100 === 10) {
        const { Notice } = await import("obsidian");
        new Notice(
          "ExcaliBrain is waiting for Dataview to update its index",
          1000,
        );
      }
      await sleep(100);
    }
  }
}

// Dataview field-link extraction helpers (mirrors readDVField in dataview.ts)
const readDVFieldLinks = (
  plugin: ExcaliBrain,
  dvPage: any,
  fieldName: string,
): string[] => {
  const fieldVal = dvPage[fieldName];
  if (!fieldVal) return [];
  return readDVField(plugin, fieldVal, dvPage.file);
};

const readDVField = (plugin: ExcaliBrain, field: any, file: any): string[] => {
  const res = new Set<string>();
  const app = plugin.app;
  const hostPath: string = file?.path ?? "";

  if (field.values) {
    if (field.hasOwnProperty("conversionAccuracy")) return []; // duration
    const values = Array.from(field.values()) as any[];
    try {
      values
        .filter(
          (l: any) =>
            l?.type &&
            (l.type === "file" ||
              l.type === "header" ||
              l.type === "block"),
        )
        .forEach((l: any) => {
          const p = getPathOrSelf(app, l.path, hostPath);
          if (p) res.add(p);
        });
      values
        .filter((l: any) => Boolean(l?.values))
        .forEach((l: any) => {
          const nested = Array.from(l.values()) as any[];
          readDVField(plugin, nested, file).forEach((p) => res.add(p));
        });
    } catch (e) {
      console.log(e);
    }
    readLinksFromString(
      app,
      values.filter((l: any) => typeof l === "string").join(" "),
      hostPath,
    ).forEach((p) => res.add(p));

    const objectLinks = values
      .filter(
        (l: any) =>
          l?.values &&
          typeof l === "object" &&
          typeof l.values[0] === "string",
      )
      .map((l: any) => getPathOrSelf(app, l.values[0], hostPath));
    objectLinks?.forEach((p) => p && res.add(p));

    // Daily note timestamp objects
    readDailyNoteLinks(plugin, values, file).forEach((p) => res.add(p));

    return Array.from(res);
  }

  if (field.path) {
    const p = getPathOrSelf(app, field.path, hostPath);
    return p ? [p] : [];
  }

  if (typeof field === "string") {
    return readLinksFromString(app, field, hostPath);
  }

  return [];
};

const readDailyNoteLinks = (
  plugin: ExcaliBrain,
  data: any[],
  _file: any,
): string[] => {
  const res = new Set<string>();
  data.forEach((l: any) => {
    if (l?.hasOwnProperty?.("ts")) {
      res.add(
        moment.default(l.ts).format(plugin.dailyNoteSettings?.format ?? ""),
      );
    }
  });
  return Array.from(res);
};

// ─────────────────────────────────────────────
// NativeProvider
// ─────────────────────────────────────────────

export class NativeProvider implements MetadataProvider {
  readonly name = "Native";

  constructor(private plugin: ExcaliBrain) {}

  getPage(file: TFile): PageMeta | null {
    const app = this.plugin.app;
    const cache = app.metadataCache.getFileCache(file);
    if (!cache) return null;

    const fm = cache.frontmatter ?? {};

    // Collect tags from body and frontmatter
    const bodyTags = (cache.tags ?? []).map((t: any) => t.tag as string);
    const fmTagsRaw = fm.tags;
    const fmTags: string[] = fmTagsRaw
      ? (Array.isArray(fmTagsRaw) ? fmTagsRaw : [fmTagsRaw]).map((t: any) => {
          const s = String(t);
          return s.startsWith("#") ? s : "#" + s;
        })
      : [];
    const allTags = [...new Set([...bodyTags, ...fmTags])];
    const etags = expandTags(allTags);

    const fmAliases = fm.aliases;
    const aliases: string[] = fmAliases
      ? (Array.isArray(fmAliases) ? fmAliases : [fmAliases]).map((a: any) =>
          String(a),
        )
      : [];

    return {
      aliases,
      tags: allTags,
      etags,
      getFieldLinks: (fieldName: string) =>
        readNativeFieldLinks(app, cache, file, fieldName),
      getFieldStringValue: (fieldName: string) => {
        const v = fm[fieldName];
        return v != null ? String(v) : null;
      },
      raw: fm,
    };
  }

  getFilesByTag(tag: string): string[] {
    return this.plugin.app.vault
      .getMarkdownFiles()
      .filter((file) => {
        const cache = this.plugin.app.metadataCache.getFileCache(file);
        if (!cache) return false;
        const bodyTags = (cache.tags ?? []).map((t: any) => t.tag as string);
        const fmTagsRaw = cache.frontmatter?.tags;
        const fmTags: string[] = fmTagsRaw
          ? (Array.isArray(fmTagsRaw) ? fmTagsRaw : [fmTagsRaw]).map(
              (t: any) => {
                const s = String(t);
                return s.startsWith("#") ? s : "#" + s;
              },
            )
          : [];
        return [...bodyTags, ...fmTags].some(
          (t) => t === tag || t.startsWith(tag + "/"),
        );
      })
      .map((file) => file.path);
  }

  getAllFieldNames(): string[] {
    const fieldSet = new Set<string>();
    this.plugin.app.vault.getMarkdownFiles().forEach((file) => {
      const fm = this.plugin.app.metadataCache.getFileCache(file)?.frontmatter;
      if (!fm) return;
      Object.keys(fm)
        .filter(
          (k) =>
            k !== "position" &&
            !k.contains(",") &&
            !(k.startsWith("**") && k.endsWith("**")),
        )
        .forEach((k) => fieldSet.add(k));
    });
    return Array.from(fieldSet);
  }

  async isReady(): Promise<void> {
    await new Promise<void>((resolve) => {
      // @ts-ignore – inProgressTaskCount is an internal property
      if ((this.plugin.app.metadataCache as any).inProgressTaskCount === 0) {
        resolve();
        return;
      }
      const ref = this.plugin.app.metadataCache.on(
        "finished" as any,
        () => {
          this.plugin.app.metadataCache.offref(ref);
          resolve();
        },
      );
    });
  }
}

// Native field-link extraction via frontmatterLinks cache
const readNativeFieldLinks = (
  app: App,
  cache: any,
  file: TFile,
  fieldName: string,
): string[] => {
  const lc = fieldName.toLowerCase();
  return (cache.frontmatterLinks ?? [])
    .filter((l: any) => l.key === fieldName || l.key === lc)
    .map((l: any) => getPathOrSelf(app, l.link, file.path))
    .filter(Boolean);
};
