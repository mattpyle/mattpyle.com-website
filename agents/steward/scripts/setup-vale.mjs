#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const VALE_VERSION = '3.15.1';

const ASSETS = {
  'win32-x64': {
    file: `vale_${VALE_VERSION}_Windows_64-bit.zip`,
    sha256: '3395fca0ddfb10a9b6caa28e091d5df709b1d6b6579afb7dece852cad89b94f3',
  },
  'linux-x64': {
    file: `vale_${VALE_VERSION}_Linux_64-bit.tar.gz`,
    sha256: 'c024d9c157874fb043d4f24a055d60050d1bb18755251f590593eed5bace1857',
  },
  'linux-arm64': {
    file: `vale_${VALE_VERSION}_Linux_arm64.tar.gz`,
    sha256: '281a419e140da11a408935356bab7a4ef770fed047a9d7bd1765c76acd647d01',
  },
  'darwin-x64': {
    file: `vale_${VALE_VERSION}_macOS_64-bit.tar.gz`,
    sha256: '9268383c9e244332c4483cb359e52bd4cb030542873e2cafc48e3bbfff6a989a',
  },
  'darwin-arm64': {
    file: `vale_${VALE_VERSION}_macOS_arm64.tar.gz`,
    sha256: '968c6d8bf2052bc97aa24274234cc466dbcc249b55ace33dd382c2cdfa93b08c',
  },
};

const STEWARD_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_DIR = path.join(STEWARD_DIR, 'bin');

export function valeBinaryPath() {
  return path.join(BIN_DIR, process.platform === 'win32' ? 'vale.exe' : 'vale');
}

function assetForCurrentPlatform() {
  const key = `${process.platform}-${process.arch}`;
  const asset = ASSETS[key];
  if (!asset) {
    throw new Error(
      `No pinned Vale asset for ${key}. Known platforms: ${Object.keys(ASSETS).join(', ')}. ` +
        `Add the asset + checksum from the v${VALE_VERSION} release if this platform needs support.`,
    );
  }
  return asset;
}

async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`GET ${url} → ${res.status} ${res.statusText}`);
  await pipeline(res.body, createWriteStream(dest));
}

async function sha256File(file) {
  const hash = createHash('sha256');
  hash.update(await fs.readFile(file));
  return hash.digest('hex');
}

async function extract(archive, destDir) {
  if (archive.endsWith('.zip')) {
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${destDir}' -Force`,
      ],
      { windowsHide: true },
    );
  } else {
    await execFileAsync('tar', ['-xzf', archive, '-C', destDir], { windowsHide: true });
  }
}

async function main() {
  const asset = assetForCurrentPlatform();
  const url = `https://github.com/vale-cli/vale/releases/download/v${VALE_VERSION}/${asset.file}`;

  await fs.mkdir(BIN_DIR, { recursive: true });
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-vale-'));
  const archive = path.join(tmpDir, asset.file);

  try {
    console.log(`  downloading ${asset.file} …`);
    await download(url, archive);

    const actual = await sha256File(archive);
    if (actual !== asset.sha256) {
      throw new Error(
        `Checksum mismatch for ${asset.file}.\n  expected ${asset.sha256}\n  actual   ${actual}\n` +
          `Refusing to install. Either the release was re-cut or the download was tampered with.`,
      );
    }
    console.log(`  checksum ok (${actual.slice(0, 16)}…)`);

    await extract(archive, tmpDir);

    const binName = process.platform === 'win32' ? 'vale.exe' : 'vale';
    const extracted = path.join(tmpDir, binName);
    await fs.copyFile(extracted, valeBinaryPath());
    if (process.platform !== 'win32') await fs.chmod(valeBinaryPath(), 0o755);

    const { stdout } = await execFileAsync(valeBinaryPath(), ['--version'], { windowsHide: true });
    console.log(`  installed → ${valeBinaryPath()}`);
    console.log(`  ${stdout.trim()}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`\n  setup:vale failed — ${err.message}\n`);
  process.exit(1);
});
