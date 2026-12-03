// Copy the built plugin into a vault:  node scripts/deploy.mjs /path/to/vault
import { cpSync, existsSync, mkdirSync } from "fs";
import { join } from "path";

const vault = process.argv[2] ?? process.env.OBSIDIAN_VAULT;
if (!vault) {
  console.error("usage: node scripts/deploy.mjs /path/to/vault   (or set OBSIDIAN_VAULT)");
  process.exit(1);
}
if (!existsSync(join(vault, ".obsidian"))) {
  console.error(`${vault} does not look like an Obsidian vault (no .obsidian folder)`);
  process.exit(1);
}
if (!existsSync("main.js")) {
  console.error("main.js not found. Run `npm run build` first.");
  process.exit(1);
}

const dest = join(vault, ".obsidian", "plugins", "current-folder-tree");
mkdirSync(dest, { recursive: true });
for (const f of ["main.js", "manifest.json", "styles.css"]) {
  cpSync(f, join(dest, f));
}
console.log(`Installed to ${dest}`);
console.log("In Obsidian: Settings -> Community plugins -> enable \"Current Folder Tree\" (or reload the app if already enabled).");
