// Pure path helpers, kept free of the obsidian module so they can be unit tested.

export interface NamedEntry {
  name: string;
  isDir: boolean;
}

// Folders first, then names in natural order (file2 before file10), ignoring case.
export function compareEntries(a: NamedEntry, b: NamedEntry): number {
  if (a.isDir !== b.isDir) {
    return a.isDir ? -1 : 1;
  }
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
}

// True when `child` is strictly inside `root`. Both are absolute POSIX paths.
export function isPathUnder(child: string, root: string): boolean {
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return child.startsWith(prefix);
}

export function tildify(path: string, home: string): string {
  if (!home) {
    return path;
  }
  if (path === home) {
    return "~";
  }
  return isPathUnder(path, home) ? `~${path.slice(home.length)}` : path;
}

export function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

// Extensions Obsidian opens itself when the file is inside the vault. Used only
// when the private view registry is unavailable.
export const OBSIDIAN_EXTENSIONS = new Set([
  "md", "canvas", "base", "pdf",
  "png", "jpg", "jpeg", "gif", "bmp", "svg", "webp", "avif",
  "mp3", "wav", "m4a", "ogg", "3gp", "flac", "webm", "mp4", "ogv", "mov", "mkv",
]);

// Files that make no sense in a text editor. Outside the vault they open in the
// default app. Anything not listed is sniffed for NUL bytes before opening.
export const BINARY_EXTENSIONS = new Set([
  "pdf", "png", "jpg", "jpeg", "gif", "bmp", "svg", "webp", "avif", "ico", "tif", "tiff", "heic",
  "mp3", "wav", "m4a", "ogg", "flac", "mp4", "mov", "webm", "mkv", "avi",
  "zip", "gz", "tgz", "tar", "bz2", "xz", "7z", "rar", "dmg", "pkg",
  "doc", "docx", "xls", "xlsx", "ppt", "pptx", "key", "pages", "numbers", "epub", "djvu",
  "ttf", "otf", "woff", "woff2", "sqlite", "db", "pyc", "so", "dylib", "o", "a", "class", "jar", "exe", "bin",
]);

export interface MapCommand {
  command: "map" | "noremap";
  lhs: string;
  rhs: string;
  mode: "normal" | "insert" | "visual" | undefined;
}

// Parses the plain key mappings out of a vimrc (map, nmap, inoremap, ...).
// Anything else (exmap, set, obcommand, comments) is skipped.
export function parseVimrcMappings(text: string): MapCommand[] {
  const modes: Record<string, MapCommand["mode"]> = { "": undefined, n: "normal", i: "insert", v: "visual", x: "visual" };
  const result: MapCommand[] = [];
  for (const raw of text.split("\n")) {
    const match = /^\s*([nivx]?)(nore)?map\s+(\S+)\s+(.+?)\s*$/.exec(raw);
    if (!match) {
      continue;
    }
    const [, mode = "", nore, lhs = "", rhs = ""] = match;
    result.push({ command: nore ? "noremap" : "map", lhs, rhs, mode: modes[mode] });
  }
  return result;
}
