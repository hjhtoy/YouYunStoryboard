import path from 'node:path';
import { normalized } from './projects.mjs';

const listFoldersAction = 'DescribeMiniMaxH3AssetFolders';
const listMediaAction = 'DescribeMiniMaxH3Media';
const convertedExtensions = new Map(Object.entries({
  '.png': '.png', '.webp': '.webp', '.jpg': '.jpg', '.jpeg': '.jpg', '.heic': '.jpg', '.heif': '.jpg',
  '.mp4': '.mp4', '.mov': '.mp4', '.m4v': '.mp4', '.mkv': '.mp4', '.avi': '.mp4',
}));

function waitForAction(page, action, matches = () => true) {
  return page.waitForResponse(response => {
    const url = new URL(response.url());
    const request = response.request();
    return request.method() === 'POST' && url.hostname.endsWith('.compshare.cn') &&
      url.searchParams.get('Action') === action && matches(request.postDataJSON() ?? {});
  }, { timeout: 30000 });
}

async function responseData(response, fallback) {
  const data = await response.json().catch(() => null);
  if (!response.ok() || !data || Number(data.RetCode)) throw new Error(data?.Message || fallback);
  return data;
}

function uploadAlias(asset) {
  const extension = convertedExtensions.get(path.extname(asset.name).toLowerCase());
  if (!extension) return null;
  const name = path.parse(asset.name).name.slice(0, 100) + extension;
  return name === asset.name ? null : name;
}

function matchAssets(assets, names) {
  const available = new Set(names);
  const owners = new Map();
  for (const asset of assets) {
    for (const name of [asset.name, uploadAlias(asset)].filter(Boolean)) {
      owners.set(name, (owners.get(name) ?? 0) + 1);
    }
  }
  return assets.map(asset => {
    const alias = uploadAlias(asset);
    const uniqueAlias = alias && owners.get(alias) === 1;
    const remote = available.has(asset.name) ? asset.name : uniqueAlias && available.has(alias) ? alias : null;
    return { asset, remote, conflict: !remote && alias && !uniqueAlias };
  });
}

function folderButton(page, navigation, title) {
  return navigation.getByRole('button').filter({ has: page.getByText(title, { exact: true }) });
}

async function activate(tab) {
  if ((await tab.getAttribute('aria-selected')) !== 'true') await tab.click();
}

async function selectFolder(page, panel, navigation, folder) {
  await activate(panel.getByRole('tab', { name: /^媒体库/ }));
  await activate(panel.getByRole('tab', { name: /^全部类型/ }));
  await activate(panel.getByRole('tab', { name: /^本地上传/ }));

  const button = folderButton(page, navigation, folder.Name);
  await button.waitFor({ state: 'visible', timeout: 15000 });
  if (await button.getAttribute('aria-current') === 'page') {
    await folderButton(page, navigation, '主目录').click();
  }

  const load = offset => waitForAction(page, listMediaAction, data => data.FolderId === folder.FolderId &&
    data.Origin === 'local_upload' && !data.FileKinds?.length && !data.Keyword && Number(data.Offset ?? 0) === offset);
  const [first] = await Promise.all([load(0), button.click()]);
  const names = [];
  let response = first;
  while (true) {
    const { Media, TotalCount } = await responseData(response, '无法读取优云素材列表');
    if (!Array.isArray(Media) || !Number.isInteger(TotalCount) ||
      Media.some(item => typeof item.Asset?.FileName !== 'string')) {
      throw new Error('优云素材列表回执不完整，请重试');
    }
    names.push(...Media.map(item => normalized(item.Asset.FileName)));
    if (names.length >= TotalCount) return names;
    if (!Media.length) throw new Error('优云素材列表未加载完整，请重试');
    const next = panel.locator('.asset-more').getByRole('button', { name: /^再加载/ });
    [response] = await Promise.all([load(names.length), next.click({ timeout: 15000 })]);
  }
}

async function createFolder(page, navigation, name) {
  await navigation.getByRole('button', { name: '新建文件夹', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新建文件夹', exact: true });
  const input = dialog.getByRole('textbox', { name: '文件夹名称', exact: true });
  const max = Number(await input.getAttribute('maxlength'));
  if (max > 0 && name.length > max) throw new Error(`优云文件夹名称最多 ${max} 个字符，请缩短本地项目目录名称`);
  await input.fill(name);
  const [response] = await Promise.all([
    waitForAction(page, 'CreateMiniMaxH3AssetFolder', data => data.FolderName === name),
    dialog.getByRole('button', { name: '创建', exact: true }).click(),
  ]);
  const { Folder } = await responseData(response, '优云未确认创建项目文件夹');
  if (!Folder?.FolderId || normalized(Folder.Name ?? '') !== name) {
    throw new Error('优云创建的文件夹与项目名称不一致');
  }
  await dialog.waitFor({ state: 'hidden' });
  return Folder;
}

async function uploadAssets(page, navigation, assets, failures, onProgress) {
  const button = navigation.locator('.asset-folder-nav__upload');
  await page.bringToFront();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 10000 }),
    button.click(),
  ]);
  const accept = (await chooser.element().getAttribute('accept') ?? '').toLowerCase().split(',').map(value => value.trim());
  const supported = assets.filter(asset => {
    if (!accept.some(Boolean) || accept.includes(path.extname(asset.path).toLowerCase())) return true;
    failures.set(asset.name, '优云不支持此文件格式');
    return false;
  });
  onProgress(`正在同步优云素材 · 上传 ${supported.length} 个文件`);
  await chooser.setFiles(supported.map(asset => asset.path));
  if (!supported.length) return;

  await button.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await navigation.getByRole('button', { name: /^上传中/ }).waitFor({
    state: 'hidden', timeout: Math.max(120000, 45000 * supported.length),
  }).catch(() => { throw new Error('等待优云上传素材超时，请检查专用 Chrome 后重新匹配'); });
  const error = page.getByText(/(?:个素材上传失败|不是支持的素材格式|空间已满，请|处理视频时请保持当前页面打开|宽高比须在|宽高均须在|无法解码|无法读取图片尺寸)/)
    .filter({ visible: true }).last();
  return await error.isVisible() ? (await error.innerText()).trim() : '';
}

export async function syncProjectAssets(creator, url, project, onProgress) {
  const { name, assets } = project;
  if (name === '主目录') throw new Error('项目名「主目录」与优云素材库根目录冲突，请使用其他项目名');
  if (new Set(assets.map(asset => asset.name)).size !== assets.length) {
    throw new Error('本地 assets 中有同名素材，请更名后重试');
  }

  const page = await creator.context().newPage();
  try {
    onProgress('正在同步优云素材 · 检查项目文件夹');
    const [response] = await Promise.all([
      waitForAction(page, listFoldersAction),
      page.goto(url + '#assets', { waitUntil: 'domcontentloaded', timeout: 30000 }),
    ]).catch(error => {
      if (new URL(page.url()).hostname === 'passport.compshare.cn') throw new Error('请在专用 Chrome 登录优云后重试');
      throw new Error('无法打开优云素材库或读取文件夹列表', { cause: error });
    });
    const { Folders } = await responseData(response, '无法读取优云文件夹列表');
    if (!Array.isArray(Folders)) throw new Error('优云未返回完整的素材文件夹列表');
    const matches = Folders.filter(folder => normalized(folder.Name ?? '') === name);
    if (matches.length > 1) throw new Error(`优云素材库有多个「${name}」文件夹，请先区分名称`);

    const panel = page.locator('.assets-page');
    await panel.getByRole('tab', { name: /^媒体库/ }).waitFor({ state: 'visible' });
    await activate(panel.getByRole('tab', { name: /^媒体库/ }));
    const navigation = panel.getByRole('navigation', { name: '媒体文件夹', exact: true });
    let folder = matches[0];
    const created = !folder;
    if (created) {
      onProgress(`正在同步优云素材 · 创建「${name}」`);
      folder = await createFolder(page, navigation, name);
    }

    let names = await selectFolder(page, panel, navigation, folder);
    const initial = matchAssets(assets, names);
    const failures = new Map();
    for (const { asset, conflict } of initial) {
      if (conflict) failures.set(asset.name, '优云可能转换为另一个本地素材的同名文件，请更名后重试');
    }
    const missing = initial.filter(entry => !entry.remote && !entry.conflict).map(entry => entry.asset);
    let uploadError;
    if (missing.length) {
      uploadError = await uploadAssets(page, navigation, missing, failures, onProgress);
      onProgress('正在同步优云素材 · 核对入库结果');
      names = await selectFolder(page, panel, navigation, folder);
    }
    const final = matchAssets(assets, names);
    const aliases = Object.fromEntries(final.filter(({ asset, remote }) => remote && remote !== asset.name)
      .map(({ asset, remote }) => [asset.name, remote]));
    const uploaded = final.filter(({ remote }, index) => remote && !initial[index].remote).length;
    return {
      created, uploaded, aliases,
      failures: final.filter(entry => !entry.remote).map(({ asset }) => ({
        name: asset.name,
        reason: failures.get(asset.name) || '上传后未核对到同名素材',
      })),
      uploadError,
    };
  } finally {
    await page.close().catch(() => {});
    if (!creator.isClosed()) await creator.bringToFront().catch(() => {});
  }
}
