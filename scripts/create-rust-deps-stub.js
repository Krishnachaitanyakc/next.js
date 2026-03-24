#!/usr/bin/env node
// @ts-check
//
// Creates a stub workspace for building only external Rust dependencies.
//
// Uses `cargo metadata` to enumerate all workspace crate targets (lib, bin,
// bench, test, example, build-script), then creates dummy source files for
// each. The workspace structure (Cargo.toml, Cargo.lock) is preserved so
// cargo's fingerprinting recognizes the resulting target/ artifacts when
// building the real source later.
//
// All generated files have mtime set to 2000-01-01 so that when real source
// files are `touch`ed after restoring a cached target dir, cargo sees them
// as newer and recompiles only internal crates.
//
// Usage:
//   node scripts/create-rust-deps-stub.js <dest-dir>

const { execSync } = require('child_process')
const path = require('path')
const fs = require('fs')

const REPO_ROOT = path.resolve(__dirname, '..')
const dest = process.argv[2]
const EPOCH = new Date('2000-01-01T00:00:00Z')

if (!dest) {
  console.error('Usage: create-rust-deps-stub.js <dest-dir>')
  process.exit(1)
}

/** Write a file and set its mtime to epoch */
function writeStub(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content)
  fs.utimesSync(filePath, EPOCH, EPOCH)
}

/** Copy a file and set its mtime to epoch */
function copyStub(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  fs.copyFileSync(src, dst)
  fs.utimesSync(dst, EPOCH, EPOCH)
}

fs.mkdirSync(dest, { recursive: true })

// Copy workspace root files
for (const f of ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml']) {
  const src = path.join(REPO_ROOT, f)
  if (fs.existsSync(src)) copyStub(src, path.join(dest, f))
}

// Copy .cargo directory
const cargoDir = path.join(REPO_ROOT, '.cargo')
if (fs.existsSync(cargoDir)) {
  fs.cpSync(cargoDir, path.join(dest, '.cargo'), { recursive: true })
  // Set mtime on all copied .cargo files
  for (const f of fs.readdirSync(path.join(dest, '.cargo'), {
    recursive: true,
  })) {
    const p = path.join(dest, '.cargo', String(f))
    if (fs.statSync(p).isFile()) fs.utimesSync(p, EPOCH, EPOCH)
  }
}

// Get all workspace member targets from cargo metadata
const meta = JSON.parse(
  execSync('cargo metadata --format-version 1 --no-deps', {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'inherit'],
  })
)

for (const pkg of meta.packages) {
  // Copy the crate's Cargo.toml
  const manifestRel = path.relative(meta.workspace_root, pkg.manifest_path)
  copyStub(pkg.manifest_path, path.join(dest, manifestRel))

  // Create stub source for each target
  for (const tgt of pkg.targets) {
    const srcRel = path.relative(meta.workspace_root, tgt.src_path)
    const srcDest = path.join(dest, srcRel)

    const kinds = tgt.kind
    if (kinds.includes('custom-build')) {
      writeStub(srcDest, 'fn main() {}\n')
    } else if (kinds.includes('proc-macro')) {
      writeStub(srcDest, '\n')
    } else if (
      kinds.includes('bin') ||
      kinds.includes('bench') ||
      kinds.includes('example') ||
      kinds.includes('test')
    ) {
      writeStub(srcDest, 'fn main() {}\n')
    } else {
      // lib, cdylib, staticlib, rlib
      writeStub(srcDest, '\n')
    }
  }
}

console.log(`Stub workspace created in ${dest}`)
console.log(
  `  ${meta.packages.length} crates, ${meta.packages.reduce((n, p) => n + p.targets.length, 0)} targets`
)
