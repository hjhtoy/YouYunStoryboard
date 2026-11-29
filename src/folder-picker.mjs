import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { pickNativeFolder } from './native-folder-picker.mjs';

const exec = promisify(execFile);
const script = `
on run arguments
  set initialDirectory to item 1 of arguments
  set initialLocation to (POSIX file initialDirectory) as alias
  tell current application to activate
  try
    return POSIX path of (choose folder with prompt "选择包含 prompts 和 assets 的项目目录" default location initialLocation)
  on error number -128
    return ""
  end try
end run
`;

export async function pickFolder(initialDirectory) {
  if (process.platform !== 'darwin') throw new Error('请在输入框填入项目目录的完整路径');
  const directory = initialDirectory && await stat(initialDirectory).catch(() => null);
  const startDirectory = directory?.isDirectory() ? initialDirectory : homedir();
  try {
    const selected = await pickNativeFolder(startDirectory);
    if (selected !== null) return selected;
    const { stdout } = await exec('/usr/bin/osascript', [
      '-e', script, startDirectory,
    ]);
    return stdout.replace(/\r?\n$/, '');
  } catch {
    throw new Error('无法打开文件夹选择器，请输入项目目录的完整路径');
  }
}
