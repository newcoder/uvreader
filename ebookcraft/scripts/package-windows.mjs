#!/usr/bin/env node
// Build a self-contained Windows installer for EbookCraft.
//
// Layout installed under %LOCALAPPDATA%\Programs\EbookCraft:
//   EbookCraft.exe        GPUI shell (with embedded icon/version resource)
//   node.exe              bundled Node.js runtime (no system Node required)
//   sidecar\              sidecar modules + repair prompts loader
//   uvreader\             prompts, UV Reader workshop modules and production deps
//   ebookcraft.ico        shortcut/uninstaller icon
//
// Usage:
//   node ebookcraft/scripts/package-windows.mjs [--skip-build] [--skip-nsis]
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ebookcraftRoot = path.resolve(here, "..");
const repoRoot = path.resolve(ebookcraftRoot, "..");
const args = new Set(process.argv.slice(2));
const skipBuild = args.has("--skip-build");
const skipNsis = args.has("--skip-nsis");

function fail(message) {
  console.error(`package-windows: ${message}`);
  process.exit(1);
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd: options.cwd || repoRoot,
    env: options.env || process.env,
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: "utf8",
    shell: options.shell === true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = options.capture
      ? String(result.stderr || result.stdout || "").trim()
      : "";
    fail(`${command} ${commandArgs.join(" ")} failed (${result.status})${detail ? `: ${detail}` : ""}`);
  }
  return result;
}

function workspaceVersion() {
  const cargo = fs.readFileSync(path.join(ebookcraftRoot, "Cargo.toml"), "utf8");
  const section = /\[workspace\.package\]([\s\S]*?)(?:\n\[|$)/.exec(cargo)?.[1] || "";
  const match = /^\s*version\s*=\s*"([^"]+)"/m.exec(section);
  if (!match) fail("cannot read [workspace.package] version from ebookcraft/Cargo.toml");
  return match[1];
}

function copyDir(source, target) {
  if (!fs.existsSync(source)) fail(`missing directory: ${source}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, {
    recursive: true,
    dereference: false,
    filter: (entry) => !/\.tmp(-|$)/.test(path.basename(entry)),
  });
}

function npmInvocation(npmArgs) {
  const cliCandidates = [
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(path.dirname(process.execPath), "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const cli of cliCandidates) {
    if (fs.existsSync(cli)) {
      return { command: process.execPath, commandArgs: [cli, ...npmArgs], shell: false };
    }
  }
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  return { command: npm, commandArgs: npmArgs, shell: process.platform === "win32" };
}

function productionPackages(prefix) {
  const npmArgs = ["ls", "--omit=dev", "--all", "--parseable"];
  if (prefix) npmArgs.push("--prefix", prefix);
  const invocation = npmInvocation(npmArgs);
  const result = spawnSync(invocation.command, invocation.commandArgs, {
    cwd: repoRoot,
    encoding: "utf8",
    shell: invocation.shell,
  });
  if (result.error) throw result.error;
  const lines = String(result.stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) {
    fail(`npm ls returned no packages${result.stderr ? `: ${String(result.stderr).trim()}` : ""}`);
  }
  return lines
    .map((line) => path.resolve(line))
    .filter((entry) => entry !== repoRoot && fs.existsSync(entry));
}

function findMakensis() {
  const candidates = [];
  if (process.env.MAKENSIS) candidates.push(process.env.MAKENSIS);
  const cacheRoot = path.join(os.homedir(), "AppData", "Local", "electron-builder", "Cache");
  if (fs.existsSync(cacheRoot)) {
    for (const entry of fs.readdirSync(cacheRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("nsis-")) continue;
      const base = path.join(cacheRoot, entry.name);
      for (const nested of fs.readdirSync(base, { withFileTypes: true })) {
        if (!nested.isDirectory()) continue;
        candidates.push(path.join(base, nested.name, "makensis.exe"));
      }
    }
  }
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  const where = spawnSync("where.exe", ["makensis.exe"], { encoding: "utf8" });
  if (where.status === 0) {
    const found = String(where.stdout || "").split(/\r?\n/).find(Boolean);
    if (found) return found.trim();
  }
  fail("makensis.exe not found; install NSIS or set MAKENSIS (electron-builder NSIS cache is auto-detected)");
}

const version = workspaceVersion();
const stageName = `EbookCraft-${version}-win64`;
const distDir = path.join(ebookcraftRoot, "dist");
const stageDir = path.join(distDir, stageName);
const installerPath = path.join(distDir, `${stageName}-setup.exe`);
const nodePath = process.env.PACKAGE_NODE || process.execPath;

if (!skipBuild) {
  const cargoBin = path.join(os.homedir(), ".cargo", "bin");
  const env = { ...process.env };
  env.Path = `${cargoBin}${path.delimiter}${env.Path || env.PATH || ""}`;
  env.PATH = env.Path;
  run("cargo", ["build", "--release", "-p", "ebookcraft-app"], {
    cwd: ebookcraftRoot,
    env,
  });
}

const appExe = path.join(ebookcraftRoot, "target", "release", "ebookcraft-app.exe");
if (!fs.existsSync(appExe)) fail(`release binary not found: ${appExe}`);
if (!fs.existsSync(nodePath)) fail(`node runtime not found: ${nodePath}`);

fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(stageDir, { recursive: true });

fs.copyFileSync(appExe, path.join(stageDir, "EbookCraft.exe"));
fs.copyFileSync(nodePath, path.join(stageDir, "node.exe"));
fs.copyFileSync(
  path.join(ebookcraftRoot, "assets", "ebookcraft.ico"),
  path.join(stageDir, "ebookcraft.ico"),
);

const sidecarStage = path.join(stageDir, "sidecar");
fs.mkdirSync(sidecarStage, { recursive: true });
for (const entry of fs.readdirSync(path.join(ebookcraftRoot, "sidecar"), { withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const name = entry.name;
  if (name.endsWith(".test.mjs") || name === "test-fixtures.mjs") continue;
  if (!/\.(?:mjs|py|md)$/i.test(name)) continue;
  fs.copyFileSync(
    path.join(ebookcraftRoot, "sidecar", name),
    path.join(sidecarStage, name),
  );
}

const uvStage = path.join(stageDir, "uvreader");
fs.mkdirSync(uvStage, { recursive: true });
for (const relative of [
  "prompts",
  "apps/desktop/src/main",
  "apps/desktop/src/shared",
  "apps/desktop/scripts",
  "apps/desktop/assets",
  "packages/reader/src",
]) {
  copyDir(path.join(repoRoot, relative), path.join(uvStage, relative));
}
for (const relative of ["package.json", "apps/desktop/package.json"]) {
  const source = path.join(repoRoot, relative);
  if (!fs.existsSync(source)) fail(`missing runtime file: ${source}`);
  const target = path.join(uvStage, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
}

const packagePaths = new Set([
  ...productionPackages(""),
  ...productionPackages(path.join(repoRoot, "apps", "desktop")),
]);
// temml is a root devDependency used by the sidecar's live math preview.
const temml = path.join(repoRoot, "node_modules", "temml");
if (fs.existsSync(temml)) packagePaths.add(temml);
let copiedPackages = 0;
for (const source of packagePaths) {
  const relative = path.relative(repoRoot, source);
  if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
  const target = path.join(uvStage, relative);
  if (!fs.existsSync(target)) {
    copyDir(source, target);
    copiedPackages += 1;
  }
}
if (!fs.existsSync(path.join(uvStage, "node_modules", "jszip", "lib", "index.js"))) {
  fail("packaged uvreader runtime is missing jszip");
}
if (!fs.existsSync(path.join(uvStage, "node_modules", "pdfjs-dist", "legacy", "build", "pdf.mjs"))) {
  fail("packaged uvreader runtime is missing pdfjs-dist");
}

function directorySize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += directorySize(full);
    else if (entry.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

const stageMb = (directorySize(stageDir) / (1024 * 1024)).toFixed(1);
console.log(`staged ${stageDir} (${stageMb} MB, ${copiedPackages} production packages)`);

if (!skipNsis) {
  const makensis = findMakensis();
  const versionParts = version.split(".").map((part) => Number(part) || 0);
  while (versionParts.length < 4) versionParts.push(0);
  run(
    makensis,
    [
      "/V2",
      `/DAPP_VERSION=${version}`,
      `/DAPP_VERSION_4=${versionParts.slice(0, 4).join(".")}`,
      `/DSTAGE_DIR=${stageDir}`,
      `/DOUT_FILE=${installerPath}`,
      `/DAPP_ICON=${path.join(ebookcraftRoot, "assets", "ebookcraft.ico")}`,
      path.join(here, "windows-installer.nsi"),
    ],
    { cwd: ebookcraftRoot },
  );
  if (!fs.existsSync(installerPath)) fail(`installer was not created: ${installerPath}`);
  const bytes = fs.statSync(installerPath).size;
  const sha = crypto.createHash("sha256").update(fs.readFileSync(installerPath)).digest("hex");
  fs.writeFileSync(`${installerPath}.sha256`, `${sha}  ${path.basename(installerPath)}\n`, "utf8");
  console.log(`installer: ${installerPath} (${(bytes / (1024 * 1024)).toFixed(1)} MB)`);
  console.log(`sha256: ${sha}`);
}
