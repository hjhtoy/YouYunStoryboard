import path from 'node:path';
import { chromium } from 'playwright';
import { syncProjectAssets } from './assets.mjs';
import { normalized, referenceKinds } from './projects.mjs';

export const studioUrl = 'https://www.compshare.cn/video-studio';
export const defaults = {
  model: 'MiniMax H3', mode: '全能参考', resolution: '768P', skill: '对白表演与人物调度', optimize: true,
};
const dimensionsLabel = /^\d+s\s*·\s*(?:480P|768P|1080P|2K|4K)\s*·\s*\d+:\d+$/i;
const success = /^已(?:提交|预约)\s*(\d+)\s*个视频生成任务$/;
const knownDecline = /积分价格已更新|可用积分不足|请先描述想生成的视频|正在获取实时报价，请稍后重试|请选择未来一周内|空间已满，请删除部分素材或成片后重试|全能参考模式至少需要上传一份素材/;

async function readText(locator) {
  return (await locator.innerText()).trim();
}

async function readSwitch(locator) {
  const value = await locator.getAttribute('aria-checked');
  if (!['true', 'false'].includes(value)) throw new Error('无法读取开关状态');
  return value === 'true';
}

function expectedRefLabel(ref) {
  return new RegExp(`^引用${referenceKinds[ref.kind]}\\d+[：:]`);
}

export class Studio {
  constructor(dataDir) {
    this.dataDir = dataDir;
  }

  async open() {
    if (!this.context) {
      const context = await chromium.launchPersistentContext(path.join(this.dataDir, 'chrome'), {
        channel: 'chrome', headless: false, viewport: null,
        args: ['--disable-session-crashed-bubble', '--restore-last-session'],
      });
      this.context = context;
      context.setDefaultTimeout(6000);
      context.once('close', () => { this.context = null; this.page = null; });
    }
    if (!this.page || this.page.isClosed()) {
      this.page = this.context.pages().find(page => page.url().startsWith(studioUrl))
        ?? this.context.pages().find(page => page.url() === 'about:blank')
        ?? await this.context.newPage();
      if (!this.page.url().startsWith(studioUrl)) {
        await this.page.goto(studioUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      }
    }
    await this.page.bringToFront();
  }

  async close() {
    await this.context?.close();
  }

  get form() { return this.page.locator('form.creator-card:visible'); }
  get editor() { return this.form.getByRole('textbox', { name: '视频提示词', exact: true }); }
  get tools() { return this.form.locator('.creator-toolbar__options'); }
  get dialogs() { return this.page.getByRole('dialog'); }
  get submitButton() { return this.form.getByRole('button', { name: /^(预约)?创作$/ }); }
  button(name) { return this.tools.getByRole('button', { name, exact: typeof name === 'string' }); }
  triggerContaining(selector) { return this.tools.locator('.toolbar-menu__trigger').filter({ has: this.page.locator(selector) }); }

  async connection() {
    if (!this.page || this.page.isClosed()) return 'closed';
    if (new URL(this.page.url()).hostname === 'passport.compshare.cn') return 'login';
    if (await this.form.getByRole('button', { name: /^登录并/ }).isVisible()) return 'login';
    if (await this.submitButton.isVisible() || await this.tools.getByRole('button', { name: 'Flash VSR', exact: true }).isVisible()) return 'ready';
    return 'loading';
  }

  async requireStudio({ login = true } = {}) {
    if (!this.page || this.page.isClosed()) throw new Error('请先打开优云 Chrome 窗口');
    if (login && await this.connection() === 'login') throw new Error('请先在优云 Chrome 窗口登录，再继续');
    await this.form.waitFor({ state: 'visible' });
  }

  async openMenu(trigger) {
    if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click();
    return this.tools.locator('.toolbar-menu__popover:visible');
  }

  async closeMenus() {
    const expanded = this.tools.locator('.toolbar-menu__trigger[aria-expanded="true"]');
    if (await expanded.count() === 1) await expanded.click();
  }

  async useDefaults() {
    await this.requireStudio();
    const model = this.button(/^(MiniMax H3|Flash VSR)$/);
    if (await readText(model) !== defaults.model) {
      const menu = await this.openMenu(model);
      await menu.getByRole('button', { name: /^MiniMax H3/ }).click();
    }
    const mode = this.button(/^(文生视频|首尾帧|全能参考)$/);
    if (await readText(mode) !== defaults.mode) {
      const menu = await this.openMenu(mode);
      await menu.getByRole('button', { name: /^全能参考/ }).click();
    }
    const output = this.button(dimensionsLabel);
    if (!/·\s*768P\s*·/i.test(await readText(output))) {
      const menu = await this.openMenu(output);
      await menu.locator('.menu-resolution').getByRole('button', { name: /^768P/i }).click();
      await this.closeMenus();
    }
    const menu = await this.openMenu(this.button('更多设置'));
    const optimize = menu.getByRole('switch', { name: /^提示词优化/ });
    if (!await readSwitch(optimize)) await optimize.click();
    await this.closeMenus();

    const skill = this.triggerContaining('.toolbar-skill-label');
    if (await readText(skill) !== defaults.skill) {
      const skills = await this.openMenu(skill);
      const option = skills.getByRole('button', { name: /^对白表演与人物调度/ });
      await option.click({ timeout: 20000 }).catch(() => {
        throw new Error('优云暂未显示「对白表演与人物调度」，请检查 Skill 菜单后重试');
      });
    }
    const settings = await this.readSettings();
    if (Object.entries(defaults).some(([key, value]) => settings[key] !== value)) {
      throw new Error('优云没有应用全部默认参数，请检查网页设置');
    }
    return settings;
  }

  async readSettings() {
    await this.requireStudio();
    await this.closeMenus();
    const model = await readText(this.button(/^(MiniMax H3|Flash VSR)$/));
    if (model !== 'MiniMax H3') throw new Error('Flash VSR 用于原片超分，请在网页切回 MiniMax H3');
    const mode = await readText(this.button(/^(文生视频|首尾帧|全能参考)$/));
    const [, duration, resolution, ratio] = (await readText(this.button(dimensionsLabel))).match(
      /^(\d+)s\s*·\s*(\S+)\s*·\s*(\S+)$/i,
    );
    const count = Number((await readText(this.button(/^×\s*(\d+|—)$/))).replace(/^×\s*/, ''));
    if (!Number.isInteger(count) || count < 1 || count > 20) throw new Error('生成条数必须为 1–20 的整数');
    const rawSkill = await readText(this.triggerContaining('.toolbar-skill-label'));
    const mute = await readSwitch(this.tools.getByRole('switch', { name: '静音', exact: true }));
    const menu = await this.openMenu(this.button('更多设置'));
    try {
      const optimize = await readSwitch(menu.getByRole('switch', { name: /^提示词优化/ }));
      const watermark = await readSwitch(menu.getByRole('switch', { name: /^添加 AI 生成水印/ }));
      const schedule = await readText(menu.getByRole('button', { name: /^(立即开始|预约 )/ }));
      const frames = mode === '首尾帧'
        ? await this.form.locator('.frame-slot.is-filled').evaluateAll(slots =>
          slots.map(slot => slot.getAttribute('aria-label'))) : [];
      return { model, mode, duration: Number(duration), resolution, ratio, count,
        skill: rawSkill === 'Skill' ? '不使用 Skill' : rawSkill, mute, optimize, watermark, schedule, frames };
    } finally {
      await this.closeMenus();
    }
  }

  async assertSettings(expected, seconds) {
    const current = await this.readSettings();
    for (const name of Object.keys(expected)) {
      const value = name === 'duration' ? seconds : expected[name];
      if (value !== undefined && JSON.stringify(current[name]) !== JSON.stringify(value)) {
        throw new Error('优云参数与本批已确认的参数不同，请恢复原设置后继续');
      }
    }
    if (current.duration !== seconds) throw new Error(`网页时长与 ${seconds} 秒不符`);
  }

  async setDuration(seconds) {
    const trigger = this.button(dimensionsLabel);
    if ((await readText(trigger)).startsWith(`${seconds}s`)) return;
    const menu = await this.openMenu(trigger);
    const range = menu.getByRole('slider', { name: /^时长/ });
    try {
      await range.evaluate((element, target) => {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        set.call(element, String(target));
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
      }, seconds);
      if (!(await readText(this.button(dimensionsLabel))).startsWith(`${seconds}s`)) {
        let value = Number(await range.inputValue());
        while (value !== seconds) {
          await range.press(seconds > value ? 'ArrowRight' : 'ArrowLeft');
          const next = Number(await range.inputValue());
          if (value === next) break;
          value = next;
        }
      }
    } finally { await this.closeMenus(); }
    if (!(await readText(this.button(dimensionsLabel))).startsWith(`${seconds}s`)) {
      throw new Error(`优云无法设置 ${seconds} 秒时长`);
    }
  }

  async clearEditor() {
    await this.editor.fill('');
    await this.editor.press('Escape');
  }

  async clearReferences() {
    const remove = this.form.locator('.ref-chip__remove');
    for (let remaining = await remove.count(); remaining > 0; remaining--) {
      // The page hides these controls until the thumbnail is hovered.
      await remove.first().evaluate(button => button.click());
      if (await remove.count() !== remaining - 1) {
        throw new Error('无法移除上一条分镜的参考素材');
      }
    }
    await this.form.getByRole('button', { name: '点击选择素材', exact: true }).waitFor({ state: 'visible' });
  }

  get library() { return this.page.getByRole('dialog', { name: '从素材库选择', exact: true }); }

  async openLibrary(folder) {
    await this.form.getByRole('button', { name: /^(点击选择素材|选择参考素材)$/ }).click();
    const library = this.library;
    await library.waitFor({ state: 'visible' });
    const folders = library.getByRole('navigation', { name: '素材文件夹' });
    const entry = folders.getByRole('button').filter({
      has: this.page.getByText(folder, { exact: true }),
    });
    await entry.first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {
      throw new Error(`优云素材库找不到文件夹「${folder}」`);
    });
    if (await entry.count() !== 1) throw new Error(`优云素材库有多个「${folder}」文件夹`);
    const type = library.getByRole('tab', { name: /^全部类型/ });
    const origin = library.getByRole('tab', { name: /^本地上传/ });
    if (await type.getAttribute('aria-selected') !== 'true') await type.click();
    if (await origin.getAttribute('aria-selected') !== 'true') await origin.click();
    if (await entry.getAttribute('aria-current') !== 'page') await entry.click();
    // The picker starts loading in an effect after rendering the selected tabs.
    await this.page.evaluate(() => new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))));
    return library;
  }

  async loadLibrary(library) {
    await library.locator('.library-picker__grid, .library-picker__state:not(.studio-loading)').first()
      .waitFor({ state: 'visible', timeout: 20000 });
    for (let i = 0; i < 120; i++) {
      await library.getByText('正在加载素材…', { exact: true }).waitFor({ state: 'hidden' });
      await library.getByRole('button', { name: /^正在加载更多素材/ }).waitFor({ state: 'hidden', timeout: 12000 });
      const failed = library.getByRole('button', { name: '加载失败，点击重试', exact: true });
      if (await failed.isVisible()) throw new Error('优云素材分页加载失败');
      const more = library.getByRole('button', { name: /向下滚动加载更多素材|点击继续加载/ });
      if (!(await more.isVisible())) {
        const total = Number(await library.getByRole('tab', { name: /^本地上传/ }).locator('span').innerText());
        const found = await library.locator('.library-picker__name').count();
        if (total !== found) throw new Error('优云素材列表未加载完整，请重试');
        return;
      }
      if (!await more.isEnabled()) continue;
      await more.evaluate(element => element.click());
    }
    throw new Error('优云素材文件夹的分页未能加载完毕');
  }

  async withLibrary(folder, callback) {
    try {
      const library = await this.openLibrary(folder);
      await this.loadLibrary(library);
      return await callback(library);
    } finally {
      const cancel = this.library.getByRole('button', { name: '取消', exact: true });
      if (await cancel.isEnabled({ timeout: 800 }).catch(() => false)) await cancel.click();
    }
  }

  async syncAssets(project, onProgress) {
    await this.requireStudio();
    return syncProjectAssets(this.page, studioUrl, project, onProgress);
  }

  async libraryNames(folder) {
    return this.withLibrary(folder, async library => (await library.locator('.library-picker__name').allTextContents()).map(normalized));
  }

  async addReferences(folder, refs) {
    await this.withLibrary(folder, async library => {
      const cards = library.locator('.library-picker__item');
      const names = (await library.locator('.library-picker__name').allTextContents()).map(normalized);
      for (const { name } of refs) {
        const indexes = names.flatMap((candidate, index) => candidate === name ? [index] : []);
        if (indexes.length !== 1) throw new Error(`${indexes.length ? '素材重名' : '素材缺失'}：${name}`);
        const card = cards.nth(indexes[0]);
        if (await card.getAttribute('aria-disabled') === 'true') throw new Error(`素材暂时不可选：${name}`);
        await card.click();
        if (await card.getAttribute('aria-pressed') !== 'true') throw new Error(`没有选中 ${name}`);
      }
      const limitError = this.page.getByText(/^(?:.+(?:尺寸为|宽高比须在)|全能参考最多|(?:图片|视频|音频)参考(?:最多|合计不能超过))/)
        .filter({ visible: true }).first();
      await library.getByRole('button', { name: /^加入参考位/ }).click();
      await Promise.race([
        library.waitFor({ state: 'hidden', timeout: 12000 }).catch(() => {
          throw new Error('优云未将所选素材加入参考位，请检查网页上的素材提示');
        }),
        limitError.waitFor({ state: 'visible', timeout: 12500 }).then(async () => {
          throw new Error(await readText(limitError));
        }),
      ]);
    });

    const labels = await this.form.locator('.ref-chip__preview').evaluateAll(items =>
      items.map(item => item.getAttribute('aria-label')));
    if (labels.length !== refs.length || refs.some(({ kind, name }) =>
      !labels.some(label => {
        const [, actualKind, actualName] = label.match(/^查看(图片|视频|音频)\d+详情[：:](.*)$/) ?? [];
        return actualKind === referenceKinds[kind] && actualName && normalized(actualName) === name;
      }))) throw new Error('网页参考位中的素材与分镜清单不符');
  }

  async selectTrailingSpace() {
    await this.editor.evaluate(element => {
      element.focus();
      const range = document.createRange();
      const last = element.lastChild;
      if (last?.nodeType === Node.TEXT_NODE && last.nodeValue === ' ') {
        range.setStart(last, 0);
        range.setEnd(last, 1);
      } else {
        range.selectNodeContents(element);
        range.collapse(false);
      }
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
  }

  async writePrompt(parts) {
    await this.editor.focus();
    const mentions = this.form.getByRole('listbox', { name: '引用参考素材', exact: true });
    const tokens = this.editor.locator('[data-prompt-image]');
    const expected = [];
    for (const part of parts) {
      if (part.text !== undefined) {
        if (part.text) {
          await this.editor.evaluate((element, text) => {
            const clipboardData = new DataTransfer();
            clipboardData.setData('text/plain', text);
            element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
          }, part.text);
        }
        continue;
      }
      const { ref } = part;
      await this.page.keyboard.insertText('@');
      await mentions.waitFor({ state: 'visible' });
      const names = await mentions.getByRole('option').locator('small').allTextContents();
      const indexes = names.flatMap((name, index) => normalized(name) === ref.name ? [index] : []);
      if (indexes.length !== 1) throw new Error(`@ 菜单无法唯一定位 ${ref.name}`);
      await mentions.getByRole('option').nth(indexes[0]).evaluate(option => option.click());
      await mentions.waitFor({ state: 'hidden' });
      const token = tokens.nth(expected.length);
      const label = await token.getAttribute('aria-label');
      if (!label || !expectedRefLabel(ref).test(label) ||
        normalized(label.replace(expectedRefLabel(ref), '')) !== ref.name) {
        throw new Error(`网页未正确插入 @ 引用：${ref.name}`);
      }
      expected.push(await token.getAttribute('data-prompt-image'));
      await this.selectTrailingSpace();
    }
    const value = await this.editor.evaluate(element => [...element.childNodes].map(node => {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent;
      if (node.nodeName === 'BR') return node.hasAttribute('data-prompt-tail') ? '' : '\n';
      return node.getAttribute('data-prompt-image') ?? node.innerText;
    }).join(''));
    let index = 0;
    const target = parts.map(part => part.text ?? expected[index++]).join('');
    if (value.trim() !== target.trim()) throw new Error('网页编辑器中的提示词与分镜文件不一致');
    await this.editor.press('Escape');
  }

  async fillShot(folder, shot, settings, aliases = {}) {
    if (Object.keys(aliases).length) {
      const mapRef = ref => Object.hasOwn(aliases, ref.name) ? { ...ref, name: aliases[ref.name] } : ref;
      shot = {
        ...shot,
        refs: shot.refs.map(mapRef),
        parts: shot.parts.map(part => part.ref ? { ref: mapRef(part.ref) } : part),
      };
    }
    await this.setDuration(shot.seconds);
    await this.clearEditor();
    if (settings.mode === '全能参考') {
      await this.clearReferences();
      await this.addReferences(folder, shot.refs).catch(error => {
        throw new Error(`选择参考素材失败。 ${error.message}`);
      });
    }
    await this.writePrompt(shot.parts).catch(error => {
      throw new Error(`填写提示词和引用失败。 ${error.message}`);
    });
    await this.assertSettings(settings, shot.seconds);
  }

  async points() {
    const number = (await readText(this.form.locator('.video-price-number'))).replace(/,/g, '');
    return /^\d+(?:\.\d+)?$/.test(number) ? Number(number) : null;
  }

  async submit(expectedCount, beforeClick, afterClick) {
    await this.requireStudio();
    const accepted = this.page.getByText(success);
    const declined = this.page.getByText(knownDecline);
    await Promise.all([accepted, declined].map(item => item.first().waitFor({ state: 'hidden', timeout: 5000 })));
    const button = this.submitButton;
    await button.click({ trial: true, timeout: 12000 });
    await beforeClick();
    await button.click({ timeout: 3500 });
    afterClick?.();
    const alert = accepted.or(declined).first();
    await alert.waitFor({ state: 'visible', timeout: 45000 }).catch(() => {
      throw new Error('点击创作后未收到明确回执，请到优云「任务」核对');
    });
    const message = await readText(alert);
    const result = message.match(success);
    if (!result) return { status: 'rejected', message };
    const acceptedCount = Number(result[1]);
    if (acceptedCount !== expectedCount) return { status: 'uncertain', message };
    return { status: 'submitted', message, acceptedCount };
  }
}
