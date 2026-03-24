#!/usr/bin/env node
// @ts-check
//
// Unified Rust build caching via turbo remote cache.
//
// Modes:
//   --restore          Restore full build from cache (sets RUST_CACHE_HIT=1 if found)
//   --save             Save full build to cache (target/<profile> + target/<triple>/<profile>)
//   --restore-deps     Restore deps-only cache + touch source files
//   --build-deps       Build deps from stub workspace (if no deps tar exists)
//   --precompile-deps  Combined: restore deps tar if present, build from stub if not.
//                      This is the turbo task entry point for cache-deps-* tasks.
//
// Env vars:
//   RUST_CACHE_UNIVERSE  - build environment (docker, linux, macos, windows)
//   RUST_CACHE_TARGET    - target triple (e.g. x86_64-unknown-linux-gnu)
//   RUST_CACHE_PROFILE   - cargo profile (dev, release, release-with-assertions)

const { execSync, execFileSync } = require('child_process')
const path = require('path')
const fs = require('fs')

const os = require('os')

const REPO_ROOT = path.resolve(__dirname, '..')
const FEATURES = 'plugin,image-extended,tracing/release_max_level_trace'

// Parse mode and --profile flag from argv
const args = process.argv.slice(2)
const mode = args[0]
const profileIdx = args.indexOf('--profile')
const PROFILE =
  profileIdx !== -1
    ? args[profileIdx + 1]
    : process.env.RUST_CACHE_PROFILE || 'release-with-assertions'

// Default universe based on OS if not set
function detectUniverse() {
  if (process.env.RUST_CACHE_UNIVERSE) return process.env.RUST_CACHE_UNIVERSE
  switch (os.platform()) {
    case 'darwin':
      return 'macos'
    case 'win32':
      return 'windows'
    default:
      return 'linux'
  }
}

// Default target based on host arch+os if not set
function detectTarget() {
  if (process.env.RUST_CACHE_TARGET) return process.env.RUST_CACHE_TARGET
  const arch = os.arch() === 'arm64' ? 'aarch64' : 'x86_64'
  switch (os.platform()) {
    case 'darwin':
      return `${arch}-apple-darwin`
    case 'win32':
      return `${arch}-pc-windows-msvc`
    default:
      return `${arch}-unknown-linux-gnu`
  }
}

const UNIVERSE = detectUniverse()
const TARGET = detectTarget()

// On Windows, tar interprets C: as a remote host. --force-local fixes this.
const TAR_LOCAL = os.platform() === 'win32' ? '--force-local' : ''
// Exclude directories that aren't needed for cache restoration
const TAR_EXCLUDE = '--exclude=incremental --exclude=examples'

const fullTar = path.join(
  REPO_ROOT,
  'target',
  `rust-cache-${UNIVERSE}-${TARGET}-${PROFILE}.tar.gz`
)
const depsTar = path.join(
  REPO_ROOT,
  'target',
  `rust-deps-${UNIVERSE}-${TARGET}-${PROFILE}.tar.gz`
)

function tarCreate(archive, baseDir, dirs) {
  execSync(
    `tar czf ${archive} ${TAR_LOCAL} ${TAR_EXCLUDE} -C ${baseDir} ${dirs.join(' ')}`,
    { stdio: 'inherit' }
  )
  const size = fs.statSync(archive).size
  console.log(`Saved: ${(size / 1024 / 1024).toFixed(0)} MB (compressed)`)
}

function tarExtract(archive, destDir) {
  execSync(`tar xzf ${archive} ${TAR_LOCAL} -C ${destDir}`, {
    stdio: 'inherit',
  })
}

// Directories to include in the cache. Cargo puts artifacts in both
// target/<profile>/ (host-target builds like build scripts, proc macros)
// and target/<triple>/<profile>/ (cross-compiled artifacts).
function targetDirs() {
  const dirs = []
  const profileDir = path.join(REPO_ROOT, 'target', PROFILE)
  const tripleDir = path.join(REPO_ROOT, 'target', TARGET, PROFILE)
  if (fs.existsSync(profileDir)) dirs.push(`${PROFILE}/`)
  if (fs.existsSync(tripleDir)) dirs.push(`${TARGET}/${PROFILE}/`)
  return dirs
}

// Detect the host's native target triple
function hostTriple() {
  const arch = os.arch() === 'arm64' ? 'aarch64' : 'x86_64'
  switch (os.platform()) {
    case 'darwin':
      return `${arch}-apple-darwin`
    case 'win32':
      return `${arch}-pc-windows-msvc`
    default:
      return `${arch}-unknown-linux-gnu`
  }
}

// When TARGET matches the host, cargo with --target puts artifacts in
// target/<triple>/<profile>/ but cargo without --target uses target/<profile>/.
// Symlink them so both paths work (our stub build uses --target, but
// downstream cargo commands like `cargo test --release` don't).
// When TARGET matches the host, cargo with --target puts artifacts in
// target/<triple>/<profile>/ but cargo without --target uses target/<profile>/.
// Symlink key subdirectories so both paths work.
function symlinkHostTarget() {
  if (TARGET !== hostTriple()) return
  const profileDir = path.join(REPO_ROOT, 'target', PROFILE)
  const tripleDir = path.join(REPO_ROOT, 'target', TARGET, PROFILE)

  // Symlink the whole profile dir if one side doesn't exist
  if (fs.existsSync(tripleDir) && !fs.existsSync(profileDir)) {
    fs.symlinkSync(tripleDir, profileDir)
    console.log(`Symlinked target/${PROFILE} -> target/${TARGET}/${PROFILE}`)
    return
  }
  if (fs.existsSync(profileDir) && !fs.existsSync(tripleDir)) {
    fs.mkdirSync(path.join(REPO_ROOT, 'target', TARGET), { recursive: true })
    fs.symlinkSync(profileDir, tripleDir)
    console.log(`Symlinked target/${TARGET}/${PROFILE} -> target/${PROFILE}`)
    return
  }

  // Both exist (stub build creates both). Symlink subdirs that only exist on one side.
  for (const sub of ['deps', '.fingerprint', 'build']) {
    const src = path.join(tripleDir, sub)
    const dst = path.join(profileDir, sub)
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      fs.symlinkSync(src, dst)
      console.log(
        `Symlinked target/${PROFILE}/${sub} -> target/${TARGET}/${PROFILE}/${sub}`
      )
    } else if (fs.existsSync(dst) && !fs.existsSync(src)) {
      fs.symlinkSync(dst, src)
      console.log(
        `Symlinked target/${TARGET}/${PROFILE}/${sub} -> target/${PROFILE}/${sub}`
      )
    }
  }
}

function touchSources() {
  console.log('Touching internal crate sources...')
  execSync(
    'find crates/ turbopack/crates/ -name "*.rs" -o -name "build.rs" | xargs touch',
    { cwd: REPO_ROOT, stdio: 'inherit' }
  )
}

function buildDepsFromStub() {
  const stubDir = path.join(REPO_ROOT, '.rust-deps-stub')
  const backupDir = path.join(REPO_ROOT, '.rust-deps-backup')
  const CRATE_DIRS = [
    'crates',
    'turbopack/crates',
    'scripts/send-trace-to-jaeger',
  ]

  try {
    execFileSync(
      'node',
      [path.join(__dirname, 'create-rust-deps-stub.js'), stubDir],
      { stdio: 'inherit' }
    )

    fs.mkdirSync(backupDir, { recursive: true })
    for (const dir of CRATE_DIRS) {
      const real = path.join(REPO_ROOT, dir)
      const backup = path.join(backupDir, dir)
      const stub = path.join(stubDir, dir)
      if (fs.existsSync(real) && fs.existsSync(stub)) {
        fs.mkdirSync(path.dirname(backup), { recursive: true })
        fs.renameSync(real, backup)
        fs.renameSync(stub, real)
      }
    }

    const cmd = [
      'cargo',
      'build',
      '-p',
      'next-napi-bindings',
      '--target',
      TARGET,
      '--profile',
      PROFILE,
      '--features',
      FEATURES,
    ].join(' ')
    execSync(cmd, { cwd: REPO_ROOT, stdio: 'inherit' })

    // Save deps tar for turbo to cache
    const dirs = targetDirs()
    if (dirs.length > 0) {
      fs.mkdirSync(path.dirname(depsTar), { recursive: true })
      tarCreate(depsTar, path.join(REPO_ROOT, 'target'), dirs)
    }
  } finally {
    for (const dir of CRATE_DIRS) {
      const real = path.join(REPO_ROOT, dir)
      const backup = path.join(backupDir, dir)
      if (fs.existsSync(backup)) {
        fs.rmSync(real, { recursive: true, force: true })
        fs.renameSync(backup, real)
      }
    }
    fs.rmSync(stubDir, { recursive: true, force: true })
    fs.rmSync(backupDir, { recursive: true, force: true })
  }
}

switch (mode) {
  case '--restore': {
    if (!fs.existsSync(fullTar)) {
      console.log('No full cache tar found, skipping restore')
      process.exit(0)
    }
    console.log(
      `Restoring full build cache (${UNIVERSE}/${TARGET}/${PROFILE})...`
    )
    tarExtract(fullTar, path.join(REPO_ROOT, 'target'))
    fs.unlinkSync(fullTar)
    const ghOutput = process.env.GITHUB_OUTPUT
    if (ghOutput) fs.appendFileSync(ghOutput, 'RUST_CACHE_HIT=1\n')
    console.log('Full build restored from cache')
    break
  }

  case '--save': {
    if (fs.existsSync(fullTar)) {
      console.log('Full cache tar already exists, skipping save')
      process.exit(0)
    }
    const dirs = targetDirs()
    if (dirs.length === 0) {
      console.log('No target dirs found, nothing to save')
      process.exit(0)
    }
    console.log(`Saving full build cache: ${dirs.join(', ')}`)
    fs.mkdirSync(path.dirname(fullTar), { recursive: true })
    tarCreate(fullTar, path.join(REPO_ROOT, 'target'), dirs)
    break
  }

  case '--restore-deps': {
    if (!fs.existsSync(depsTar)) {
      console.log('No deps cache tar found, skipping restore')
      process.exit(0)
    }
    console.log(`Restoring deps cache (${UNIVERSE}/${TARGET}/${PROFILE})...`)
    fs.mkdirSync(path.join(REPO_ROOT, 'target'), { recursive: true })
    tarExtract(depsTar, path.join(REPO_ROOT, 'target'))
    fs.unlinkSync(depsTar)
    touchSources()
    symlinkHostTarget()
    console.log('Deps restored')
    break
  }

  case '--build-deps': {
    if (fs.existsSync(depsTar)) {
      console.log('Deps tar already exists, skipping build')
      process.exit(0)
    }
    console.log(`Building external deps (${UNIVERSE}/${TARGET}/${PROFILE})...`)
    buildDepsFromStub()
    break
  }

  case '--precompile-deps': {
    // Combined mode for turbo task: restore if tar exists, build if not.
    let depsRestored = false
    if (fs.existsSync(depsTar)) {
      console.log(`Restoring deps cache (${UNIVERSE}/${TARGET}/${PROFILE})...`)
      fs.mkdirSync(path.join(REPO_ROOT, 'target'), { recursive: true })
      try {
        tarExtract(depsTar, path.join(REPO_ROOT, 'target'))
        touchSources()
        symlinkHostTarget()
        console.log('Deps restored from cache')
        depsRestored = true
      } catch (e) {
        console.warn(
          'Failed to restore deps tar (corrupt?), will rebuild:',
          e.message
        )
      }
      fs.unlinkSync(depsTar)
    }
    if (!depsRestored) {
      console.log(
        `Building external deps (${UNIVERSE}/${TARGET}/${PROFILE})...`
      )
      buildDepsFromStub()
      touchSources()
      symlinkHostTarget()
    }
    break
  }

  default:
    console.error(
      'Usage: rust-cache.js --restore | --save | --restore-deps | --build-deps | --precompile-deps'
    )
    process.exit(1)
}
