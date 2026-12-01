import { probeVision } from '../core/ai-client';
import { chooseDesktopDirectory, desktop, detectFfmpeg, readFfmpegDirectory, saveFfmpegDirectory } from '../core/runtime';
import { ACTION_IDS, ACTIONS, DEFAULT_SHORTCUTS, PROTOCOLS, saveConfig, saveProtocol, saveShortcuts } from '../core/storage';
import type { Action, AIConfig, Protocol } from '../core/types';
import type { App } from './common';
import { button, element, keyLabel, query, run, sectionHeading } from './common';

export function settings(root: HTMLElement, app: App) {
  root.innerHTML = `
    ${sectionHeading('设置', '管理视觉模型连接与工作台快捷键。')}
    <div class="settings-grid">
      <section class="panel">
        <header class="panel-head"><h2>AI 视觉模型</h2></header>
        <form class="panel-body stack" id="ai-form">
          <div class="mode-tabs" aria-label="API 协议" role="group">
            <button type="button" id="protocol-openai">OpenAI 兼容</button>
            <button type="button" id="protocol-gemini">Gemini 原生</button>
          </div>
          <label class="field">API 地址<input type="url" id="ai-base-url" required></label>
          <label class="field">API Key<input type="password" id="ai-key" autocomplete="off" placeholder="本机服务可留空"></label>
          <div class="field-grid"><label class="field">视觉模型 ID<input id="ai-model" required placeholder="填写模型 ID"></label>
            <label class="field">上传长边（px）<input id="ai-upload-side" type="number" value="960" min="256" max="2048" step="1" required></label></div>
          <label class="field">额外提示<textarea id="ai-extra-prompt" rows="3" placeholder="补充角色辨识或标签要求"></textarea></label>
          <div class="row wrap"><button type="submit" class="btn plum" id="test-connection">测试连接</button>
            <button type="button" class="btn" id="cancel-connection" hidden>取消</button>
            <span id="config-status" class="muted">按协议自动保存于本机</span></div>
          <p class="muted" id="connection-result" role="status"></p>
          <p class="muted">使用 AI 时，当前帧、拼图和角色参考图会发送到所选模型服务。</p>
        </form>
      </section>
      <section class="panel shortcut-panel">
        <header class="panel-head"><h2>快捷键</h2><button class="btn" id="reset-shortcuts" type="button">恢复默认</button></header>
        <div class="shortkeys"><table>
          <thead><tr><th>操作</th><th>页面</th><th>按键</th></tr></thead><tbody id="shortcut-table"></tbody></table></div>
        <footer class="panel-foot"><p class="muted" id="shortcut-state" role="status">点击按键开始录入。相同页面内的快捷键不能重复。</p></footer>
      </section>
      ${desktop ? `
      <section class="panel">
        <header class="panel-head"><h2>桌面解码引擎（FFmpeg）</h2></header>
        <form class="panel-body stack" id="ffmpeg-form">
          <label class="field">FFmpeg 目录<input id="ffmpeg-directory" placeholder="留空时自动查找 FFmpeg 与 FFprobe"></label>
          <div class="row wrap">
            <button type="button" class="btn" id="ffmpeg-choose">选择目录</button>
            <button type="submit" class="btn plum" id="ffmpeg-detect">重新检测</button>
          </div>
          <p class="muted" id="ffmpeg-result" role="status"></p>
        </form>
      </section>` : ''}
    </div>`;
  const control = <K extends HTMLElement>(id: string): K => query<K>(root, '#' + id);
  const form = control<HTMLFormElement>('ai-form');
  const base = control<HTMLInputElement>('ai-base-url');
  const key = control<HTMLInputElement>('ai-key');
  const model = control<HTMLInputElement>('ai-model');
  const side = control<HTMLInputElement>('ai-upload-side');
  const prompt = control<HTMLTextAreaElement>('ai-extra-prompt');
  const configStatus = control('config-status');
  const test = control<HTMLButtonElement>('test-connection');
  const cancel = control<HTMLButtonElement>('cancel-connection');
  const result = control('connection-result');
  const shortcutStatus = control('shortcut-state');
  const table = control('shortcut-table');
  let testing: AbortController | null = null;
  let editing: Action | null = null;

  function renderProtocol(): void {
    const protocol = app.state.protocol;
    for (const entry of PROTOCOLS) control('protocol-' + entry).setAttribute('aria-pressed', String(entry === protocol));
    const config = app.state.configs[protocol];
    base.value = config.baseUrl;
    key.value = config.key;
    model.value = config.model;
    side.value = String(config.uploadSide);
    prompt.value = config.extraPrompt;
    configStatus.textContent = '按协议自动保存于本机';
  }

  function storeForm(): void {
    const protocol = app.state.protocol;
    const config: AIConfig = { baseUrl: base.value, key: key.value, model: model.value,
      uploadSide: side.validity.valid ? side.valueAsNumber : app.state.configs[protocol].uploadSide, extraPrompt: prompt.value };
    saveConfig(protocol, config);
    app.state.configs = { ...app.state.configs, [protocol]: config };
    configStatus.textContent = side.validity.valid ? '已保存本协议配置' : '上传长边须为 256–2048 的整数';
  }

  function selectProtocol(protocol: Protocol): void {
    storeForm();
    testing?.abort();
    saveProtocol(protocol);
    app.state.protocol = protocol;
    renderProtocol();
    result.textContent = '';
  }

  function renderKeys(focus: Action | null): void {
    table.replaceChildren(...ACTION_IDS.map(action => {
      const { label, scope } = ACTIONS[action];
      const row = element('tr', '', '');
      const cell = element('td', '', '');
      const record = button('shortcut-' + action, editing === action ? '按下新键…' : keyLabel(app.state.shortcuts[action]), 'key-record');
      record.setAttribute('aria-label', `修改${label}快捷键`);
      record.setAttribute('aria-pressed', String(editing === action));
      record.onclick = () => {
        editing = editing === action ? null : action;
        shortcutStatus.className = 'muted';
        shortcutStatus.textContent = editing ? `为「${label}」按一个键，Esc 取消。` : '录入已取消。';
        renderKeys(action);
      };
      record.onkeydown = event => {
        if (editing !== action || event.code === 'Tab') return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        const code = event.code;
        if (code === 'Escape') {
          editing = null;
          shortcutStatus.textContent = '录入已取消。';
        } else if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey
          || !/^(?:Key[A-Z]|Digit\d|Arrow(?:Left|Right|Up|Down)|Space|BracketLeft|BracketRight|Comma|Period|Slash|Semicolon|Quote|Minus|Equal)$/.test(code)) {
          shortcutStatus.className = 'error-text';
          shortcutStatus.textContent = '请使用单个字母、数字、方向键、空格或常见标点。';
          return;
        } else {
          const clash = ACTION_IDS.find(other => other !== action && ACTIONS[other].scope === scope && app.state.shortcuts[other] === code);
          if (clash) {
            shortcutStatus.className = 'error-text';
            shortcutStatus.textContent = `按键冲突，${keyLabel(code)} 已用于「${ACTIONS[clash].label}」。`;
            return;
          }
          const keys = { ...app.state.shortcuts, [action]: code };
          saveShortcuts(keys);
          app.state.shortcuts = keys;
          editing = null;
          shortcutStatus.className = 'muted';
          shortcutStatus.textContent = `已将「${label}」设为 ${keyLabel(code)}。`;
        }
        renderKeys(action);
      };
      cell.append(record);
      row.append(element('td', '', label), element('td', 'muted', scope), cell);
      return row;
    }));
    if (focus) control<HTMLButtonElement>('shortcut-' + focus).focus();
  }

  for (const protocol of PROTOCOLS) control<HTMLButtonElement>('protocol-' + protocol).onclick = () => selectProtocol(protocol);
  for (const field of [base, key, model, side, prompt]) field.oninput = storeForm;
  form.onsubmit = event => {
    event.preventDefault();
    if (testing) return;
    run(app, async () => {
      storeForm();
      const protocol = app.state.protocol;
      const config = app.state.configs[protocol];
      const controller = new AbortController();
      testing = controller;
      test.disabled = true;
      cancel.hidden = false;
      result.className = 'muted';
      result.textContent = '正在发送视觉探测请求…';
      try {
        await probeVision({ protocol, config, signal: controller.signal });
        result.textContent = '连接成功，模型已返回视觉响应。';
      } catch (error) {
        if (protocol === app.state.protocol) {
          result.className = controller.signal.aborted ? 'muted' : 'error-text';
          result.textContent = controller.signal.aborted ? '连接测试已取消。' : error instanceof Error ? error.message : String(error);
        }
      } finally {
        testing = null;
        test.disabled = false;
        cancel.hidden = true;
      }
    });
  };
  cancel.onclick = () => testing?.abort();
  control<HTMLButtonElement>('reset-shortcuts').onclick = () => {
    const keys = { ...DEFAULT_SHORTCUTS };
    saveShortcuts(keys);
    app.state.shortcuts = keys;
    editing = null;
    renderKeys(null);
    shortcutStatus.className = 'muted';
    shortcutStatus.textContent = '已恢复默认快捷键。';
  };

  let refreshEngine: (() => void) | null = null;
  if (desktop) {
    const engineForm = control<HTMLFormElement>('ffmpeg-form');
    const directory = control<HTMLInputElement>('ffmpeg-directory');
    const choose = control<HTMLButtonElement>('ffmpeg-choose');
    const detect = control<HTMLButtonElement>('ffmpeg-detect');
    const engineResult = control('ffmpeg-result');
    directory.value = readFfmpegDirectory();
    let checked = false;
    async function checkEngine(path: string): Promise<void> {
      choose.disabled = detect.disabled = directory.disabled = true;
      engineResult.className = 'muted';
      engineResult.textContent = '正在探测 FFmpeg 与 FFprobe…';
      try {
        const result = await detectFfmpeg(path);
        checked = true;
        engineResult.className = result.available ? 'muted' : 'error-text';
        engineResult.textContent = result.available
          ? `已就绪 · FFmpeg ${result.version} · ${result.ffmpegPath}`
          : result.detail;
      } catch (error) {
        engineResult.className = 'error-text';
        engineResult.textContent = String(error);
        throw error;
      } finally {
        choose.disabled = detect.disabled = directory.disabled = false;
      }
    }
    engineForm.onsubmit = event => {
      event.preventDefault();
      run(app, async () => {
        saveFfmpegDirectory(directory.value);
        await checkEngine(directory.value);
      });
    };
    choose.onclick = () => run(app, async () => {
      const path = await chooseDesktopDirectory('选择 FFmpeg 目录');
      if (path === null) return;
      directory.value = path;
      saveFfmpegDirectory(path);
      await checkEngine(path);
    });
    refreshEngine = () => {
      if (!checked && !detect.disabled) run(app, () => checkEngine(directory.value));
    };
  }
  renderProtocol();
  renderKeys(null);
  return () => { editing = null; renderKeys(null); refreshEngine?.(); };
}
