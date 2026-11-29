const get = id => document.getElementById(id);
const skin = get('workbench-skin');
const skinStorageKey = 'h3-workbench-skin';
try {
  const savedSkin = localStorage.getItem(skinStorageKey);
  if (Array.from(skin.options).some(option => option.value === savedSkin)) skin.value = savedSkin;
} catch {
  // The page can still switch skins when browser storage is unavailable.
}
document.documentElement.dataset.skin = skin.value;
skin.addEventListener('change', () => {
  document.documentElement.dataset.skin = skin.value;
  try { localStorage.setItem(skinStorageKey, skin.value); } catch {}
});

const ui = {
  path: get('project-path'), projectForm: get('project-form'), picker: get('pick-folder'), read: get('read-project'),
  pathField: get('project-path-field'), projectHistoryToggle: get('toggle-project-history'),
  projectHistory: get('project-directory-history'), projectHistoryList: get('project-history-list'),
  projectHistoryEmpty: get('project-history-empty'),
  chrome: get('open-chrome'), connection: get('connection'), feedback: get('feedback'), shots: get('shots'),
  summary: get('shots-summary'), all: get('select-all'), allControl: get('all-control'), parameters: get('parameter-content'),
  progress: get('batch-progress'), progressCount: get('batch-progress-count'), progressBar: get('batch-progress-bar'),
  progressDetail: get('batch-progress-detail'), historyDialog: get('history-dialog'), historyContent: get('history-content'),
};
const projectHistoryKey = 'h3-workbench-project-history';
let recentProjects = null;
try { recentProjects = parseProjectHistory(localStorage.getItem(projectHistoryKey)); } catch {}
const selected = new Set();
let mode = 'default';
let intervalValue = null;
let state = {};
let busy = '';
let error = '';
let lastReport = '';
let lastProject = '';
const blank = ui.shots.firstElementChild.cloneNode(true);
const labels = {
  pending: '待提交', preparing: '填写中', waiting: '等待间隔', submitting: '等待回执', submitted: '已受理', failed: '提交暂停', uncertain: '待核对',
};
const shotSteps = { pending: 0, preparing: 1, waiting: 2, submitting: 3, submitted: 4 };
const activeStatuses = ['preparing', 'waiting', 'submitting'];
const historyPhases = { running: '提交中', paused: '已暂停', done: '提交完成', ended: '批次结束' };
const historyDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' });
const connectionLabels = { closed: '浏览器未打开', loading: '等待优云页面', ready: '优云已登录', login: '等待登录' };
const studioSteps = {
  closed: ['打开优云 Chrome', '打开专用 Chrome 并登录优云，完成后回到这里继续。'],
  login: ['切换到优云 Chrome 登录', '请在专用 Chrome 登录优云。工作台会保留你勾选的分镜和参数。'],
  loading: ['切换到优云 Chrome', '等待优云页面加载。如果已进入其他栏目，请切回「视频」。'],
};

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function button(label, style, callback, disabled = false) {
  const node = element('button', style, label);
  node.type = 'button';
  node.disabled = disabled;
  if (callback) node.addEventListener('click', callback);
  return node;
}

function pendingButton(label) {
  const node = button(label, 'primary-button working-button', null, true);
  node.setAttribute('aria-busy', 'true');
  return node;
}

function parseProjectHistory(stored) {
  try {
    const entries = JSON.parse(stored);
    return Array.isArray(entries) ? entries.filter(project =>
      typeof project?.root === 'string' && project.root && typeof project.name === 'string' && project.name) : null;
  } catch { return null; }
}

function saveProjectHistory(projects) {
  recentProjects = projects;
  try { localStorage.setItem(projectHistoryKey, JSON.stringify(projects)); } catch {}
  if (!ui.projectHistory.hidden) renderProjectHistory();
}

function rememberProject({ root, name }) {
  saveProjectHistory([{ root, name }, ...(recentProjects ?? []).filter(project => project.root !== root)]);
}

function renderProjectHistory() {
  const rows = (recentProjects ?? []).map((project, index) => {
    const choice = button('', 'project-history-choice', () => {
      setProjectHistoryOpen(false);
      ui.path.value = project.root;
      if (state.project?.root === project.root) {
        rememberProject(project);
        ui.path.focus();
        return;
      }
      void act('读取项目', () => loadProject(project.root));
    });
    if (state.project?.root === project.root) choice.setAttribute('aria-current', 'true');
    choice.append(element('strong', '', project.name), element('small', '', project.root));
    const remove = button('删除', 'project-history-delete', () => {
      saveProjectHistory(recentProjects.filter(item => item.root !== project.root));
      const choices = ui.projectHistoryList.querySelectorAll('.project-history-choice');
      (choices[Math.min(index, choices.length - 1)] ?? ui.projectHistoryToggle).focus();
    });
    remove.setAttribute('aria-label', `删除 ${project.name} 的目录记录`);
    const row = element('li', 'project-history-row');
    row.append(choice, remove);
    return row;
  });
  ui.projectHistoryList.replaceChildren(...rows);
  ui.projectHistoryList.hidden = !rows.length;
  ui.projectHistoryEmpty.hidden = !!rows.length;
}

function setProjectHistoryOpen(open) {
  if (open && ui.projectHistoryToggle.disabled) return;
  if (open) renderProjectHistory();
  ui.projectHistory.hidden = !open;
  ui.projectHistoryToggle.setAttribute('aria-expanded', String(open));
}

async function request(url, data) {
  const headers = { 'X-H3-Workbench': '1' };
  const options = { headers };
  if (data !== undefined) {
    headers['Content-Type'] = 'application/json';
    Object.assign(options, { method: 'POST', body: JSON.stringify(data) });
  }
  const response = await fetch(url, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

async function loadProject(root) {
  const { project } = await request('/api/project', { root });
  ui.path.value = project.root;
  rememberProject(project);
}

async function refresh() {
  try {
    const next = await request('/api/state');
    if (JSON.stringify(next) !== JSON.stringify(state)) {
      if ((next.project?.root ?? '') !== lastProject) {
        selected.clear();
        lastProject = next.project?.root ?? '';
        if (next.project) ui.path.value = next.project.root;
      }
      state = next;
      if (next.project && recentProjects === null) rememberProject(next.project);
      render();
    } else if (state.batch?.phase === 'running') {
      renderBatchProgress(state.batch);
    }
  } catch {
    ui.connection.className = 'connection-status';
    ui.connection.textContent = '工作台连接断开';
  }
}

async function act(status, work) {
  if (busy) return;
  busy = status;
  error = '';
  render();
  try {
    await work();
  } catch (failure) {
    error = failure.message;
  } finally {
    await refresh();
    busy = '';
    render();
  }
}

function startingBatch() {
  return ['启动批次', '继续提交'].includes(busy) || state.operation === '启动批次';
}

function acceptedCount(batch) {
  return batch.rows.filter(row => row.status === 'submitted').length;
}

function renderBatchProgress(batch) {
  ui.progress.hidden = !batch || (batch.phase === 'prepared' && !startingBatch());
  if (ui.progress.hidden) return;

  const accepted = acceptedCount(batch);
  const count = `${accepted} / ${batch.rows.length} 条已受理`;
  if (ui.progressCount.textContent !== count) ui.progressCount.textContent = count;
  ui.progressBar.max = batch.rows.length;
  ui.progressBar.value = accepted;
  ui.progress.dataset.phase = batch.phase;

  const current = batch.rows.find(row => activeStatuses.includes(row.status));
  let detail = batch.phase === 'running' ? '正在更新批次状态…' : '正在启动批次…';
  if (batch.phase === 'running' && current) {
    detail = [current.id, current.title, labels[current.status]].filter(Boolean).join(' · ');
    if (current.status === 'waiting' && Number.isFinite(batch.lastSubmitAt)) {
      const seconds = Math.ceil((batch.lastSubmitAt + batch.submitIntervalSeconds * 1000 - Date.now()) / 1000);
      if (seconds > 0) detail += ` · 约 ${seconds} 秒后提交`;
    }
  } else if (batch.phase === 'done') {
    detail = '本批提交完成。视频生成进度可在优云「任务」查看。';
  } else if (batch.phase === 'paused' && !startingBatch()) {
    const stopped = batch.rows.find(row => row.status === 'failed' || row.status === 'uncertain');
    detail = stopped ? [stopped.id, stopped.title, labels[stopped.status]].filter(Boolean).join(' · ') : '批次已暂停';
  } else if (batch.phase === 'ended') {
    detail = '本批已结束';
  }
  if (ui.progressDetail.textContent !== detail) ui.progressDetail.textContent = detail;
}

function render() {
  const { project, batch, connection, message, operation } = state;
  const disabled = !!busy || !!operation || batch?.phase === 'running';
  ui.connection.textContent = connectionLabels[connection] ?? '连接中';
  ui.connection.className = `connection-status ${connection ?? ''}`;
  ui.chrome.textContent = ['ready', 'login'].includes(connection) ? '切换到优云 Chrome' : '打开优云 Chrome';
  ui.chrome.disabled = disabled;
  ui.read.disabled = ui.path.disabled = ui.picker.disabled = ui.projectHistoryToggle.disabled =
    disabled || batch?.phase === 'paused';
  if (ui.projectHistoryToggle.disabled && !ui.projectHistory.hidden) setProjectHistoryOpen(false);
  ui.feedback.textContent = error || operation || busy || message || '';
  ui.feedback.hidden = !ui.feedback.textContent;
  ui.feedback.classList.toggle('error', !!error);

  const shots = batch?.rows ?? project?.shots ?? [];
  const usable = shots.filter(shot => !shot.issues.length);
  ui.allControl.hidden = !!batch || !usable.length;
  ui.all.disabled = disabled;
  ui.all.checked = usable.length > 0 && usable.every(shot => selected.has(shot.filename));
  ui.all.indeterminate = !ui.all.checked && usable.some(shot => selected.has(shot.filename));
  ui.summary.textContent = project ? (batch
    ? `${project.name} · 本批 ${shots.length} 条分镜`
    : `${project.name} · ${shots.length} 条分镜 · 已选 ${selected.size} 条`) : '选择项目后可勾选分镜。';
  renderBatchProgress(batch);

  const report = JSON.stringify([shots, batch?.id, batch?.phase, startingBatch(), [...selected], disabled]);
  if (lastReport !== report) {
    lastReport = report;
    if (shots.length) ui.shots.replaceChildren(...shots.map(shot => renderShot(shot, batch, disabled)));
    else if (project) ui.shots.replaceChildren(element('div', 'empty-state', 'prompts 目录中没有 TXT 分镜'));
    else ui.shots.replaceChildren(blank.cloneNode(true));
  }
  renderParameters(batch, disabled);
}

function renderShot(shot, batch, disabled) {
  const row = element(batch ? 'article' : 'label', batch ? 'shot' : 'shot selectable');
  const isActive = batch?.phase === 'running' && activeStatuses.includes(shot.status);
  row.classList.toggle('active-shot', isActive);
  const check = element(batch ? 'span' : 'input', isActive ? 'shot-spinner' : '');
  if (batch) check.setAttribute('aria-hidden', 'true');
  if (!batch) {
    check.type = 'checkbox';
    check.checked = selected.has(shot.filename);
    check.disabled = disabled || !!shot.issues.length;
    check.addEventListener('change', () => {
      if (check.checked) selected.add(shot.filename);
      else selected.delete(shot.filename);
      render();
      const next = [...ui.shots.querySelectorAll('input')].find(input => input.value === shot.filename);
      next?.focus({ preventScroll: true });
    });
    check.value = shot.filename;
  }
  const name = element('span', 'shot-name', shot.title);
  name.append(element('small', '', shot.filename));
  const result = batch ? element('span', `status ${shot.status}`, labels[shot.status])
    : element('span', 'shot-ref', `${shot.refs.length} 份素材`);
  row.append(check, element('span', 'shot-id', shot.id), name,
    element('span', 'shot-time', shot.seconds ? `${shot.seconds} 秒` : '—'), result);
  const step = shotSteps[shot.status];
  if (batch && (batch.phase !== 'prepared' || startingBatch()) && step !== undefined) {
    const track = element('div', 'shot-progress');
    track.setAttribute('aria-hidden', 'true');
    for (let stage = 1; stage <= 4; stage++) {
      const complete = stage < step || shot.status === 'submitted';
      track.append(element('span', complete ? 'complete' : stage === step ? 'current' : ''));
    }
    row.append(track);
  }
  const notes = [...shot.issues, ...(shot.message ? [shot.message] : []),
    ...(Number.isFinite(shot.points) ? [`预计 ${shot.points} 积分`] : [])];
  if (notes.length) row.append(element('p', `shot-notes${shot.issues.length ? ' error' : ''}`, notes.join(' · ')));
  if (batch?.phase === 'prepared' && shot.refs.length && !shot.issues.length) {
    const details = element('details', 'shot-notes');
    details.append(element('summary', '', `${shot.refs.length} 份匹配素材`));
    const names = element('ul');
    for (const ref of shot.refs) names.append(element('li', '', ref.name));
    details.append(names);
    row.append(details);
  }
  if (shot.status === 'uncertain') {
    const actions = element('div', 'shot-actions');
    const resolve = alreadySubmitted => act('记录核对结果', () => request('/api/resolve', {
      id: batch.id, filename: shot.filename, alreadySubmitted,
    }));
    actions.append(button('优云已受理', 'secondary-button', () => resolve(true), disabled),
      button('确认优云未受理', 'secondary-button', () => resolve(false), disabled));
    row.append(actions);
  }
  return row;
}

function fieldList(fields) {
  const list = element('dl', 'settings-grid');
  for (const [key, value] of fields) {
    const entry = element('div');
    entry.append(element('dt', '', key), element('dd', '', value));
    list.append(entry);
  }
  return list;
}

function openChrome() {
  return act('打开优云 Chrome', () => request('/api/open', {}));
}

function studioAction(label, callback, disabled, blocked = false) {
  const connection = state.connection;
  if (connection === 'ready') return button(label, 'primary-button', callback, disabled || blocked);
  return button(studioSteps[connection]?.[0] ?? '等待工作台连接', 'primary-button', openChrome,
    disabled || !studioSteps[connection]);
}

function renderParameters(batch, disabled) {
  const root = element('div', 'settings-body');
  const actions = element('div', 'settings-actions');
  if (!batch) {
    for (const [value, name, hint] of [
      ['default', '使用默认参数', 'MiniMax H3 · 全能参考 · 768P'],
      ['manual', '在优云手动设置', '网页调整完成后，回到这里读取参数。'],
    ]) {
      const label = element('label', 'mode-choice');
      const radio = element('input');
      Object.assign(radio, { type: 'radio', name: 'settings-mode', value, checked: value === mode, disabled });
      radio.addEventListener('change', () => {
        mode = value;
        renderParameters(null, disabled);
        ui.parameters.querySelector('input:checked')?.focus();
      });
      label.append(radio, element('span', '', name), element('p', '', hint));
      root.append(label);
    }
    if (mode === 'default') {
      root.append(fieldList([['Skill', '对白表演与人物调度'], ['提示词优化', '开启']]));
    }
    const interval = element('div', 'submit-interval');
    const label = element('label', '', '每条提交间隔');
    label.htmlFor = 'submit-interval';
    const input = element('input');
    Object.assign(input, {
      id: 'submit-interval', type: 'number', min: '0', step: '1', required: true, disabled,
      value: intervalValue ?? state.submitInterval?.defaultSeconds ?? '',
    });
    if (state.submitInterval) input.max = state.submitInterval.maxSeconds;
    const hint = element('p', 'settings-note', '相邻两次点击「创作」的最短间隔。');
    hint.id = 'submit-interval-hint';
    input.setAttribute('aria-describedby', hint.id);
    input.addEventListener('input', () => { intervalValue = input.value; });
    const control = element('div', 'submit-interval-control');
    control.append(input, element('span', '', '秒'));
    interval.append(label, control, hint);
    root.append(interval);
    const prepare = () => {
      if (!input.reportValidity()) return;
      const submitIntervalSeconds = input.valueAsNumber;
      return act('读取参数并匹配素材', () => request('/api/prepare', {
        filenames: [...selected], automatic: mode === 'default', submitIntervalSeconds,
      }));
    };
    const syncing = state.operation?.startsWith('正在同步优云素材');
    const preparing = busy === '读取参数并匹配素材' || syncing ||
      ['匹配优云素材', '正在优云填写首条分镜'].includes(state.operation);
    const preparationLabel = syncing ? '正在同步素材…'
      : state.operation === '正在优云填写首条分镜' ? '正在填写首条分镜…' : '正在匹配素材…';
    actions.append(preparing
      ? pendingButton(preparationLabel)
      : studioAction('读取参数并匹配素材', prepare, disabled || !selected.size));
  } else {
    const config = batch.settings;
    root.append(fieldList([
      ['模型', config.model], ['生成方式', config.mode], ['分辨率', config.resolution],
      ['画面比例', config.ratio], ['每个分镜', `${config.count} 条视频`], ['Skill', config.skill],
      ['静音', config.mute ? '开启' : '关闭'], ['提示词优化', config.optimize ? '开启' : '关闭'],
      ['AI 生成水印', config.watermark ? '添加' : '关闭'], ['开始时间', config.schedule],
      ['每条提交间隔', `${batch.submitIntervalSeconds} 秒`],
    ]));
    const id = batch.id;
    if (batch.phase === 'prepared') {
      actions.append(element('p', 'settings-note', `本批 ${batch.rows.length} 个分镜，共 ${batch.rows.length * config.count} 条视频。确认后按此顺序提交，优云按实时积分报价计费。`));
      actions.append(startingBatch()
        ? pendingButton('正在启动批次…')
        : studioAction('确认并提交整批',
          () => act('启动批次', () => request('/api/confirm', { id })),
          disabled, batch.rows.some(row => row.issues.length)));
    }
    const uncertain = batch.rows.some(row => row.status === 'uncertain');
    if (batch.phase === 'paused') {
      if (uncertain) actions.append(element('p', 'settings-note', '请到优云「任务」核对分镜，再选择受理结果。'));
      actions.append(startingBatch()
        ? pendingButton('正在继续批次…')
        : studioAction('继续待提交分镜',
          () => act('继续提交', () => request('/api/resume', { id })), disabled, uncertain));
    }
    if (batch.phase === 'running') {
      actions.append(pendingButton(`正在提交 · ${acceptedCount(batch)} / ${batch.rows.length} 条已受理`));
    } else {
      const label = batch.phase === 'paused' ? '结束本批次' : batch.phase === 'prepared' ? '返回分镜选择' : '新建批次';
      actions.append(button(label, 'secondary-button',
        () => act(label, () => request('/api/reset', { id })), disabled || uncertain));
    }
  }
  const studioStep = studioSteps[state.connection];
  if (studioStep && (!batch || batch.phase === 'prepared' || batch.phase === 'paused')) {
    actions.prepend(element('p', 'settings-note', studioStep[1]));
  }
  if (batch) root.prepend(actions);
  else root.append(actions);
  ui.parameters.replaceChildren(root);
}

function renderHistoryBatch(batch, index) {
  const details = element('details', 'history-batch');
  details.open = index === 0;
  const heading = element('summary', 'history-batch-heading');
  const time = element('time', 'history-date', batch.time ? historyDate.format(batch.time) : '时间未记录');
  if (batch.time) time.dateTime = new Date(batch.time).toISOString();
  const summary = element('span', 'history-batch-count', `${acceptedCount(batch)} / ${batch.rows.length} 条分镜已受理`);
  heading.append(time, summary, element('span', `status history-phase ${batch.phase}`, historyPhases[batch.phase]));
  details.append(heading);

  const rows = element('ul', 'history-shots');
  for (const shot of batch.rows) {
    const row = element('li', 'history-shot');
    const name = element('strong', '', [shot.id, shot.title].filter(Boolean).join(' · ') || shot.filename);
    name.title = shot.filename;
    const status = batch.phase === 'ended' && shot.status === 'pending' ? '未提交' : labels[shot.status];
    row.append(name, element('span', `status ${shot.status}`, status));
    const receipt = shot.message || (Number.isFinite(shot.acceptedCount) ? `优云已受理 ${shot.acceptedCount} 条视频` : '');
    if (receipt) row.append(element('p', '', receipt));
    rows.append(row);
  }
  details.append(rows);
  return details;
}

function renderHistory(projects) {
  if (!projects.length) {
    ui.historyContent.replaceChildren(element('p', 'history-notice', '暂无提交记录。确认并提交整批后，记录会出现在这里。'));
    return;
  }

  const filter = element('div', 'history-filter');
  const label = element('label', '', '项目');
  label.htmlFor = 'history-project';
  const select = element('select');
  select.id = 'history-project';
  for (const project of projects) {
    const duplicated = projects.some(other => other !== project && other.name === project.name);
    const title = duplicated ? `${project.name} · ${project.root}` : project.name;
    const option = element('option', '', title);
    option.value = project.root;
    select.append(option);
  }
  select.value = projects.find(project => project.root === state.project?.root)?.root ?? projects[0].root;
  filter.append(label, select);
  const list = element('div', 'history-list');
  const showProject = () => {
    const project = projects.find(item => item.root === select.value);
    list.replaceChildren(...(project?.batches ?? []).map(renderHistoryBatch));
  };
  select.addEventListener('change', showProject);
  showProject();
  ui.historyContent.replaceChildren(filter, list);
}

get('open-history').addEventListener('click', async () => {
  const loading = element('p', 'history-notice', '正在读取提交历史…');
  loading.setAttribute('role', 'status');
  ui.historyContent.replaceChildren(loading);
  ui.historyDialog.showModal();
  try {
    const { projects } = await request('/api/history');
    if (ui.historyDialog.open) renderHistory(projects);
  } catch (failure) {
    const notice = element('p', 'history-notice history-error', failure.message || '无法读取提交历史');
    notice.setAttribute('role', 'alert');
    ui.historyContent.replaceChildren(notice);
  }
});
get('close-history').addEventListener('click', () => ui.historyDialog.close());

ui.projectForm.addEventListener('submit', event => {
  event.preventDefault();
  const root = ui.path.value;
  act('读取项目', () => loadProject(root));
});
ui.picker.addEventListener('click', () => act('等待系统文件夹选择器', async () => {
  const { result } = await request('/api/folder', {});
  if (result) await loadProject(result);
}));
ui.projectHistoryToggle.addEventListener('click', () => setProjectHistoryOpen(ui.projectHistory.hidden));
ui.pathField.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !ui.projectHistory.hidden) {
    event.preventDefault();
    setProjectHistoryOpen(false);
    ui.projectHistoryToggle.focus();
  } else if (event.key === 'ArrowDown' && event.target === ui.path && !ui.projectHistoryToggle.disabled) {
    event.preventDefault();
    setProjectHistoryOpen(true);
    (ui.projectHistoryList.querySelector('button') ?? ui.projectHistoryToggle).focus();
  }
});
ui.pathField.addEventListener('focusout', event => {
  if (event.relatedTarget && !ui.pathField.contains(event.relatedTarget)) setProjectHistoryOpen(false);
});
document.addEventListener('pointerdown', event => {
  if (!ui.projectHistory.hidden && !ui.pathField.contains(event.target)) setProjectHistoryOpen(false);
});
window.addEventListener('storage', event => {
  if (event.key !== projectHistoryKey) return;
  recentProjects = parseProjectHistory(event.newValue);
  if (!ui.projectHistory.hidden) renderProjectHistory();
});
ui.chrome.addEventListener('click', openChrome);
ui.all.addEventListener('change', () => {
  for (const shot of state.project.shots.filter(item => !item.issues.length)) {
    if (ui.all.checked) selected.add(shot.filename);
    else selected.delete(shot.filename);
  }
  render();
});
render();
await refresh();
setInterval(refresh, 1000);
