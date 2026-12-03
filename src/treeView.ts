import { ItemView, Keymap, Menu, Notice, PaneType, ViewStateResult, WorkspaceLeaf, debounce, setIcon } from "obsidian";
import { FSWatcher, promises as fs, watch } from "fs";
import * as nodePath from "path";
import * as os from "os";
import { compareEntries, isPathUnder, tildify } from "./paths";
import { shell } from "./shell";
import type CurrentFolderTreePlugin from "./main";

export const VIEW_TYPE_TREE = "current-folder-tree";

/** Where to open a file: Obsidian's pane types, plus a split below. */
export type OpenTarget = PaneType | boolean | "split-down";

interface Entry {
  name: string;
  path: string;
  isDir: boolean;
}

function signature(entries: Entry[]): string {
  return entries.map((e) => (e.isDir ? `${e.name}/` : e.name)).join("\n");
}

/**
 * A file tree rooted at the active file's folder on disk. Unlike Obsidian's
 * file explorer it reads the filesystem directly, so it can go above the vault
 * root and show folders that are not in the vault at all.
 */
export class CurrentFolderView extends ItemView {
  root: string | null = null;
  private pinned = false;
  private activePath: string | null = null;
  private readonly expanded = new Set<string>();
  // Files opened from this tree don't move the root, so browsing a subfolder doesn't collapse the view.
  private openedFromTree = new Set<string>();
  private filter = "";
  private renderToken = 0;
  private rootSignature = "";
  private watcher: FSWatcher | null = null;
  private crumbsEl!: HTMLElement;
  private pinButton!: HTMLElement;
  private filterEl!: HTMLInputElement;
  private treeEl!: HTMLElement;
  private readonly scheduleRefresh = debounce(() => void this.refreshIfChanged(), 300, true);

  constructor(leaf: WorkspaceLeaf, private readonly plugin: CurrentFolderTreePlugin) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_TREE;
  }

  getDisplayText(): string {
    return "Current folder";
  }

  getIcon(): string {
    return "folder-tree";
  }

  async onOpen(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("cft-view");

    const buttons = contentEl.createDiv({ cls: "nav-header" }).createDiv({ cls: "nav-buttons-container" });
    this.addButton(buttons, "crosshair", "Show active file's folder", () => void this.showActiveFile(false));
    this.addButton(buttons, "arrow-up", "Up one level", () => void this.up());
    this.pinButton = this.addButton(buttons, "pin", "Pin root", () => this.setPinned(!this.pinned));
    this.addButton(buttons, "refresh-cw", "Refresh", () => void this.render());
    this.addButton(buttons, "chevrons-down-up", "Collapse all", () => {
      this.expanded.clear();
      void this.render();
    });

    this.crumbsEl = contentEl.createDiv({ cls: "cft-root-path" });

    this.filterEl = contentEl
      .createDiv({ cls: "search-input-container cft-filter" })
      .createEl("input", { type: "search", placeholder: "Filter this folder..." });
    this.filterEl.addEventListener("input", () => {
      this.filter = this.filterEl.value;
      void this.render();
    });
    this.filterEl.addEventListener("keydown", (evt) => {
      if (evt.key === "Escape") {
        this.setFilter("");
        this.treeEl.focus();
      } else if (evt.key === "Enter" || evt.key === "ArrowDown") {
        this.focusRow(this.rows()[0]);
      } else {
        return;
      }
      evt.preventDefault();
    });

    this.treeEl = contentEl.createDiv({ cls: "nav-files-container cft-tree", attr: { tabindex: "0" } });
    this.treeEl.addEventListener("click", (evt) => this.onClick(evt));
    // The "open to the right" button is built on first hover, so a folder with
    // thousands of files doesn't create thousands of icons up front.
    this.treeEl.addEventListener("mouseover", (evt) => {
      const row = (evt.target as HTMLElement).closest<HTMLElement>(".tree-item-self");
      if (row && !row.dataset.dir && !row.querySelector(".cft-row-action")) {
        const action = row.createDiv({ cls: "cft-row-action clickable-icon", attr: { "aria-label": "Open to the right" } });
        setIcon(action, "columns-2");
      }
    });
    this.treeEl.addEventListener("auxclick", (evt) => {
      if (evt.button === 1) {
        this.onClick(evt, "tab");
      }
    });
    this.treeEl.addEventListener("dblclick", (evt) => {
      const row = (evt.target as HTMLElement).closest<HTMLElement>(".tree-item-self");
      if (row?.dataset.dir) {
        void this.setRoot(row.dataset.path!);
      }
    });
    this.treeEl.addEventListener("contextmenu", (evt) => this.onContextMenu(evt));
    this.treeEl.addEventListener("keydown", (evt) => this.onKeyDown(evt));

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        if (leaf) {
          this.follow(this.plugin.pathShownIn(leaf));
        }
      }),
    );
    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (file) {
          this.follow(this.plugin.absolutePath(file.path));
        }
      }),
    );

    this.follow(this.plugin.mainAreaPath());
    if (!this.root) {
      await this.render();
    }
  }

  async onClose(): Promise<void> {
    this.scheduleRefresh.cancel();
    this.watcher?.close();
    this.watcher = null;
  }

  getState(): Record<string, unknown> {
    return { ...super.getState(), root: this.root, pinned: this.pinned };
  }

  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const { root, pinned } = (state ?? {}) as { root?: unknown; pinned?: unknown };
    // Only a pinned root is worth restoring; otherwise the active file decides.
    if (pinned === true && typeof root === "string") {
      this.setPinned(true);
      await this.setRoot(root);
    }
    await super.setState(state, result);
  }

  /** Called when the active file changes. Re-roots unless pinned or the file came from this tree. */
  follow(path: string | null): void {
    if (!path) {
      return;
    }
    this.activePath = path;
    if (!this.pinned && !this.openedFromTree.has(path)) {
      void this.setRoot(nodePath.dirname(path));
    }
    this.markActive(true);
  }

  /** Re-roots at the file's folder and selects it, even when pinned. */
  async showFile(path: string, focus: boolean): Promise<void> {
    this.activePath = path;
    await this.setRoot(nodePath.dirname(path));
    this.markActive(true);
    if (focus) {
      this.focusRow(this.rowFor(path) ?? this.rows()[0]);
    }
  }

  async showActiveFile(focus: boolean): Promise<void> {
    const path = this.plugin.mainAreaPath();
    if (path) {
      await this.showFile(path, focus);
    } else if (focus) {
      this.treeEl.focus();
    }
  }

  async up(): Promise<void> {
    if (this.root && nodePath.dirname(this.root) !== this.root) {
      await this.setRoot(nodePath.dirname(this.root));
    }
  }

  togglePin(): void {
    this.setPinned(!this.pinned);
  }

  async setRoot(dir: string): Promise<void> {
    if (dir === this.root) {
      return;
    }
    // Going up: keep the folder we came from expanded so its place stays visible.
    for (let p = this.root; p && isPathUnder(p, dir); p = nodePath.dirname(p)) {
      this.expanded.add(p);
    }
    this.root = dir;
    this.openedFromTree = new Set();
    this.setFilter("", false);
    this.watchRoot(dir);
    this.renderCrumbs();
    this.app.workspace.requestSaveLayout();
    await this.render(true);
  }

  async render(scrollToActive = false): Promise<void> {
    try {
      await this.renderTree(scrollToActive);
    } catch (e) {
      console.error("Current Folder Tree:", e);
      this.treeEl.empty();
      this.treeEl.createDiv({ cls: "pane-empty", text: `Could not show this folder: ${(e as Error).message}` });
    }
  }

  private async renderTree(scrollToActive: boolean): Promise<void> {
    const token = ++this.renderToken;
    const root = this.root;
    if (!root) {
      this.treeEl.empty();
      this.treeEl.createDiv({ cls: "pane-empty", text: "Open a file to show its folder here." });
      return;
    }
    const entries = await this.list(root);
    const fragment = document.createDocumentFragment();
    await this.renderEntries(entries, fragment, token, true);
    if (token !== this.renderToken) {
      return;
    }
    this.rootSignature = signature(entries);
    const scrollTop = this.treeEl.scrollTop;
    this.treeEl.empty();
    if (entries.length === 0) {
      this.treeEl.createDiv({ cls: "pane-empty", text: "This folder is empty or unreadable." });
    }
    this.treeEl.append(fragment);
    this.treeEl.scrollTop = scrollTop;
    this.markActive(scrollToActive);
  }

  private setPinned(value: boolean): void {
    this.pinned = value;
    setIcon(this.pinButton, value ? "pin-off" : "pin");
    this.pinButton.setAttr("aria-label", value ? "Unpin root (follow active file)" : "Pin root");
    this.pinButton.toggleClass("is-active", value);
    this.app.workspace.requestSaveLayout();
    if (!value) {
      void this.showActiveFile(false);
    }
  }

  private setFilter(value: string, rerender = true): void {
    this.filter = value;
    this.filterEl.value = value;
    if (rerender) {
      void this.render();
    }
  }

  private addButton(parent: HTMLElement, icon: string, label: string, onClick: () => void): HTMLElement {
    const button = parent.createDiv({ cls: "clickable-icon nav-action-button", attr: { "aria-label": label } });
    setIcon(button, icon);
    button.addEventListener("click", onClick);
    return button;
  }

  /** Breadcrumbs for the root; clicking an ancestor makes it the root. */
  private renderCrumbs(): void {
    this.crumbsEl.empty();
    if (!this.root) {
      return;
    }
    const home = os.homedir();
    const crumbs: { label: string; path: string }[] = [];
    let base = "";
    let rest = this.root;
    if (this.root === home || isPathUnder(this.root, home)) {
      crumbs.push({ label: "~", path: home });
      base = home;
      rest = this.root.slice(home.length);
    } else {
      crumbs.push({ label: "/", path: "/" });
    }
    for (const part of rest.split("/").filter(Boolean)) {
      base = `${base}/${part}`;
      crumbs.push({ label: part, path: base });
    }
    crumbs.forEach((crumb, i) => {
      if (i > 0 && crumbs[i - 1]?.label !== "/") {
        this.crumbsEl.createSpan({ cls: "cft-crumb-sep", text: "/" });
      }
      const last = i === crumbs.length - 1;
      const el = this.crumbsEl.createSpan({ cls: last ? "cft-crumb" : "cft-crumb is-clickable", text: crumb.label });
      if (!last) {
        el.addEventListener("click", () => void this.setRoot(crumb.path));
      }
    });
    this.crumbsEl.setAttr("aria-label", tildify(this.root, home));
  }

  private async list(dir: string): Promise<Entry[]> {
    let dirents;
    try {
      dirents = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const excluded = new Set(this.plugin.settings.exclude);
    const entries = await Promise.all(
      dirents
        .filter((d) => !excluded.has(d.name))
        .map(async (d) => {
          const path = nodePath.join(dir, d.name);
          let isDir = d.isDirectory();
          if (d.isSymbolicLink()) {
            try {
              isDir = (await fs.stat(path)).isDirectory();
            } catch {
              // Broken link: show it as a file.
            }
          }
          return { name: d.name, path, isDir };
        }),
    );
    return entries.sort(compareEntries);
  }

  private async renderEntries(
    entries: Entry[],
    parent: HTMLElement | DocumentFragment,
    token: number,
    topLevel: boolean,
  ): Promise<void> {
    const query = topLevel ? this.filter.trim().toLowerCase() : "";
    for (const entry of entries) {
      if (query && !entry.name.toLowerCase().includes(query)) {
        continue;
      }
      const item = parent.createDiv({ cls: entry.isDir ? "tree-item nav-folder" : "tree-item nav-file" });
      const row = item.createDiv({
        cls: entry.isDir ? "tree-item-self is-clickable nav-folder-title mod-collapsible" : "tree-item-self is-clickable nav-file-title",
        attr: { "data-path": entry.path },
      });
      if (!entry.isDir) {
        row.createDiv({ cls: "tree-item-inner nav-file-title-content", text: entry.name });
        continue;
      }
      row.dataset.dir = "1";
      const icon = row.createDiv({ cls: "tree-item-icon collapse-icon" });
      setIcon(icon, "right-triangle");
      row.createDiv({ cls: "tree-item-inner nav-folder-title-content", text: entry.name });
      const children = item.createDiv({ cls: "tree-item-children nav-folder-children" });
      if (this.expanded.has(entry.path)) {
        await this.renderEntries(await this.list(entry.path), children, token, false);
        if (token !== this.renderToken) {
          return;
        }
      } else {
        item.addClass("is-collapsed");
        icon.addClass("is-collapsed");
      }
    }
  }

  private async toggleFolder(row: HTMLElement, expand?: boolean): Promise<void> {
    const path = row.dataset.path!;
    const isOpen = this.expanded.has(path);
    const open = expand ?? !isOpen;
    if (open === isOpen) {
      return;
    }
    const item = row.parentElement!;
    const children = item.querySelector<HTMLElement>(":scope > .tree-item-children")!;
    const icon = row.querySelector(".collapse-icon");
    item.toggleClass("is-collapsed", !open);
    icon?.toggleClass("is-collapsed", !open);
    if (!open) {
      this.expanded.delete(path);
      children.empty();
      return;
    }
    this.expanded.add(path);
    const fragment = document.createDocumentFragment();
    await this.renderEntries(await this.list(path), fragment, this.renderToken, false);
    children.empty();
    children.append(fragment);
    this.markActive(false);
  }

  private async openEntry(path: string, target: OpenTarget): Promise<void> {
    this.openedFromTree.add(path);
    await this.plugin.openPath(path, target);
  }

  private onClick(evt: MouseEvent, forced?: OpenTarget): void {
    const target = evt.target as HTMLElement;
    const row = target.closest<HTMLElement>(".tree-item-self");
    if (!row) {
      return;
    }
    this.focusRow(row, false);
    if (row.dataset.dir) {
      void this.toggleFolder(row);
      return;
    }
    const openTarget = target.closest(".cft-row-action") ? "split" : (forced ?? Keymap.isModEvent(evt));
    void this.openEntry(row.dataset.path!, openTarget);
  }

  private onContextMenu(evt: MouseEvent): void {
    const row = (evt.target as HTMLElement).closest<HTMLElement>(".tree-item-self");
    if (!row) {
      return;
    }
    evt.preventDefault();
    const path = row.dataset.path!;
    const menu = new Menu();
    if (row.dataset.dir) {
      menu.addItem((i) => i.setTitle("Set as root").setIcon("folder-tree").onClick(() => void this.setRoot(path)));
    } else {
      menu.addItem((i) => i.setTitle("Open in new tab").setIcon("file-plus").onClick(() => void this.openEntry(path, "tab")));
      menu.addItem((i) =>
        i.setTitle("Open to the right").setIcon("separator-vertical").onClick(() => void this.openEntry(path, "split")),
      );
      menu.addItem((i) =>
        i.setTitle("Open below").setIcon("separator-horizontal").onClick(() => void this.openEntry(path, "split-down")),
      );
    }
    menu.addItem((i) => i.setTitle("Open in default app").setIcon("external-link").onClick(() => void shell.openPath(path)));
    menu.addSeparator();
    menu.addItem((i) => i.setTitle("Copy path").setIcon("copy").onClick(() => void this.copyPath(path)));
    menu.addItem((i) => i.setTitle("Reveal in Finder").setIcon("folder-open").onClick(() => shell.showItemInFolder(path)));
    menu.showAtMouseEvent(evt);
  }

  /** Vim-style keys when the tree has focus. */
  private onKeyDown(evt: KeyboardEvent): void {
    if (evt.metaKey || evt.ctrlKey || evt.altKey) {
      return;
    }
    const row = this.treeEl.querySelector<HTMLElement>(".tree-item-self.has-focus");
    const path = row?.dataset.path;
    const isDir = Boolean(row?.dataset.dir);
    const rows = this.rows();
    switch (evt.key) {
      case "j":
      case "ArrowDown":
        this.focusRow(rows[row ? Math.min(rows.indexOf(row) + 1, rows.length - 1) : 0]);
        break;
      case "k":
      case "ArrowUp":
        this.focusRow(rows[row ? Math.max(rows.indexOf(row) - 1, 0) : 0]);
        break;
      case "g":
        this.focusRow(rows[0]);
        break;
      case "G":
        this.focusRow(rows[rows.length - 1]);
        break;
      case "Enter":
      case "o":
      case "l":
      case "ArrowRight":
        if (row && isDir) {
          void this.toggleFolder(row, evt.key === "l" || evt.key === "ArrowRight" ? true : undefined);
        } else if (path) {
          void this.openEntry(path, false);
        }
        break;
      case "h":
      case "ArrowLeft":
        if (row && isDir && this.expanded.has(path!)) {
          void this.toggleFolder(row, false);
        } else {
          // Move to the containing folder's row.
          const parentRow = row?.parentElement?.parentElement?.parentElement?.querySelector<HTMLElement>(
            ":scope > .tree-item-self",
          );
          if (parentRow && this.treeEl.contains(parentRow)) {
            this.focusRow(parentRow);
          }
        }
        break;
      case "v":
        if (path && !isDir) void this.openEntry(path, "split");
        break;
      case "s":
        if (path && !isDir) void this.openEntry(path, "split-down");
        break;
      case "t":
        if (path && !isDir) void this.openEntry(path, "tab");
        break;
      case "-":
      case "Backspace":
        void this.up();
        break;
      case "C":
        if (path && isDir) void this.setRoot(path);
        break;
      case "y":
        if (path) void this.copyPath(path);
        break;
      case "/":
        this.filterEl.focus();
        break;
      case "R":
        void this.render();
        break;
      default:
        return;
    }
    evt.preventDefault();
    evt.stopPropagation();
  }

  private rows(): HTMLElement[] {
    return Array.from(this.treeEl.querySelectorAll<HTMLElement>(".tree-item-self"));
  }

  private rowFor(path: string): HTMLElement | null {
    return this.treeEl.querySelector<HTMLElement>(`.tree-item-self[data-path="${CSS.escape(path)}"]`);
  }

  private focusRow(row: HTMLElement | undefined | null, focusTree = true): void {
    if (!row) {
      return;
    }
    this.treeEl.querySelectorAll(".tree-item-self.has-focus").forEach((el) => el.removeClass("has-focus"));
    row.addClass("has-focus");
    row.scrollIntoView({ block: "nearest" });
    if (focusTree) {
      this.treeEl.focus();
    }
  }

  private markActive(scroll: boolean): void {
    this.treeEl.querySelectorAll(".tree-item-self.is-active").forEach((el) => el.removeClass("is-active"));
    const row = this.activePath ? this.rowFor(this.activePath) : null;
    if (row) {
      row.addClass("is-active");
      if (scroll) {
        row.scrollIntoView({ block: "nearest" });
      }
    }
  }

  private async copyPath(path: string): Promise<void> {
    await navigator.clipboard.writeText(path);
    new Notice(`Copied ${tildify(path, os.homedir())}`);
  }

  private watchRoot(dir: string): void {
    this.watcher?.close();
    this.watcher = null;
    try {
      // "rename" covers create, delete and rename; "change" is just content edits.
      this.watcher = watch(dir, (eventType) => {
        if (eventType === "rename") {
          this.scheduleRefresh();
        }
      });
      this.watcher.on("error", () => {
        this.watcher?.close();
        this.watcher = null;
      });
    } catch {
      // Unreadable folder: the Refresh button still works.
    }
  }

  private async refreshIfChanged(): Promise<void> {
    if (this.root && signature(await this.list(this.root)) !== this.rootSignature) {
      await this.render();
    }
  }
}
