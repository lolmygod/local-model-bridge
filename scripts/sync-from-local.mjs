#!/usr/bin/env node
/**
 * Sync source files from the three local installation directories into this repo.
 *
 * Usage: node scripts/sync-from-local.mjs
 *
 * Safety gate: any single file larger than MAX_FILE_BYTES is refused. Model weights,
 * engines, toolchains, binaries, build outputs, logs and runtime state never enter git.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_FILE_BYTES = 2 * 1024 * 1024;

const SOURCES = [
  {
    label: "bridge",
    root: "E:\\local-model-bridge",
    target: "bridge",
    files: ["README.md", "PITFALLS.md", "HANDOFF.md", "bridge.cmd", "bridge.config.json"],
    dirs: ["bin", "control", "desktop", "docs", "scripts", "src", "build", "rust-bridge"],
  },
  {
    label: "panel",
    root: "E:\\WorkBuddy-Files\\local-model-bridge-panel",
    target: "panel",
    files: ["README.md", "SPEED-EXPLORATION.md", "Cargo.toml", "Cargo.lock", "build.rs", "app.rc", "app.ico"],
    dirs: ["src"],
  },
  {
    label: "models",
    root: "E:\\local-models",
    target: "models",
    files: ["README.md", "registry.json"],
    dirs: ["_tools"],
  },
];

const EXCLUDED_DIRS = new Set([
  ".git", ".sea", ".cargo", "node_modules", "target", "dist", "runtime",
  "logs", "state", "_backup", "_rust", "_downloads", "_toolchain",
  "basalt-0.7.3", "qwen4-35b-a3b",
]);

const EXCLUDED_EXT = new Set([".exe", ".dll", ".o", ".obj", ".lib", ".pdb", ".blob", ".zip", ".7z", ".bin", ".basalt"]);

const EXCLUDED_NAMES = new Set([
  "app-res.o", "LocalModelBridge-RS.exe", "WebView2Loader.dll",
  "_backup-prod-before-vram.json",
]);

const stats = { files: 0, bytes: 0, skipped: 0 };
const errors = [];

function copyFile(src, dst, rel) {
  const st = fs.statSync(src);
  if (!st.isFile()) return;
  if (st.size > MAX_FILE_BYTES) {
    errors.push(`REFUSED oversized file (${(st.size / 1048576).toFixed(1)} MiB): ${rel}`);
    stats.skipped++;
    return;
  }
  if (EXCLUDED_EXT.has(path.extname(src).toLowerCase()) || EXCLUDED_NAMES.has(path.basename(src))) {
    stats.skipped++;
    return;
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  stats.files++;
  stats.bytes += st.size;
}

function walk(srcDir, dstDir, relBase) {
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) { stats.skipped++; continue; }
      walk(path.join(srcDir, entry.name), path.join(dstDir, entry.name), rel);
    } else if (entry.isFile()) {
      copyFile(path.join(srcDir, entry.name), path.join(dstDir, entry.name), rel);
    }
  }
}

for (const s of SOURCES) {
  if (!fs.existsSync(s.root)) { errors.push(`MISSING source root: ${s.root}`); continue; }
  for (const f of s.files) {
    const src = path.join(s.root, f);
    if (fs.existsSync(src)) copyFile(src, path.join(REPO, s.target, f), `${s.label}/${f}`);
    else errors.push(`MISSING file: ${src}`);
  }
  for (const d of s.dirs) {
    const src = path.join(s.root, d);
    if (fs.existsSync(src)) walk(src, path.join(REPO, s.target, d), `${s.label}/${d}`);
    else errors.push(`MISSING dir: ${src}`);
  }
}

console.log(`Synced ${stats.files} files (${(stats.bytes / 1024).toFixed(1)} KiB), skipped ${stats.skipped} excluded items.`);
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
}
