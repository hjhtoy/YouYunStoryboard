import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
let starting;
let processHandle;
let closing = false;

async function startNativePicker(initialDirectory) {
  // Avoid invoking the compiler shim if Command Line Tools aren't configured.
  await exec('/usr/bin/xcode-select', ['-p'], { timeout: 3000 });
  const temporary = await mkdtemp(path.join(tmpdir(), 'h3-folder-panel-'));
  const app = path.join(temporary, '分镜工作台.app');
  const executable = path.join(app, 'Contents', 'MacOS', 'folder-panel');
  const cleanup = () => rm(temporary, { recursive: true, force: true }).catch(() => {});
  try {
    await mkdir(path.dirname(executable), { recursive: true });
    await writeFile(path.join(app, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>local.h3-workbench.folder-panel.${randomUUID()}</string>
  <key>CFBundleExecutable</key><string>folder-panel</string>
  <key>CFBundleName</key><string>分镜工作台</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSUIElement</key><true/>
</dict></plist>`);
    await exec('/usr/bin/clang', [
      '-fobjc-arc', '-framework', 'AppKit',
      fileURLToPath(new URL('./folder-panel.m', import.meta.url)), '-o', executable,
    ], { timeout: 12000 });
    if (closing) {
      await cleanup();
      return null;
    }
    const child = spawn(executable, [initialDirectory], { stdio: ['pipe', 'pipe', 'ignore'] });
    processHandle = child;
    const stream = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const lines = stream[Symbol.asyncIterator]();
    child.once('error', () => stream.close());
    child.stdin.on('error', () => child.kill());
    child.once('close', () => {
      if (processHandle === child) processHandle = null;
      void cleanup();
    });
    const timeout = new AbortController();
    try {
      const ready = await Promise.race([
        lines.next(),
        delay(10000, null, { signal: timeout.signal, ref: false }),
      ]);
      if (ready?.value !== 'true') throw new Error('目录选择器未就绪');
      return { app, child, lines };
    } finally {
      timeout.abort();
    }
  } catch (error) {
    processHandle?.kill();
    await cleanup();
    throw error;
  }
}

export function warmNativeFolderPicker(initialDirectory = homedir()) {
  if (closing || process.platform !== 'darwin') return Promise.resolve(null);
  starting ??= startNativePicker(initialDirectory).catch(() => null);
  return starting;
}

export async function pickNativeFolder(directory) {
  const helper = await warmNativeFolderPicker(directory);
  if (closing) return '';
  if (!helper || processHandle !== helper.child) return null;
  try {
    helper.child.stdin.write(JSON.stringify(directory) + '\n');
    await exec('/usr/bin/open', ['-a', helper.app], { timeout: 5000 });
    const reply = await helper.lines.next();
    const selected = reply.done ? null : JSON.parse(reply.value);
    return closing ? '' : typeof selected === 'string' ? selected : null;
  } catch {
    helper.child.kill();
    return closing ? '' : null;
  }
}

export function closeNativeFolderPicker() {
  closing = true;
  processHandle?.kill();
}
