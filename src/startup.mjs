import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const headers = { 'X-H3-Workbench': '1' };

export async function findProjectsDirectory(workbenchDirectory) {
  for (let folder = path.dirname(workbenchDirectory); ; folder = path.dirname(folder)) {
    const candidate = path.join(folder, '项目');
    const info = await stat(candidate).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (info?.isDirectory()) return candidate;
    if (path.dirname(folder) === folder) return undefined;
  }
}

function fetchLocal(origin, route) {
  return fetch(new URL(route, origin), {
    headers, redirect: 'error', signal: AbortSignal.timeout(2000),
  });
}

async function readJson(origin, route) {
  try {
    const response = await fetchLocal(origin, route);
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

function isWorkbench(state) {
  return state?.submitInterval?.defaultSeconds > 0 &&
    Object.hasOwn(state, 'project') && Object.hasOwn(state, 'batch') &&
    Object.hasOwn(state, 'operation');
}

async function hasPage(origin) {
  try {
    const pages = await Promise.all(['/', '/app.js', '/style.css'].map(async route => {
      const response = await fetchLocal(origin, route);
      return response.ok ? await response.text() : '';
    }));
    return pages[0].includes('<title>H3 分镜工作台</title>') && pages[1].length > 0 && pages[2].length > 0;
  } catch {
    return false;
  }
}

async function workbenchPid(origin, runtime) {
  const { port } = new URL(origin);
  const { stdout } = await exec('/usr/sbin/lsof', ['-nP', '-t', `-iTCP@127.0.0.1:${port}`, '-sTCP:LISTEN']);
  const listeners = [...new Set(stdout.trim().split(/\s+/))];
  if (listeners.length !== 1 || !/^\d+$/.test(listeners[0])) {
    throw new Error(`无法确认端口 ${port} 上的旧工作台进程`);
  }
  const pid = Number(listeners[0]);
  const { stdout: command } = await exec('/bin/ps', ['-p', String(pid), '-o', 'command=']);
  if ((runtime && runtime.pid !== pid) || !/(?:^|[\/\s])node\s+.*?src\/server\.mjs(?:\s|$)/.test(command.trim())) {
    throw new Error(`端口 ${port} 已被另一个程序占用`);
  }
  return pid;
}

export async function reuseWorkbench(origin, assetsDirectory) {
  const state = await readJson(origin, '/api/state');
  if (!isWorkbench(state)) return { reused: false };

  const runtime = await readJson(origin, '/api/runtime');
  if (runtime?.assetsDirectory === assetsDirectory && await hasPage(origin)) return { reused: true };

  const pid = await workbenchPid(origin, runtime);
  const latest = await readJson(origin, '/api/state');
  if (!isWorkbench(latest)) throw new Error('旧工作台状态已变化，请重新启动');
  if (latest.operation || latest.batch?.phase === 'running') {
    throw new Error('旧工作台正在处理批次，请等当前操作结束后再启动');
  }

  process.kill(pid, 'SIGTERM');
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return { reused: false, projectRoot: latest.project?.root };
      throw error;
    }
    await wait(100);
  }
  throw new Error('旧工作台尚未退出，请稍后重新启动');
}
