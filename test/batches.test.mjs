import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { Batches } from '../src/batches.mjs';
import { digest } from '../src/projects.mjs';

async function assetsAlreadySynced() {
  return { created: false, uploaded: 0, aliases: {}, failures: [] };
}

async function createProject(t, name = '混合参考') {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'h3-batch-test-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const project = path.join(temp, name);
  await mkdir(path.join(project, 'prompts'), { recursive: true });
  await mkdir(path.join(project, 'assets'));
  await writeFile(path.join(project, 'assets', '素材.png'), '');
  const filenames = ['S1_画面_8s.txt', 'S2_画面_11s.txt', 'S3_画面_20s.txt'];
  for (const filename of filenames) {
    await writeFile(path.join(project, 'prompts', filename), '素材.png as <Picture 1>');
  }

  return { temp, project, filenames };
}

test('one confirmation runs the batch and interrupted submissions require manual reconciliation', async t => {
  const { temp, project, filenames } = await createProject(t);
  const attempts = [];
  let active = '';
  const studio = {
    async useDefaults() { return { mode: '全能参考', count: 1 }; },
    syncAssets: assetsAlreadySynced,
    async libraryNames() { return ['素材.png']; },
    async fillShot(_folder, shot) { active = shot.filename; },
    async points() { return 80; },
    async requireStudio() {},
    async submit(_count, beforeClick) {
      await beforeClick();
      attempts.push(active);
      if (active === filenames[1]) throw new Error('没有收到回执');
      return { status: 'submitted', acceptedCount: 1, message: '已提交 1 个视频生成任务' };
    },
  };

  const batches = new Batches(studio, temp);
  await batches.selectProject(project);
  await batches.prepare(filenames, true, 0);
  assert.equal(attempts.length, 0);
  const { id } = batches.batch;
  await batches.launch(id);
  for (let poll = 0; !batches.message && poll < 100; poll++) await wait(10);

  const restored = new Batches(studio, temp);
  await restored.selectProject(project);
  assert.deepEqual(restored.batch.rows.map(row => row.status), ['submitted', 'uncertain', 'pending']);
  await assert.rejects(restored.launch(id, true), /待核对/);
  await restored.resolve(id, filenames[1], true);
  await restored.launch(id, true);
  for (let poll = 0; !restored.message && poll < 100; poll++) await wait(10);
  assert.deepEqual(attempts, filenames);
  assert.equal(restored.batch.phase, 'done');
  assert.deepEqual(restored.batch.rows.map(row => row.status), ['submitted', 'submitted', 'submitted']);
});


test('spaces clicks in a batch by at least the configured interval', async t => {
  const { temp, project, filenames } = await createProject(t);
  const clicks = [];
  const studio = {
    async useDefaults() { return { mode: '全能参考', count: 1 }; },
    syncAssets: assetsAlreadySynced,
    async libraryNames() { return ['素材.png']; },
    async fillShot() {},
    async points() { return 80; },
    async requireStudio() {},
    async submit(_count, beforeClick, afterClick) {
      await beforeClick();
      clicks.push(Date.now());
      afterClick();
      return { status: 'submitted', acceptedCount: 1, message: '已提交 1 个视频生成任务' };
    },
  };

  const batches = new Batches(studio, temp);
  await batches.selectProject(project);
  await assert.rejects(batches.prepare(filenames, true, -1), /每条提交间隔/);
  assert.equal(batches.state().submitInterval.defaultSeconds, 5);
  await batches.prepare(filenames.slice(0, 2), true, 1);
  assert.deepEqual(clicks, []);
  await batches.launch(batches.batch.id);
  for (let poll = 0; batches.batch.phase === 'running' && poll < 250; poll++) await wait(10);

  assert.equal(batches.batch.phase, 'done');
  assert.equal(batches.batch.submitIntervalSeconds, 1);
  assert.equal(clicks.length, 2);
  assert.ok(clicks[1] - clicks[0] >= 1000);
  const restored = new Batches(studio, temp);
  await restored.selectProject(project);
  assert.equal(restored.state().batch.submitIntervalSeconds, 1);
});


test('groups confirmed batches by project and preserves the legacy batch after another submission', async t => {
  const { temp, project, filenames } = await createProject(t);
  const other = await createProject(t, '我的另一个项目');
  const studio = {
    async useDefaults() { return { mode: '全能参考', count: 1 }; },
    syncAssets: assetsAlreadySynced,
    async libraryNames() { return ['素材.png']; },
    async fillShot() {},
    async points() { return 80; },
    async requireStudio() {},
    async submit(_count, beforeClick, afterClick) {
      await beforeClick();
      afterClick();
      return { status: 'submitted', acceptedCount: 1, message: '已提交 1 个视频生成任务' };
    },
  };
  const legacyId = randomUUID();
  await mkdir(path.join(temp, 'batches'));
  await writeFile(path.join(temp, 'batches', digest(project) + '.json'), JSON.stringify({
    id: legacyId, phase: 'done', settings: { count: 1 },
    rows: [{ filename: filenames[0], id: 'S1', title: '画面', status: 'submitted' }],
  }));

  const confirm = async (workbench, filename) => {
    await workbench.prepare([filename], true, 0);
    const { id } = workbench.batch;
    await workbench.launch(id);
    for (let poll = 0; workbench.batch.phase === 'running' && poll < 100; poll++) await wait(10);
    assert.equal(workbench.batch.phase, 'done');
    return id;
  };

  const workbench = new Batches(studio, temp, temp);
  assert.equal((await workbench.history())[0].batches[0].id, legacyId);
  await workbench.selectProject(project);
  assert.equal(workbench.batch.id, legacyId);
  const current = await confirm(workbench, filenames[1]);
  await workbench.prepare([filenames[2]], true, 0);
  assert.deepEqual((await workbench.history())[0].batches.map(batch => batch.id), [current, legacyId]);
  await workbench.reset(workbench.batch.id);

  await workbench.selectProject(other.project);
  const another = await confirm(workbench, other.filenames[0]);
  await workbench.history();

  const restored = new Batches(studio, temp);
  const grouped = new Map((await restored.history()).map(item => [item.name, item.batches]));
  assert.deepEqual(grouped.get('混合参考').map(batch => batch.id), [current, legacyId]);
  assert.deepEqual(grouped.get('我的另一个项目').map(batch => batch.id), [another]);
  assert.equal(grouped.get('混合参考')[0].rows[0].acceptedCount, 1);
  await restored.selectProject(project);
  assert.equal(restored.batch.id, current);
});


test('synchronizes local assets before matching references and retains converted names for the batch', async t => {
  const { temp, project, filenames } = await createProject(t);
  await writeFile(path.join(project, 'assets', '参考.mov'), '');
  await writeFile(path.join(project, 'prompts', filenames[0]), '参考.mov <Video 1>');
  const studio = {
    async useDefaults() { return { mode: '全能参考', count: 1 }; },
    async syncAssets(local) {
      assert.deepEqual(local.assets.find(asset => asset.name === '参考.mov'), {
        name: '参考.mov', kind: 'video', path: path.join(project, 'assets', '参考.mov'),
      });
      return { created: true, uploaded: 1, aliases: { '参考.mov': '参考.mp4' }, failures: [] };
    },
    async libraryNames() { return ['素材.png', '参考.mp4']; },
    async fillShot(_folder, shot, _settings, aliases) {
      assert.equal(shot.refs[0].name, '参考.mov');
      assert.equal(aliases['参考.mov'], '参考.mp4');
    },
    async points() { return 80; },
  };
  const batches = new Batches(studio, temp);
  await batches.selectProject(project);
  await batches.prepare([filenames[0]], true);
  assert.deepEqual(batches.batch.rows[0].issues, []);
  assert.deepEqual(batches.batch.assetAliases, { '参考.mov': '参考.mp4' });
  assert.match(batches.message, /已上传 1 个缺失素材/);
  assert.equal(batches.state().project.assets, undefined);
});
