#!/usr/bin/env node
// Generates the Theia Code Desktop update manifest (`rune-update` schema: 1) for a GitHub
// Release tag. The release workflow builds the canonical `theia-desktop-*` artifacts, runs this
// script for each release channel (`stable`, `beta`, or `dev`), and uploads the result as
// `<channel>.json` on the rolling `desktop-update` pre-release. Installed clients fetch
// `https://github.com/TeamFlaxia/theia-code/releases/download/desktop-update/<channel>.json`.
//
// Usage:
//   node .github/release/desktop-update-manifest.mjs \
//     --tag <release-tag> --channel <stable|beta|dev> --version <version> \
//     --sequence <number> --dir <artifact-dir> --out <manifest.json> [--notes <text>]
//
// Zero dependencies (Node.js >= 18 or Bun). Deterministic 2-space JSON with a trailing newline.
//
// Missing canonical artifact files are skipped with a warning so a partial fixture can generate a
// manifest for the platforms it has; if no canonical artifacts exist the script fails non-zero.
// A platform whose files are missing simply has no target entry: the updater reports
// `FeedOutcome::NoTarget` on that platform, while platforms that are present keep working.
//
// Target keys mirror `rune-update`'s preferred/per-installation keys:
//   Linux x64:   linux-x64-zst / linux-x86_64-zst, linux-x64-appimage / linux-x86_64-appimage,
//                linux-x64-deb / linux-x86_64-deb, linux-x64-rpm / linux-x86_64-rpm
//   Linux arm64: linux-arm64-* / linux-aarch64-* variants
//   macOS x64:   macos-x64-zst (+ darwin-x86_64), macos-x64 (legacy zip), macos-x64-dmg
//   macOS arm64: macos-arm64-zst (+ darwin-aarch64), macos-arm64 (legacy zip), macos-arm64-dmg
//   Windows x64: windows-x64-zst, windows-x64 (+ windows-x86_64), windows-x64-setup,
//                windows-x86_64-setup
//   Windows arm64: windows-arm64-zst, windows-arm64 (+ windows-aarch64), windows-arm64-setup,
//                  windows-aarch64-setup
//
// Payload fields use `url`, `size` (non-zero bytes), and `sha256` (lowercase hex), matching
// `StaticJsonFeed::parse_target_payload_with`; payload format is inferred from the target key
// suffix and file extension by `infer_payload_format`.

import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";

const REPO = "TeamFlaxia/theia-code";
const RELEASE_DOWNLOAD_BASE = `https://github.com/${REPO}/releases/download`;
const CHANNELS = ["stable", "beta", "dev"];
const TAG_RE = /^v\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.-]+)?$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.-]+)?$/;

// Canonical release artifacts (owned by the packaging workflow) and the rune-update target keys
// each file serves. Aliases map to the same verified file bytes, so updaters using legacy target
// names or external-download slugs resolve the same HTTPS asset and SHA-256.
const ARTIFACTS = [
  {
    file: "theia-desktop-linux-x86_64.tar.zst",
    keys: ["linux-x64-zst", "linux-x86_64-zst"],
  },
  {
    file: "theia-desktop-linux-arm64.tar.zst",
    keys: ["linux-arm64-zst", "linux-aarch64-zst"],
  },
  {
    file: "theia-desktop-linux-x86_64.AppImage",
    keys: ["linux-x64-appimage", "linux-x86_64-appimage"],
  },
  {
    file: "theia-desktop-linux-arm64.AppImage",
    keys: ["linux-arm64-appimage", "linux-aarch64-appimage"],
  },
  {
    file: "theia-desktop-linux-amd64.deb",
    keys: ["linux-x64-deb", "linux-x86_64-deb"],
  },
  {
    file: "theia-desktop-linux-arm64.deb",
    keys: ["linux-arm64-deb", "linux-aarch64-deb"],
  },
  {
    file: "theia-desktop-linux-x86_64.rpm",
    keys: ["linux-x64-rpm", "linux-x86_64-rpm"],
  },
  {
    file: "theia-desktop-linux-arm64.rpm",
    keys: ["linux-arm64-rpm", "linux-aarch64-rpm"],
  },
  {
    file: "theia-desktop-macos-x64.tar.zst",
    keys: ["macos-x64-zst", "darwin-x86_64"],
  },
  {
    file: "theia-desktop-macos-x64.zip",
    keys: ["macos-x64"],
  },
  {
    file: "theia-desktop-macos-x64.dmg",
    keys: ["macos-x64-dmg"],
  },
  {
    file: "theia-desktop-macos-arm64.tar.zst",
    keys: ["macos-arm64-zst", "darwin-aarch64"],
  },
  {
    file: "theia-desktop-macos-arm64.zip",
    keys: ["macos-arm64"],
  },
  {
    file: "theia-desktop-macos-arm64.dmg",
    keys: ["macos-arm64-dmg"],
  },
  {
    file: "theia-desktop-windows-x64.tar.zst",
    keys: ["windows-x64-zst"],
  },
  {
    file: "theia-desktop-windows-x64.zip",
    keys: ["windows-x64", "windows-x86_64"],
  },
  {
    file: "theia-desktop-windows-x64-setup.exe",
    keys: ["windows-x64-setup", "windows-x86_64-setup"],
  },
  {
    file: "theia-desktop-windows-arm64.tar.zst",
    keys: ["windows-arm64-zst"],
  },
  {
    file: "theia-desktop-windows-arm64.zip",
    keys: ["windows-arm64", "windows-aarch64"],
  },
  {
    file: "theia-desktop-windows-arm64-setup.exe",
    keys: ["windows-arm64-setup", "windows-aarch64-setup"],
  },
];

const REQUIRED_OPTIONS = ["tag", "channel", "version", "sequence", "dir", "out"];
const ALLOWED_OPTIONS = new Set([...REQUIRED_OPTIONS, "notes"]);

function fail(message) {
  console.error(`desktop-update-manifest: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (!raw.startsWith("--")) fail(`unexpected argument: ${raw}`);
    const eq = raw.indexOf("=");
    const name = eq >= 0 ? raw.slice(2, eq) : raw.slice(2);
    if (!ALLOWED_OPTIONS.has(name)) fail(`unknown option: --${name}`);
    if (Object.hasOwn(args, name)) fail(`duplicate option: --${name}`);
    let value;
    if (eq >= 0) {
      value = raw.slice(eq + 1);
    } else {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) {
        fail(`missing value for --${name}`);
      }
      value = argv[++i];
    }
    args[name] = value;
  }
  for (const name of REQUIRED_OPTIONS) {
    if (!Object.hasOwn(args, name) || args[name] === "") {
      fail(`missing required option: --${name}`);
    }
  }
  return args;
}

function validateUniqueTargetKeys() {
  const seen = new Map();
  for (const artifact of ARTIFACTS) {
    for (const key of artifact.keys) {
      const previous = seen.get(key);
      if (previous) {
        fail(`internal error: target key ${key} maps to both ${previous} and ${artifact.file}`);
      }
      seen.set(key, artifact.file);
    }
  }
}

function hashFile(file, fileName) {
  let fd;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    fail(`could not read artifact ${fileName}: ${error.message}`);
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) fail(`artifact is not a regular file: ${fileName}`);
    if (info.size <= 0) {
      fail(`artifact is empty (rune-update requires a non-zero size): ${fileName}`);
    }
    if (!Number.isSafeInteger(info.size)) fail(`artifact size is out of range: ${fileName}`);
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let size = 0;
    while (true) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
      size += read;
    }
    if (size !== info.size) {
      fail(`artifact changed while hashing: ${fileName}`);
    }
    return { size, sha256: hash.digest("hex") };
  } finally {
    closeSync(fd);
  }
}

function collectTargets(dir, tag) {
  const encodedTag = encodeURIComponent(tag);
  const included = [];
  const missing = [];
  const artifacts = new Map();

  for (const artifact of ARTIFACTS) {
    const file = join(dir, artifact.file);
    let info;
    try {
      info = lstatSync(file);
    } catch (error) {
      if (error.code === "ENOENT") {
        missing.push(artifact.file);
        continue;
      }
      fail(`could not inspect artifact ${artifact.file}: ${error.message}`);
    }
    if (info.isSymbolicLink()) {
      fail(`refusing symlink artifact file: ${artifact.file}`);
    }
    if (!info.isFile()) {
      fail(`artifact is not a regular file: ${artifact.file}`);
    }
    if (info.size <= 0) {
      fail(`artifact is empty (rune-update requires a non-zero size): ${artifact.file}`);
    }
    const digest = hashFile(file, artifact.file);
    const url = `${RELEASE_DOWNLOAD_BASE}/${encodedTag}/${encodeURIComponent(artifact.file)}`;
    const payload = { url, size: digest.size, sha256: digest.sha256 };
    for (const key of artifact.keys) {
      included.push({ key, artifact: artifact.file, payload });
    }
    artifacts.set(artifact.file, { keys: artifact.keys, payload });
  }

  return { included, missing, artifacts };
}

function writeManifest(out, manifest) {
  const outPath = resolve(out);
  let existing = null;
  try {
    existing = lstatSync(outPath);
  } catch (error) {
    if (error.code !== "ENOENT") fail(`could not inspect output path ${out}: ${error.message}`);
  }
  if (existing) {
    if (existing.isSymbolicLink()) fail(`refusing to write manifest through symlink: ${out}`);
    if (existing.isDirectory()) fail(`output path is a directory: ${out}`);
    if (!existing.isFile()) fail(`output path is not a regular file: ${out}`);
  }
  try {
    mkdirSync(dirname(outPath), { recursive: true });
  } catch (error) {
    fail(`could not create output directory for ${out}: ${error.message}`);
  }
  const body = `${JSON.stringify(manifest, null, 2)}\n`;
  try {
    writeFileSync(outPath, body, { encoding: "utf8", flag: "w" });
  } catch (error) {
    fail(`could not write manifest ${out}: ${error.message}`);
  }
  return outPath;
}

function main() {
  validateUniqueTargetKeys();
  const args = parseArgs(process.argv.slice(2));

  if (!TAG_RE.test(args.tag)) {
    fail(`invalid release tag '${args.tag}' (expected vMAJOR.MINOR.PATCH[-prerelease])`);
  }
  if (!CHANNELS.includes(args.channel)) {
    fail(`invalid channel '${args.channel}' (expected one of: ${CHANNELS.join(", ")})`);
  }
  if (!VERSION_RE.test(args.version)) {
    fail(`invalid version '${args.version}' (expected MAJOR.MINOR.PATCH[-prerelease])`);
  }
  if (!/^\d+$/.test(args.sequence)) {
    fail(`invalid sequence '${args.sequence}' (expected a non-negative integer)`);
  }
  const sequence = Number(args.sequence);
  if (!Number.isSafeInteger(sequence)) {
    fail(`invalid sequence '${args.sequence}' (out of safe integer range)`);
  }

  let dirInfo;
  try {
    dirInfo = statSync(args.dir);
  } catch (error) {
    fail(`artifact directory does not exist or is unreadable: ${args.dir} (${error.message})`);
  }
  if (!dirInfo.isDirectory()) {
    fail(`artifact path is not a directory: ${args.dir}`);
  }
  const dir = resolve(args.dir);
  const outResolved = resolve(args.out);
  if (ARTIFACTS.some((artifact) => join(dir, artifact.file) === outResolved)) {
    fail(`refusing to overwrite a canonical artifact with the manifest: ${args.out}`);
  }

  const { included, missing, artifacts } = collectTargets(dir, args.tag);
  for (const file of missing) {
    console.error(`desktop-update-manifest: warning: skipping missing artifact ${file}`);
  }
  if (included.length === 0) {
    fail(`no canonical theia-desktop artifacts found in ${dir}`);
  }

  const sorted = included.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const targets = Object.fromEntries(sorted.map(({ key, payload }) => [key, payload]));

  const manifest = {
    schema: 1,
    app: "theia-code",
    artifact: "desktop",
    channel: args.channel,
    sequence,
    release: {
      version: args.version,
      rollout_percent: 100,
      required: false,
      ...(Object.hasOwn(args, "notes") ? { notes: args.notes } : {}),
      targets,
    },
  };

  const outPath = writeManifest(args.out, manifest);
  console.log(
    `desktop-update-manifest: wrote ${outPath} (${args.channel}, ${args.version}, sequence ${sequence})`,
  );
  for (const [file, { keys, payload }] of [...artifacts.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    console.log(
      `  ${file}: ${payload.size} bytes sha256 ${payload.sha256} -> ${keys.join(", ")}`,
    );
  }
}

main();
