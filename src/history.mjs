import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { digest, normalized } from './projects.mjs';

const digestFilename = /^[a-f0-9]{64}\.json$/;
const digestDirectory = /^[a-f0-9]{64}$/;
const batchDate = batch => batch.confirmedAt ?? batch.recordedAt ?? 0;
const newestFirst = (a, b) => batchDate(b) - batchDate(a) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0);

async function readEntries(folder) {
  return readdir(folder, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

async function readJson(filename) {
  return JSON.parse(await readFile(filename, 'utf8'));
}

export function recoverBatch(batch) {
  if (!batch) return null;
  return {
    ...batch,
    phase: batch.phase === 'running' ? 'paused' : batch.phase,
    rows: batch.rows.map(row => row.status === 'submitting'
      ? { ...row, status: 'uncertain', message: '上次在提交期间中断，请到优云任务列表核对后处理' }
      : row),
  };
}

export class SubmissionHistory {
  constructor(dataDir, projectDirectory) {
    this.directory = path.join(dataDir, 'batches');
    this.projectDirectory = projectDirectory;
  }

  projectFolder(project) {
    return path.join(this.directory, digest(project.root));
  }

  async readLegacy(project) {
    const filename = this.projectFolder(project) + '.json';
    try {
      const [batch, info] = await Promise.all([readJson(filename), stat(filename)]);
      return { ...batch, recordedAt: info.mtimeMs };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async readRecords(folder) {
    const entries = await readEntries(folder);
    const files = entries.filter(entry => entry.isFile() && /^[a-f0-9-]+\.json$/.test(entry.name));
    return Promise.all(files.map(entry => readJson(path.join(folder, entry.name))));
  }

  async save({ name, root }, batch) {
    const folder = this.projectFolder({ root });
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const filename = path.join(folder, batch.id + '.json');
    const temporary = filename + '.' + randomUUID();
    await writeFile(temporary, JSON.stringify({ project: { name, root }, batch }, null, 2), {
      mode: 0o600, flush: true,
    });
    await rename(temporary, filename);
  }

  async latest(project) {
    const [legacy, records] = await Promise.all([this.readLegacy(project), this.readRecords(this.projectFolder(project))]);
    const batches = records.map(record => record.batch);
    if (legacy && !batches.some(batch => batch.id === legacy.id)) {
      await this.save(project, legacy);
      batches.push(legacy);
    }
    return batches.sort(newestFirst)[0] ?? null;
  }

  async list(currentProject, currentBatch) {
    const entries = await readEntries(this.directory);
    const groups = new Map();
    const add = (project, batch) => {
      if (!groups.has(project.root)) groups.set(project.root, { ...project, batches: new Map() });
      groups.get(project.root).batches.set(batch.id, batch);
    };

    const legacyFiles = new Set(entries.filter(entry => entry.isFile() && digestFilename.test(entry.name)).map(entry => entry.name));
    if (legacyFiles.size) {
      const projects = new Map();
      if (this.projectDirectory) {
        for (const entry of await readEntries(this.projectDirectory)) {
          if (!entry.isDirectory()) continue;
          const root = await realpath(path.join(this.projectDirectory, entry.name)).catch(error => {
            if (error.code === 'ENOENT') return null;
            throw error;
          });
          if (root) projects.set(root, { root, name: normalized(path.basename(root)) });
        }
      }
      if (currentProject) {
        projects.set(currentProject.root, { root: currentProject.root, name: currentProject.name });
      }
      for (const project of projects.values()) {
        if (!legacyFiles.has(digest(project.root) + '.json')) continue;
        const batch = await this.readLegacy(project);
        if (batch) add(project, batch);
      }
    }

    const folders = entries.filter(entry => entry.isDirectory() && digestDirectory.test(entry.name));
    const records = await Promise.all(folders.map(entry => this.readRecords(path.join(this.directory, entry.name))));
    for (const { project, batch } of records.flat()) add(project, batch);

    return [...groups.values()].map(project => ({
      name: project.name, root: project.root,
      batches: [...project.batches.values()].sort(newestFirst).map(saved => {
        const current = project.root === currentProject?.root && saved.id === currentBatch?.id;
        const batch = current ? currentBatch : recoverBatch(saved);
        return {
          id: batch.id, phase: batch.phase, time: batchDate(batch),
          rows: batch.rows.map(({ filename, id, title, status, message, acceptedCount }) =>
            ({ filename, id, title, status, message, acceptedCount })),
        };
      }),
    })).sort((a, b) => b.batches[0].time - a.batches[0].time || a.name.localeCompare(b.name, 'zh-CN'));
  }
}
