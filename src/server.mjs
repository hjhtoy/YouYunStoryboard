import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Batches } from './batches.mjs';
import { Studio } from './studio.mjs';
import { findProjectsDirectory, reuseWorkbench } from './startup.mjs';

const exec = promisify(execFile);
const host = '127.0.0.1';
const port = Number(process.env.H3_WORKBENCH_PORT || 3418);
const origin = `http://${host}:${port}`;
const dataRoot = process.env.H3_WORKBENCH_DATA || path.join(homedir(), 'Library', 'Application Support', 'H3 Batch Workbench');
const publicRoot = fileURLToPath(new URL('../public/', import.meta.url));
const studio = new Studio(dataRoot);
const workbenchDirectory = fileURLToPath(new URL('../', import.meta.url));
const batches = new Batches(studio, dataRoot, await findProjectsDirectory(workbenchDirectory));
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/favicon.ico', ['favicon.ico', 'image/x-icon']],
]);

async function pickFolder() {
  if (process.platform !== 'darwin') throw new Error('请在输入框填入项目目录的完整路径');
  try {
    const { stdout } = await exec('osascript', [
      '-e', 'tell current application to activate',
      '-e', 'POSIX path of (choose folder with prompt "选择包含 prompts 和 assets 的项目目录")',
    ]);
    return stdout.trim();
  } catch (error) {
    if (String(error.stderr).includes('(-128)')) return '';
    throw new Error('无法打开文件夹选择器，请输入项目目录的完整路径');
  }
}

async function body(request) {
  let input = '';
  request.setEncoding('utf8');
  for await (const chunk of request) {
    input += chunk;
    if (input.length > 200000) throw new Error('请求过大');
  }
  return JSON.parse(input || '{}');
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

const actions = {
  '/api/open': () => batches.exclusive('打开优云 Chrome', () => {
    if (batches.batch?.phase === 'running') throw new Error('批次正在提交，优云窗口已打开');
    return studio.open();
  }),
  '/api/folder': () => batches.exclusive('选择项目目录', pickFolder),
  '/api/project': data => batches.selectProject(data.root),
  '/api/prepare': data => batches.prepare(data.filenames, data.automatic === true, data.submitIntervalSeconds),
  '/api/confirm': data => batches.launch(data.id),
  '/api/resume': data => batches.launch(data.id, true),
  '/api/reset': data => batches.reset(data.id),
  '/api/resolve': data => batches.resolve(data.id, data.filename, data.alreadySubmitted === true),
};

const server = createServer(async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  if (request.headers.host !== `${host}:${port}`) return json(response, 403, { error: '请通过本机地址访问' });
  const url = new URL(request.url, origin);
  try {
    if (request.method === 'GET' && staticFiles.has(url.pathname)) {
      const [filename, contentType] = staticFiles.get(url.pathname);
      const content = await readFile(path.join(publicRoot, filename)).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!content?.length) return json(response, 503, { error: '工作台页面资源无法读取，请从当前工具目录重新启动' });
      response.writeHead(200, { 'Content-Type': contentType });
      return response.end(content);
    }

    if (request.headers['x-h3-workbench'] !== '1' ||
      (request.method !== 'GET' && request.headers.origin !== origin)) {
      return json(response, 403, { error: '请从本地工作台操作' });
    }
    if (request.method === 'GET' && url.pathname === '/api/state') {
      return json(response, 200, { ...batches.state(), connection: await studio.connection() });
    }
    if (request.method === 'GET' && url.pathname === '/api/runtime') {
      return json(response, 200, { pid: process.pid, assetsDirectory: publicRoot });
    }
    if (request.method === 'GET' && url.pathname === '/api/history') {
      return json(response, 200, { projects: await batches.history() });
    }
    const action = actions[url.pathname];
    if (request.method === 'POST' && Object.hasOwn(actions, url.pathname)) {
      if (!String(request.headers['content-type']).startsWith('application/json')) {
        return json(response, 415, { error: '请求格式有误' });
      }
      const result = await action(await body(request));
      return json(response, 200, { result, ...batches.state() });
    }
    json(response, 404, { error: '找不到该页面' });
  } catch (error) {
    if (response.headersSent) return response.end();
    const message = error.message.split('\n')[0];
    json(response, 400, { error: message });
  }
});

const openBrowser = process.argv.includes('--open');

async function start() {
  if (openBrowser) {
    const existing = await reuseWorkbench(origin, publicRoot);
    if (existing.reused) {
      await exec('open', [origin]);
      return;
    }
    if (existing.projectRoot) {
      await batches.selectProject(existing.projectRoot).catch(error => {
        console.error('无法恢复上次项目', error.message);
      });
    }
  }

  server.on('error', error => {
    console.error('无法启动 H3 分镜工作台', error.message);
    process.exitCode = 1;
  });
  server.listen(port, host, () => {
    console.log('H3 分镜工作台  ' + origin);
    if (openBrowser) void exec('open', [origin]).catch(error => console.error('无法打开浏览器', error.message));
  });
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      server.close();
      void studio.close().catch(() => {});
    });
  }
}

await start().catch(error => {
  console.error('无法启动 H3 分镜工作台', error.message);
  process.exitCode = 1;
});
