import { createHash } from 'node:crypto';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

export const referenceKinds = { picture: '图片', video: '视频', audio: '音频' };
const limits = { picture: 9, video: 3, audio: 3 };
const extensions = new Map(Object.entries({
  picture: 'png jpg jpeg webp gif bmp heic heif avif',
  video: 'mp4 mov webm m4v avi mkv',
  audio: 'mp3 wav m4a aac ogg opus flac',
}).flatMap(([kind, list]) => list.split(' ').map(ext => [ext, kind])));
const extensionPattern = [...extensions.keys()].join('|');
const filenameAtEnd = new RegExp(
  `([\\p{L}\\p{M}\\p{N}_().（）.-]+\\.(?:${extensionPattern}))$`, 'iu',
);
const connector = /[ \t]*(?:[,，][ \t]*见|见|\bas)?[ \t]*$/iu;

export const normalized = value => value.normalize('NFC');
export const digest = value => createHash('sha256').update(value).digest('hex');
export const mediaKind = name => extensions.get(path.extname(name).slice(1).toLowerCase());

export function parseShot(filename, source, localFiles) {
  const issues = new Set();
  const durationMatch = path.parse(filename).name.match(/_(\d+)\s*(?:s|秒)?$/i);
  const seconds = durationMatch ? Number(durationMatch[1]) : null;
  if (!seconds || seconds < 4 || seconds > 30) {
    issues.add('文件名末尾需要有效的 4–30 秒时长，例如 _12s.txt');
  }

  const prompt = normalized(source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'))
    .replace(/<\s*(Subject\s+\d+)\s*>/gi, '$1')
    .trim();
  if (!prompt) issues.add('提示词为空');
  const tags = [...prompt.matchAll(/\\?<\s*(Picture|Video|Audio)\s+(\d+)\s*>(?:\\(?=[ \t]*(?:\n|$)))?/gi)];
  const bindings = new Map();
  const declarations = new Map();
  for (const tag of tags) {
    const kind = tag[1].toLowerCase();
    const number = Number(tag[2]);
    const key = kind + number;
    const lineStart = tag.index === 0 ? 0 : prompt.lastIndexOf('\n', tag.index - 1) + 1;
    const before = prompt.slice(lineStart, tag.index).replace(connector, '');
    const name = localFiles.find(candidate => {
      if (!before.endsWith(candidate)) return false;
      const prefix = before.slice(0, -candidate.length);
      return !prefix || !/[\p{L}\p{M}\p{N}_.-]$/u.test(prefix);
    }) ?? before.match(filenameAtEnd)?.[1];
    if (!name) continue;
    declarations.set(tag.index, lineStart + before.length - name.length);
    if (!localFiles.includes(name)) issues.add(`本地 assets 缺少 ${name}`);
    if (!number || mediaKind(name) !== kind) {
      issues.add(`${tag[0]} 的类型或编号与 ${name} 不符`);
    }
    if (bindings.has(key) && bindings.get(key).name !== name) {
      issues.add(`${tag[0]} 对应多个文件`);
    } else {
      bindings.set(key, { name, kind });
    }
  }

  const parts = [];
  const refs = new Map();
  let previous = 0;
  for (const tag of tags) {
    const ref = bindings.get(tag[1].toLowerCase() + Number(tag[2]));
    if (!ref) {
      issues.add(`找不到 ${tag[0]} 对应的文件名`);
      continue;
    }
    const start = declarations.get(tag.index) ?? tag.index;
    parts.push({ text: prompt.slice(previous, start) }, { ref });
    refs.set(ref.name, ref);
    previous = tag.index + tag[0].length;
  }
  parts.push({ text: prompt.slice(previous) });
  if (refs.size > 12) issues.add('全能参考每条最多选择 12 份素材');
  for (const [kind, limit] of Object.entries(limits)) {
    if ([...refs.values()].filter(ref => ref.kind === kind).length > limit) {
      issues.add(`${referenceKinds[kind]}参考每条最多 ${limit} 份`);
    }
  }
  const mentionLabels = { picture: 'Picture', video: 'Video', audio: 'Audio' };
  const outbound = parts.map(part => part.text ?? `<${mentionLabels[part.ref.kind]} 1>`).join('');
  if (Array.from(outbound).length > 10000) issues.add('提示词超出网页 10,000 字符上限');

  const stem = path.parse(filename).name;
  const id = stem.match(/^([a-z]+\d+[a-z]*)(?:_|$)/i)?.[1] ?? '';
  return {
    filename, id, title: stem.replace(/^([a-z]+\d+[a-z]*)_/i, '').replace(/_\d+\s*(?:s|秒)?$/i, ''),
    seconds, refs: [...refs.values()], parts, issues: [...issues], fingerprint: digest(source),
  };
}

async function filesIn(folder, predicate) {
  const entries = await readdir(folder, { withFileTypes: true });
  return entries.filter(entry => entry.isFile() && predicate(entry.name)).map(entry => entry.name);
}

export async function readProject(rawPath) {
  if (typeof rawPath !== 'string' || !path.isAbsolute(rawPath.trim())) {
    throw new Error('请选择项目目录，或输入完整的本地路径');
  }
  const root = await realpath(rawPath.trim()).catch(() => { throw new Error('找不到该项目目录'); });
  const prompts = path.join(root, 'prompts');
  const assets = path.join(root, 'assets');
  for (const folder of [prompts, assets]) {
    if (!(await stat(folder).catch(() => null))?.isDirectory()) {
      throw new Error(`项目中缺少 ${path.basename(folder)} 目录`);
    }
  }
  const names = await filesIn(prompts, name => !name.startsWith('.') && /\.txt$/i.test(name));
  names.sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));
  const assetFiles = (await filesIn(assets, name => !name.startsWith('.') && !!mediaKind(name)))
    .map(filename => ({ name: normalized(filename), path: path.join(assets, filename), kind: mediaKind(filename) }));
  const localFiles = assetFiles.map(asset => asset.name).sort((a, b) => b.length - a.length);
  const shots = [];
  for (const name of names) {
    const source = await readFile(path.join(prompts, name), 'utf8');
    shots.push(parseShot(name, source, localFiles));
  }
  return { root, name: normalized(path.basename(root)), shots, assets: assetFiles };
}
