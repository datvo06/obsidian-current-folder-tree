import { Component, ItemView, MarkdownRenderer, Notice, ViewStateResult, WorkspaceLeaf, setIcon } from "obsidian";
import { Stats, promises as fs, unwatchFile, watchFile } from "fs";
import * as os from "os";
import { Annotation, EditorState, Extension } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { HighlightStyle, bracketMatching, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { tags as t } from "@lezer/highlight";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { vim } from "@replit/codemirror-vim";
import { extensionOf, tildify } from "./paths";
import { shell } from "./shell";

export const VIEW_TYPE_EXTERNAL = "current-folder-tree-external-file";
const SAVE_DELAY_MS = 1000;
const MARKDOWN_EXTENSIONS = new Set(["md", "markdown"]);
const WRAPPED_EXTENSIONS = new Set(["md", "markdown", "txt", "tex", "bib", "rst", "org", "log"]);

/** What the view needs from the plugin. */
export interface ExternalHost {
  vimEnabled(): boolean;
  onExternalFileShown(view: ExternalFileView): void;
  showInTree(path: string): void;
}

/**
 * Marks a transaction that came from disk (file changed outside the editor)
 * rather than from the user, so we don't immediately write it back.
 */
const fromDisk = Annotation.define<boolean>();

/** Lezer tags mapped onto Obsidian's theme variables, so the editor follows the vault theme. */
const highlightStyle = HighlightStyle.define([
  {
    tag: [t.keyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword, t.operatorKeyword],
    color: "var(--code-keyword)",
  },
  { tag: [t.string, t.special(t.string), t.docString, t.escape], color: "var(--code-string)" },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "var(--code-comment)", fontStyle: "italic" },
  {
    tag: [t.function(t.variableName), t.function(t.definition(t.variableName)), t.function(t.propertyName)],
    color: "var(--code-function)",
  },
  { tag: [t.className, t.definition(t.className), t.typeName], color: "var(--code-tag)" },
  { tag: [t.number, t.integer, t.float, t.bool, t.null, t.atom], color: "var(--code-value)" },
  { tag: [t.operator, t.punctuation, t.paren, t.squareBracket, t.brace, t.separator], color: "var(--code-punctuation)" },
  { tag: [t.propertyName, t.attributeName], color: "var(--code-property)" },
  { tag: [t.self, t.meta, t.annotation], color: "var(--code-important)" },
  // Markdown
  { tag: t.heading, color: "var(--text-title-h1, var(--text-normal))", fontWeight: "bold" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strong, fontWeight: "bold" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: [t.link, t.url], color: "var(--link-color)" },
  { tag: t.monospace, color: "var(--code-normal)", fontFamily: "var(--font-monospace)" },
  { tag: t.quote, color: "var(--text-muted)" },
  { tag: [t.processingInstruction, t.contentSeparator], color: "var(--text-faint)" },
  { tag: t.invalid, color: "var(--text-error)" },
]);

/** Editors owned by external file views, so vim's :w can find the view to save. */
const editorOwners = new WeakMap<EditorView, ExternalFileView>();

export function externalViewFor(editor: EditorView): ExternalFileView | undefined {
  return editorOwners.get(editor);
}

/**
 * Edits a file by absolute path. Obsidian's own views only open vault files,
 * so this one reads and writes the disk directly, saves after a short pause,
 * and reloads when the file changes elsewhere.
 */
export class ExternalFileView extends ItemView {
  path: string | null = null;
  private editor: EditorView | null = null;
  private pathEl!: HTMLElement;
  private editorEl!: HTMLElement;
  private previewEl!: HTMLElement;
  private modeAction: HTMLElement | null = null;
  private previewComponent: Component | null = null;
  private mode: "source" | "preview" = "source";
  private saveTimer: number | null = null;
  /** Contents last read from or written to disk; used to ignore our own writes. */
  private diskText = "";
  private readonly onDiskChange = (curr: Stats, prev: Stats): void => {
    if (curr.mtimeMs !== prev.mtimeMs) {
      void this.reloadFromDisk();
    }
  };

  constructor(leaf: WorkspaceLeaf, private readonly host: ExternalHost) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_EXTERNAL;
  }

  getDisplayText(): string {
    return this.path ? this.path.slice(this.path.lastIndexOf("/") + 1) : "File";
  }

  getIcon(): string {
    return this.isMarkdown() ? "file-text" : "file-code";
  }

  async onOpen(): Promise<void> {
    this.contentEl.addClass("cft-external-view");
    this.pathEl = this.contentEl.createDiv({ cls: "cft-external-path", attr: { "aria-label": "Show in current folder tree" } });
    this.pathEl.addEventListener("click", () => {
      if (this.path) {
        this.host.showInTree(this.path);
      }
    });
    this.editorEl = this.contentEl.createDiv({ cls: "cft-external-editor" });
    this.previewEl = this.contentEl.createDiv({ cls: "cft-external-preview markdown-rendered" });
    this.previewEl.hide();
    this.addAction("external-link", "Open in default app", () => {
      if (this.path) {
        void shell.openPath(this.path);
      }
    });
    this.modeAction = this.addAction("book-open", "Reading view", () => {
      void this.setMode(this.mode === "source" ? "preview" : "source");
    });
    this.modeAction.hide();
  }

  async onClose(): Promise<void> {
    await this.flush();
    this.stopWatching();
    this.editor?.destroy();
    this.editor = null;
    this.previewComponent?.unload();
    this.previewComponent = null;
  }

  getState(): Record<string, unknown> {
    return { ...super.getState(), path: this.path, mode: this.mode };
  }

  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const { path, mode } = (state ?? {}) as { path?: unknown; mode?: unknown };
    if (typeof path === "string" && path !== this.path) {
      await this.loadPath(path);
    }
    if (mode === "source" || mode === "preview") {
      await this.setMode(mode);
    }
    await super.setState(state, result);
  }

  /** Writes pending edits to disk now. */
  async flush(): Promise<void> {
    if (this.saveTimer === null || !this.path || !this.editor) {
      return;
    }
    window.clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const text = this.editor.state.doc.toString();
    if (text === this.diskText) {
      return;
    }
    this.diskText = text;
    try {
      await fs.writeFile(this.path, text, "utf8");
    } catch (e) {
      new Notice(`Could not save ${this.path}: ${(e as Error).message}`);
    }
  }

  private isMarkdown(): boolean {
    // ItemView's constructor can ask for the icon before `path` is initialized.
    return typeof this.path === "string" && MARKDOWN_EXTENSIONS.has(extensionOf(this.path));
  }

  private async loadPath(path: string): Promise<void> {
    await this.flush();
    this.stopWatching();
    this.path = path;
    this.pathEl.setText(tildify(path, os.homedir()));
    let text: string;
    try {
      text = await fs.readFile(path, "utf8");
    } catch (e) {
      this.editor?.destroy();
      this.editor = null;
      this.editorEl.setText(`Could not read ${path}: ${(e as Error).message}`);
      return;
    }
    if (path !== this.path) {
      return;
    }
    this.diskText = text;
    const state = EditorState.create({ doc: text, extensions: this.extensions(path) });
    if (this.editor) {
      this.editor.setState(state);
    } else {
      this.editorEl.empty();
      this.editor = new EditorView({ state, parent: this.editorEl });
      editorOwners.set(this.editor, this);
    }
    this.editorEl.toggleClass("is-markdown", this.isMarkdown());
    await this.setMode(this.mode);
    watchFile(path, { interval: 1000 }, this.onDiskChange);
    // Not in the public API; refreshes the tab title after the path changes.
    (this.leaf as unknown as { updateHeader?: () => void }).updateHeader?.();
    this.host.onExternalFileShown(this);
  }

  private stopWatching(): void {
    if (this.path) {
      unwatchFile(this.path, this.onDiskChange);
    }
  }

  private async reloadFromDisk(): Promise<void> {
    const path = this.path;
    // Pending local edits win; they are written out when the save timer fires.
    if (!path || !this.editor || this.saveTimer !== null) {
      return;
    }
    let text: string;
    try {
      text = await fs.readFile(path, "utf8");
    } catch {
      return;
    }
    if (path !== this.path || text === this.diskText) {
      return;
    }
    this.diskText = text;
    if (this.editor.state.doc.toString() !== text) {
      this.editor.dispatch({
        changes: { from: 0, to: this.editor.state.doc.length, insert: text },
        annotations: fromDisk.of(true),
      });
    }
    if (this.mode === "preview") {
      await this.renderPreview();
    }
  }

  private requestSave(): void {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
    }
    this.saveTimer = window.setTimeout(() => void this.flush(), SAVE_DELAY_MS);
  }

  private async setMode(mode: "source" | "preview"): Promise<void> {
    const markdownFile = this.isMarkdown();
    this.mode = markdownFile ? mode : "source";
    const preview = this.mode === "preview";
    this.editorEl.toggle(!preview);
    this.previewEl.toggle(preview);
    if (this.modeAction) {
      this.modeAction.toggle(markdownFile);
      setIcon(this.modeAction, preview ? "pencil-line" : "book-open");
      this.modeAction.setAttr("aria-label", preview ? "Editing view" : "Reading view");
    }
    if (preview) {
      await this.renderPreview();
    }
  }

  private async renderPreview(): Promise<void> {
    this.previewComponent?.unload();
    this.previewComponent = new Component();
    this.previewComponent.load();
    this.previewEl.empty();
    const text = this.editor?.state.doc.toString() ?? "";
    await MarkdownRenderer.render(this.app, text, this.previewEl, "", this.previewComponent);
  }

  private extensions(path: string): Extension[] {
    const ext = extensionOf(path);
    const extensions: Extension[] = [];
    // vim() must come before other keymaps so it sees keys first.
    if (this.host.vimEnabled()) {
      extensions.push(vim());
    }
    extensions.push(
      highlightSpecialChars(),
      history(),
      drawSelection(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      bracketMatching(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      syntaxHighlighting(highlightStyle),
      keymap.of([
        {
          key: "Mod-s",
          run: () => {
            void this.flush();
            return true;
          },
        },
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        indentWithTab,
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !update.transactions.some((tr) => tr.annotation(fromDisk))) {
          this.requestSave();
        }
      }),
    );
    if (MARKDOWN_EXTENSIONS.has(ext)) {
      extensions.push(markdown());
    } else {
      extensions.push(lineNumbers());
    }
    if (ext === "py" || ext === "pyi") {
      extensions.push(python());
    }
    if (WRAPPED_EXTENSIONS.has(ext)) {
      extensions.push(EditorView.lineWrapping);
    }
    return extensions;
  }
}
