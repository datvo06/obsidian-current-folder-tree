<!-- claudish-to-english:rewritten -->

# Current Folder Tree (Obsidian plugin)

Obsidian's file explorer shows only the vault. If the note you are reading is next to code, papers, or another project's files, you can't see those files. You also can't go above the vault root.

This plugin adds a **Current folder** tree to the sidebar. The tree starts at the folder on disk that holds the active file. You can go above the vault root and open files from anywhere. You can also open them in a split next to your open note.

It works only on desktop because it reads the filesystem directly.

## How files open

| File | Opens in |
|---|---|
| A file type Obsidian can open (`.md`, `.canvas`, `.pdf`, images, or types added by other plugins), inside or outside the vault | Obsidian's usual view. Files outside the vault use Obsidian's external file support (1.14.4 and later). |
| Any other text file | An editor tab. It saves to disk one second after you stop typing. It reloads when the file changes elsewhere. |
| Other binary files (archives, Office files) and text files over 5 MB | The default macOS app |

If Obsidian's vim mode is on, the editor tab uses vim too. It uses the plain `map`/`nmap`/`imap`/`noremap` lines from your Vimrc Support file. Use `:w` to save.

## Using the tree

- **Follows the active file.** When you switch to a note in another folder, that folder becomes the tree's root.
- **Opening from the tree keeps the root.** Open files from expanded subfolders without moving the tree's root.
- **Breadcrumbs** above the tree: click any parent folder to make it the root.
- **Title bar buttons:** show the active file's folder, go up one level, pin the root, refresh, collapse all.
- **Filter box:** shows entries in the root folder that match a name. This helps in a large vault with few subfolders.
- **Mouse:**
  - Click opens a file in the current tab.
  - Cmd+click opens a new tab. Cmd+Option+click opens the file to the right.
  - Middle click opens a new tab.
  - The split icon appears when you hover. Click it to open the file to the right.
  - Double-click a folder to make it the root.
- **Right-click** to open in a new tab, to the right, below, or in the default app. You can also copy the path or use Reveal in Finder.

### Keys (when the tree has focus)

| Key | Action |
|---|---|
| `j` / `k`, arrows | Move down / up |
| `g` / `G` | First / last row |
| `Enter`, `o` | Open file, or expand or collapse folder |
| `l` / `h` | Expand folder / collapse it, or move to its parent |
| `v` / `s` / `t` | Open to the right / below / in a new tab |
| `-`, `Backspace` | Up one level |
| `C` | Make the folder the root |
| `y` | Copy path |
| `/` | Filter (Esc clears it, Enter goes back to the tree) |
| `R` | Refresh |

### Commands

- **Show active file's folder**: shows the tree, makes the active file's folder the root, and focuses the active file. Set a hotkey for it, or use Vimrc Support:
  ```vim
  exmap folder obcommand current-folder-tree:show-active-folder
  nmap <Space>P :folder<CR>
  ```
- **Open tree**, **Go up one level**, **Pin or unpin the root**.

The tree refreshes on its own when files are added or removed in the root folder. For changes in subfolders, press Refresh or `R`.

## Settings

**Hidden names**: names to leave out of the tree, separated by commas. Default: `.git, .DS_Store`.

## Install from source

```sh
npm install
npm run build
npm run deploy -- /path/to/your/vault
```

The deploy step copies `main.js`, `manifest.json` and `styles.css` into `<vault>/.obsidian/plugins/current-folder-tree/`. Then turn on **Current Folder Tree** in **Settings -> Community plugins**.

## Development

```sh
npm run dev    # rebuild on change
npm test       # unit tests for the path helpers (Node 22.6+ runs the .ts tests directly)
```
