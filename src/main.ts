import {
  App,
  FileSystemAdapter,
  FileView,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  WorkspaceLeaf,
  normalizePath,
} from "obsidian";
import { promises as fs } from "fs";
import { EditorView } from "@codemirror/view";
import { Vim } from "@replit/codemirror-vim";
import { BINARY_EXTENSIONS, OBSIDIAN_EXTENSIONS, extensionOf, isPathUnder, parseVimrcMappings } from "./paths";
import { CurrentFolderView, OpenTarget, VIEW_TYPE_TREE } from "./treeView";
import { ExternalFileView, ExternalHost, VIEW_TYPE_EXTERNAL, externalViewFor } from "./externalView";
import { shell } from "./shell";

// Larger files open in the default app instead of the in-Obsidian editor.
const MAX_TEXT_BYTES = 5 * 1024 * 1024;

interface Settings {
  exclude: string[];
}

const DEFAULT_SETTINGS: Settings = {
  exclude: [".git", ".DS_Store"],
};

async function isTextFile(path: string): Promise<boolean> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(path, "r");
    const { size } = await handle.stat();
    if (size > MAX_TEXT_BYTES) {
      return false;
    }
    const head = Buffer.alloc(Math.min(size, 8192));
    await handle.read(head, 0, head.length, 0);
    return !head.includes(0);
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

export default class CurrentFolderTreePlugin extends Plugin implements ExternalHost {
  settings: Settings = DEFAULT_SETTINGS;
  private adapter!: FileSystemAdapter;
  private basePath = "";
  private vimReady = false;

  async onload(): Promise<void> {
    await this.loadSettings();
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      new Notice("Current Folder Tree only works in the desktop app.");
      return;
    }
    this.adapter = adapter;
    this.basePath = adapter.getBasePath();

    this.registerView(VIEW_TYPE_TREE, (leaf) => new CurrentFolderView(leaf, this));
    this.registerView(VIEW_TYPE_EXTERNAL, (leaf) => new ExternalFileView(leaf, this));

    this.addRibbonIcon("folder-tree", "Current folder tree", () => void this.revealTree());
    this.addCommand({
      id: "show-active-folder",
      name: "Show active file's folder",
      callback: async () => {
        const view = await this.revealTree();
        await view?.showActiveFile(true);
      },
    });
    this.addCommand({
      id: "open-tree",
      name: "Open tree",
      callback: () => void this.revealTree(),
    });
    this.addCommand({
      id: "go-up",
      name: "Go up one level",
      callback: () => void this.treeView()?.up(),
    });
    this.addCommand({
      id: "toggle-pin",
      name: "Pin or unpin the root",
      callback: () => this.treeView()?.togglePin(),
    });
    this.addSettingTab(new CurrentFolderTreeSettingTab(this.app, this));

    this.registerEvent(this.app.workspace.on("quit", (tasks) => tasks.add(() => this.flushExternalViews())));

    this.app.workspace.onLayoutReady(async () => {
      if (this.vimEnabled()) {
        await this.setupVim();
      }
      await this.ensureTreeLeaf();
    });
  }

  onunload(): void {
    void this.flushExternalViews();
  }

  async loadSettings(): Promise<void> {
    this.settings = { ...DEFAULT_SETTINGS, ...((await this.loadData()) as Partial<Settings> | null) };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  /**
   * Makes sure the sidebar holds a live tree. Obsidian keeps tabs that are not
   * on screen as deferred stubs, and after the plugin is toggled it can leave a
   * stub that never turns back into the tree, so load it or replace it.
   */
  private async ensureTreeLeaf(): Promise<void> {
    const { workspace } = this.app;
    for (const leaf of workspace.getLeavesOfType(VIEW_TYPE_TREE)) {
      await leaf.loadIfDeferred();
      if (leaf.view instanceof CurrentFolderView) {
        return;
      }
      leaf.detach();
    }
    await workspace.getLeftLeaf(false)?.setViewState({ type: VIEW_TYPE_TREE });
  }

  treeView(): CurrentFolderView | null {
    const view = this.app.workspace.getLeavesOfType(VIEW_TYPE_TREE)[0]?.view;
    return view instanceof CurrentFolderView ? view : null;
  }

  async revealTree(): Promise<CurrentFolderView | null> {
    const { workspace } = this.app;
    await this.ensureTreeLeaf();
    const leaf = workspace.getLeavesOfType(VIEW_TYPE_TREE)[0];
    if (!leaf) {
      return null;
    }
    await workspace.revealLeaf(leaf);
    return leaf.view instanceof CurrentFolderView ? leaf.view : null;
  }

  /**
   * Disk path of a vault file. Since 1.14.4 Obsidian also opens files outside
   * the vault as TExternalFile, whose path is "file:" + the absolute path;
   * getFullPath handles both forms.
   */
  absolutePath(vaultPath: string): string {
    return this.adapter.getFullPath(vaultPath);
  }

  /** Absolute path of the file a main-area leaf shows; null for sidebars and non-file views. */
  pathShownIn(leaf: WorkspaceLeaf): string | null {
    const { workspace } = this.app;
    const root = leaf.getRoot();
    if (root === workspace.leftSplit || root === workspace.rightSplit) {
      return null;
    }
    const view = leaf.view;
    if (view instanceof ExternalFileView) {
      return view.path;
    }
    if (view instanceof FileView && view.file) {
      return this.absolutePath(view.file.path);
    }
    return null;
  }

  mainAreaPath(): string | null {
    const leaf = this.app.workspace.getMostRecentLeaf();
    return leaf ? this.pathShownIn(leaf) : null;
  }

  /**
   * Files Obsidian can display (inside the vault, or outside it on 1.14.4+)
   * open in Obsidian's own view. Other text files open in the external file
   * editor, and anything else goes to the default app.
   */
  async openPath(path: string, target: OpenTarget): Promise<void> {
    const ext = extensionOf(path);
    const file = this.fileAt(path);
    if (file && this.obsidianOpens(ext)) {
      await this.leafFor(target).openFile(file);
      return;
    }
    if (BINARY_EXTENSIONS.has(ext) || !(await isTextFile(path))) {
      const error = await shell.openPath(path);
      if (error) {
        new Notice(error);
      }
      return;
    }
    await this.leafFor(target).setViewState({ type: VIEW_TYPE_EXTERNAL, state: { path }, active: true });
  }

  // ExternalHost

  vimEnabled(): boolean {
    // getConfig is not in the public typings, but it is how plugins read app settings.
    const vault = this.app.vault as unknown as { getConfig?: (key: string) => unknown };
    return vault.getConfig?.("vimMode") === true;
  }

  onExternalFileShown(view: ExternalFileView): void {
    if (this.app.workspace.getMostRecentLeaf() === view.leaf) {
      this.treeView()?.follow(view.path);
    }
  }

  showInTree(path: string): void {
    void this.revealTree().then((view) => view?.showFile(path, false));
  }

  private leafFor(target: OpenTarget): WorkspaceLeaf {
    const { workspace } = this.app;
    if (target === "split") {
      return workspace.getLeaf("split", "vertical");
    }
    if (target === "split-down") {
      return workspace.getLeaf("split", "horizontal");
    }
    return workspace.getLeaf(target);
  }

  private fileAt(path: string): TFile | null {
    const { vault } = this.app;
    if (isPathUnder(path, this.basePath)) {
      const file = vault.getFileByPath(normalizePath(path.slice(this.basePath.length + 1)));
      if (file) {
        return file;
      }
    }
    // Outside the vault, or a hidden file the vault doesn't index. Returns null before 1.14.4.
    return vault.getFileByPath(`file:${path}`);
  }

  private obsidianOpens(ext: string): boolean {
    // The view registry is not in the public typings; fall back to the built-in list.
    const registry = (this.app as unknown as { viewRegistry?: { isExtensionRegistered?: (ext: string) => boolean } })
      .viewRegistry;
    return registry?.isExtensionRegistered?.(ext) ?? OBSIDIAN_EXTENSIONS.has(ext);
  }

  private async flushExternalViews(): Promise<void> {
    await Promise.all(
      this.app.workspace
        .getLeavesOfType(VIEW_TYPE_EXTERNAL)
        .map((leaf) => (leaf.view instanceof ExternalFileView ? leaf.view.flush() : undefined)),
    );
  }

  /**
   * The external editor bundles its own vim, separate from Obsidian's, so it
   * replays the plain mappings from the Vimrc Support plugin's vimrc file.
   */
  private async setupVim(): Promise<void> {
    if (this.vimReady) {
      return;
    }
    this.vimReady = true;
    Vim.defineEx("write", "w", (cm: { cm6: EditorView }) => {
      void externalViewFor(cm.cm6)?.flush();
    });

    const adapter = this.app.vault.adapter;
    let vimrcName = ".obsidian.vimrc";
    try {
      const settings = JSON.parse(
        await adapter.read(`${this.app.vault.configDir}/plugins/obsidian-vimrc-support/data.json`),
      ) as { vimrcFileName?: unknown };
      if (typeof settings.vimrcFileName === "string" && settings.vimrcFileName) {
        vimrcName = settings.vimrcFileName;
      }
    } catch {
      // Vimrc Support isn't installed; use its default file name.
    }
    let vimrc: string;
    try {
      vimrc = await adapter.read(normalizePath(vimrcName));
    } catch {
      return;
    }
    for (const { command, lhs, rhs, mode } of parseVimrcMappings(vimrc)) {
      Vim[command](lhs, rhs, mode ?? "");
    }
  }
}

class CurrentFolderTreeSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: CurrentFolderTreePlugin,
  ) {
    super(app, plugin);
  }

  display(): void {
    this.containerEl.empty();
    new Setting(this.containerEl)
      .setName("Hidden names")
      .setDesc("Comma-separated file and folder names to hide from the tree.")
      .addText((text) =>
        text.setValue(this.plugin.settings.exclude.join(", ")).onChange(async (value) => {
          this.plugin.settings.exclude = value
            .split(",")
            .map((name) => name.trim())
            .filter(Boolean);
          await this.plugin.saveSettings();
          void this.plugin.treeView()?.render();
        }),
      );
  }
}
