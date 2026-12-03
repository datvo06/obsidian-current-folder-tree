// Obsidian's desktop app provides electron at runtime. Only shell is used, so
// declare the two calls we need instead of pulling in electron's typings.
interface ElectronShell {
  openPath(path: string): Promise<string>;
  showItemInFolder(path: string): void;
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
export const shell = (require("electron") as { shell: ElectronShell }).shell;
