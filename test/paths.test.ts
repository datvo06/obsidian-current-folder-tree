import assert from "node:assert/strict";
import { test } from "node:test";
import { compareEntries, extensionOf, isPathUnder, parseVimrcMappings, tildify } from "../src/paths.ts";

test("compareEntries puts folders first, then natural case-insensitive order", () => {
  const entries = [
    { name: "file10.md", isDir: false },
    { name: "src", isDir: true },
    { name: "File2.md", isDir: false },
    { name: ".claude", isDir: true },
    { name: "apple.txt", isDir: false },
  ];
  assert.deepEqual(
    entries.sort(compareEntries).map((e) => e.name),
    [".claude", "src", "apple.txt", "File2.md", "file10.md"],
  );
});

test("isPathUnder only matches strict descendants on segment boundaries", () => {
  assert.equal(isPathUnder("/a/b/c.md", "/a/b"), true);
  assert.equal(isPathUnder("/a/b/c/d.md", "/a/b/"), true);
  assert.equal(isPathUnder("/a/b", "/a/b"), false);
  assert.equal(isPathUnder("/a/bc/d.md", "/a/b"), false);
  assert.equal(isPathUnder("/etc/hosts", "/"), true);
});

test("tildify shortens paths under home only", () => {
  assert.equal(tildify("/Users/me/notes/x.md", "/Users/me"), "~/notes/x.md");
  assert.equal(tildify("/Users/me", "/Users/me"), "~");
  assert.equal(tildify("/Users/meow/x.md", "/Users/me"), "/Users/meow/x.md");
  assert.equal(tildify("/tmp/x", ""), "/tmp/x");
});

test("extensionOf ignores dotfiles and folders with dots", () => {
  assert.equal(extensionOf("/a/b/Paper.PDF"), "pdf");
  assert.equal(extensionOf("/a/.zshrc"), "");
  assert.equal(extensionOf("/a/v1.2/Makefile"), "");
  assert.equal(extensionOf("/a/archive.tar.gz"), "gz");
});

test("parseVimrcMappings keeps plain mappings and skips everything else", () => {
  const vimrc = [
    "imap jj <Esc>",
    "nmap j gj",
    "nnoremap <Space>w :w<CR>",
    "exmap back obcommand app:go-back",
    "\" a comment",
    "set clipboard=unnamed",
  ].join("\n");
  assert.deepEqual(parseVimrcMappings(vimrc), [
    { command: "map", lhs: "jj", rhs: "<Esc>", mode: "insert" },
    { command: "map", lhs: "j", rhs: "gj", mode: "normal" },
    { command: "noremap", lhs: "<Space>w", rhs: ":w<CR>", mode: "normal" },
  ]);
});
