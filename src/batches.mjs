import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { readProject } from './projects.mjs';
import { recoverBatch, SubmissionHistory } from './history.mjs';

const submitInterval = { defaultSeconds: 5, maxSeconds: Math.floor(2_147_483_647 / 1000) };

export class Batches {
  constructor(studio, dataDir, projectDirectory) {
    this.studio = studio;
    this.submissionHistory = new SubmissionHistory(dataDir, projectDirectory);
    this.pendingSave = Promise.resolve();
    this.project = null;
    this.batch = null;
    this.operation = null;
    this.message = '';
  }

  state() {
    const project = this.project && {
      root: this.project.root, name: this.project.name,
      shots: this.project.shots.map(({ parts, fingerprint, ...shot }) => shot),
    };
    const batch = this.batch && {
      ...this.batch, submitIntervalSeconds: this.batch.submitIntervalSeconds ?? submitInterval.defaultSeconds,
      rows: this.batch.rows.map(({ fingerprint, ...row }) => row),
    };
    return { project, batch, submitInterval, operation: this.operation, message: this.message };
  }

  async exclusive(operation, work) {
    if (this.operation) throw new Error('当前有操作正在进行');
    this.operation = operation;
    this.message = '';
    try {
      return await work();
    } catch (error) {
      this.message = error.message;
      throw error;
    } finally {
      this.operation = null;
    }
  }

  persist() {
    const { project, batch } = this;
    batch.updatedAt = Date.now();
    const snapshot = structuredClone(batch);
    const save = this.pendingSave.catch(() => {}).then(() => this.submissionHistory.save(project, snapshot));
    this.pendingSave = save;
    return save;
  }

  async history() {
    await this.pendingSave.catch(() => {});
    return this.submissionHistory.list(this.project, this.batch);
  }

  async selectProject(root) {
    return this.exclusive('读取项目', async () => {
      if (this.batch && ['paused', 'running'].includes(this.batch.phase)) {
        throw new Error('当前批次尚未结束，请先处理该批次');
      }
      const project = await readProject(root);
      await this.pendingSave.catch(() => {});
      const batch = recoverBatch(await this.submissionHistory.latest(project));
      this.project = project;
      this.batch = batch;
      this.message = batch?.phase === 'paused' ? '已恢复上次的批次记录' : '';
    });
  }

  async prepare(filenames, automatic, submitIntervalSeconds = submitInterval.defaultSeconds) {
    return this.exclusive('匹配优云素材', async () => {
      if (!this.project) throw new Error('请先选择项目');
      if (!Number.isSafeInteger(submitIntervalSeconds) || submitIntervalSeconds < 0 ||
          submitIntervalSeconds > submitInterval.maxSeconds) {
        throw new Error(`每条提交间隔须为 0–${submitInterval.maxSeconds} 的整数秒`);
      }
      if (this.batch && !['prepared', 'done', 'ended'].includes(this.batch.phase)) throw new Error('请先处理当前批次');
      if (!Array.isArray(filenames) || !filenames.length) throw new Error('请至少勾选一条分镜');
      const selected = new Set(filenames);
      this.project = await readProject(this.project.root);
      const shots = this.project.shots.filter(shot => selected.has(shot.filename));
      if (shots.length !== selected.size) throw new Error('项目里的分镜文件已变化，请重新勾选');
      const invalid = shots.find(shot => shot.issues.length);
      if (invalid) throw new Error(`${invalid.filename}：${invalid.issues.join('，')}`);

      const settings = automatic ? await this.studio.useDefaults() : await this.studio.readSettings();
      const sync = await this.studio.syncAssets(this.project, progress => { this.operation = progress; });
      this.operation = '匹配优云素材';
      const names = settings.mode === '全能参考' ? await this.studio.libraryNames(this.project.name) : [];
      const occurrences = new Map();
      for (const name of names) occurrences.set(name, (occurrences.get(name) ?? 0) + 1);
      const rows = shots.map(shot => {
        const issues = [];
        if (settings.mode === '全能参考') {
          if (!shot.refs.length) issues.push('全能参考至少需要一份素材');
          for (const { name } of shot.refs) {
            const remoteName = Object.hasOwn(sync.aliases, name) ? sync.aliases[name] : name;
            const count = occurrences.get(remoteName) ?? 0;
            if (count !== 1) issues.push(`${count ? '素材重名' : '素材缺失'}：${name}`);
          }
        } else if (shot.refs.length) {
          issues.push(`${settings.mode}无法使用 TXT 中的 @ 引用，请在优云改用全能参考`);
        } else if (settings.mode === '首尾帧' && !settings.frames.length) {
          issues.push('请先在优云页面选好该批次使用的起始帧或结束帧');
        }
        return {
          filename: shot.filename, fingerprint: shot.fingerprint, title: shot.title, id: shot.id, seconds: shot.seconds,
          refs: shot.refs, issues, status: 'pending', message: '', points: null, acceptedCount: null,
        };
      });
      const blocked = rows.some(row => row.issues.length);
      if (!blocked) {
        this.operation = '正在优云填写首条分镜';
        const [first] = shots;
        await this.studio.fillShot(this.project.name, first, settings, sync.aliases)
          .catch(error => { throw new Error(`${first.filename}：${error.message}`); });
        rows[0].points = await this.studio.points();
      }
      this.batch = { id: randomUUID(), phase: 'prepared', automatic, submitIntervalSeconds, settings,
        assetAliases: sync.aliases, rows };
      const synced = [sync.created ? `已创建素材文件夹「${this.project.name}」` : '',
        sync.uploaded ? `已上传 ${sync.uploaded} 个缺失素材` : sync.failures.length ? '' : '没有需要补传的素材'].filter(Boolean);
      if (sync.failures.length) {
        const reasons = sync.failures.map(({ name, reason }) => `${name}（${reason}）`);
        synced.push(`待处理素材 ${reasons.join('、')}`);
        if (sync.uploadError) synced.push(sync.uploadError);
      }
      synced.push(blocked ? '部分分镜的素材或模式需要处理' : '本批素材已匹配，首条分镜已在优云填写');
      this.message = synced.join('。');
    });
  }

  async launch(id, isResume = false) {
    await this.exclusive('启动批次', async () => {
      const batch = this.batch;
      if (!batch || id !== batch.id || batch.phase !== (isResume ? 'paused' : 'prepared')) {
        throw new Error('批次状态已改变，请刷新后重试');
      }
      if (batch.rows.some(row => row.issues.length || row.status === 'uncertain')) {
        throw new Error('请先处理未匹配素材或待核对状态');
      }
      const rows = batch.rows.filter(row => ['pending', 'failed'].includes(row.status));
      if (!rows.length) throw new Error('本批没有待提交分镜');

      const project = await readProject(this.project.root);
      const shots = new Map(project.shots.map(shot => [shot.filename, shot]));
      for (const row of rows) {
        const shot = shots.get(row.filename);
        if (!shot || shot.fingerprint !== row.fingerprint || shot.issues.length) {
          throw new Error(`分镜文件或素材有变化：${row.filename}，请结束该批次并重新匹配`);
        }
      }
      await this.studio.requireStudio();
      const previous = batch.phase;
      const confirmedAt = batch.confirmedAt;
      if (!isResume) batch.confirmedAt = Date.now();
      batch.phase = 'running';
      try {
        await this.persist();
      } catch (error) {
        batch.phase = previous;
        batch.confirmedAt = confirmedAt;
        throw error;
      }
      this.operation = null;
      this.run(batch, rows, shots).catch(error => {
        batch.phase = 'paused';
        this.message = error.message;
      });
    });
  }

  async run(batch, rows, shots) {
    const intervalMs = (batch.submitIntervalSeconds ?? submitInterval.defaultSeconds) * 1000;
    for (const row of rows) {
      if (batch.phase !== 'running') return;
      try {
        row.status = 'preparing';
        row.message = '正在设置页面、匹配素材和插入引用';
        const shot = shots.get(row.filename);
        await this.studio.fillShot(this.project.name, shot, batch.settings, batch.assetAliases);
        row.points = await this.studio.points();
        const previousSubmitAt = batch.lastSubmitAt;
        const remaining = previousSubmitAt === undefined
          ? 0 : Math.min(intervalMs, previousSubmitAt + intervalMs - Date.now());
        if (remaining > 0 && batch.phase === 'running') {
          row.status = 'waiting';
          row.message = '已填写，正在等待提交间隔';
          await wait(remaining, undefined, { ref: false });
        }
        if (batch.phase !== 'running') {
          Object.assign(row, { status: 'pending', message: '' });
          await this.persist();
          return;
        }
        const result = await this.studio.submit(batch.settings.count, async () => {
          if (batch.phase !== 'running') throw new Error('批次已暂停');
          row.status = 'submitting';
          row.message = '等待优云受理回执';
          batch.lastSubmitAt = Date.now();
          await this.persist().catch(error => {
            row.status = 'preparing';
            batch.lastSubmitAt = previousSubmitAt;
            throw error;
          });
        }, () => {
          batch.lastSubmitAt = Date.now();
        });
        row.status = result.status === 'rejected' ? 'failed' : result.status;
        row.message = result.message;
        row.acceptedCount = result.acceptedCount ?? null;
        if (row.status !== 'submitted') batch.phase = 'paused';
        await this.persist();
        if (batch.phase !== 'running') return;
      } catch (error) {
        if (row.status !== 'submitted') {
          row.status = row.status === 'submitting' ? 'uncertain' : batch.phase === 'paused' ? 'pending' : 'failed';
          row.message = error.message;
        }
        batch.phase = 'paused';
        await this.persist();
        this.message = `${row.filename}：${error.message}`;
        return;
      }
    }
    batch.phase = 'done';
    await this.persist();
    this.message = '本批分镜均已提交，出片状态可在优云「任务」中查看';
  }

  async reset(id) {
    return this.exclusive('返回分镜选择', async () => {
      if (this.batch?.id !== id || this.batch.phase === 'running' ||
        this.batch.rows.some(row => ['submitting', 'preparing'].includes(row.status))) {
        throw new Error('请等待当前操作结束');
      }
      if (this.batch.rows.some(row => row.status === 'uncertain')) {
        throw new Error('请先核对待确认的提交结果');
      }
      if (this.batch.phase === 'paused') {
        this.batch.phase = 'ended';
        await this.persist();
      }
      this.batch = null;
    });
  }

  async resolve(id, filename, alreadySubmitted) {
    return this.exclusive('记录人工核对结果', async () => {
      if (this.batch?.id !== id || this.batch.phase !== 'paused') throw new Error('批次状态已变更');
      const row = this.batch.rows.find(item => item.filename === filename && item.status === 'uncertain');
      if (!row) throw new Error('该分镜没有待核对的提交');
      row.status = alreadySubmitted ? 'submitted' : 'pending';
      row.message = alreadySubmitted ? '已由你在优云任务列表确认受理' : '';
      if (this.batch.rows.every(item => item.status === 'submitted')) this.batch.phase = 'done';
      await this.persist();
    });
  }
}
