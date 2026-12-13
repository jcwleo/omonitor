// Keep the editor outside the dashboard's render loop: incoming messages must not reset a form or its selection.
export async function editBot(store, botId) {
  const bot = botId ? await store.botSettings(botId) : { name: '', icon: '🤖', role: '', model: '' };
  const el = document.createElement('dialog');
  el.className = 'mc-bot-editor mc-new-session';
  el.setAttribute('aria-labelledby', 'bot-heading');
  el.innerHTML = `
    <form>
      <header class="mc-form-head"><strong id="bot-heading">${botId ? '봇 설정' : '봇 추가'}</strong>
        <button type="button" class="mc-dismiss" aria-label="닫기">×</button>
      </header>
      <div class="mc-bot-fields">
        <div class="mc-bot-identity">
          <label>아이콘<input class="input" name="icon" maxlength="16" autocomplete="off" required></label>
          <label>봇 이름<input class="input" name="name" placeholder="예: 리서처" maxlength="64" autocomplete="off" required></label>
        </div>
        <label>역할과 지침<textarea class="input" name="role" rows="5" placeholder="예: 자료를 조사하고, 출처와 함께 핵심만 정리해 줘." required></textarea></label>
        <div class="mc-bot-model">
          <label>새 대화의 기본 모델<select class="input" name="model"><option value="">OpenCode 기본 모델</option></select></label>
          <label>추론 강도<select class="input" name="effort"></select></label>
        </div>
        <label data-memory>장기 기억<textarea class="input" name="memory" rows="5"></textarea></label>
        <small>역할과 기억은 이 봇의 모든 대화에서 공유합니다. 대화 기록은 각각 따로 보관합니다.</small>
      </div>
      <div class="mc-bot-remove" hidden>
        <strong>봇을 삭제할까요?</strong>
        <p>봇과 대화가 목록에서 사라집니다. 컴퓨터의 파일과 OpenCode 대화 기록은 지우지 않습니다.</p>
      </div>
      <div role="alert" hidden></div>
      <footer class="mc-form-actions">
        <button type="button" class="btn btn-secondary" data-remove>봇 삭제</button>
        <button type="button" class="btn btn-secondary" data-cancel>취소</button>
        <button type="submit" class="btn btn-primary">${botId ? '저장' : '만들기'}</button>
      </footer>
    </form>`;
  const form = el.querySelector('form');
  const field = (name) => form.elements.namedItem(name);
  const models = field('model'), effort = field('effort');
  for (const name of ['name', 'icon', 'role', 'memory']) field(name).value = bot[name] || '';
  const showEfforts = (value) => {
    const model = store.s.models.find((m) => m.id === models.value);
    const levels = (model?.supportedReasoningEfforts || []).map((e) => typeof e === 'string' ? e : e?.reasoningEffort).filter(Boolean);
    // Keep saved settings intact while OpenCode is still loading the model catalog.
    if (!model && models.value && value) levels.push(value);
    const label = levels.length ? '기본' : !models.value ? '모델 선택 후' : model ? '지원 안 함' : '확인 불가';
    effort.replaceChildren(new Option(label, ''), ...levels.map((level) => new Option(level, level)));
    effort.value = levels.includes(value) ? value : '';
    effort.disabled = !levels.length;
  };
  let catalog;
  const showModels = () => {
    if (catalog === store.s.models) return;
    const selected = catalog ? models.value : bot.model;
    const level = catalog ? effort.value : bot.effort;
    catalog = store.s.models;
    models.length = 1;
    for (const m of catalog) {
      const provider = m.id.includes('/') ? ` · ${m.id.split('/')[0]}` : '';
      models.add(new Option(`${m.displayName || m.id}${provider}`, m.id));
    }
    if (selected && !catalog.some((m) => m.id === selected)) models.add(new Option(selected, selected));
    models.value = selected;
    showEfforts(level);
  };
  models.onchange = () => showEfforts('');
  showModels();
  const unsubscribe = store.subscribe(showModels);
  field('name').autofocus = !matchMedia('(pointer: coarse)').matches;
  form.querySelector('[data-memory]').hidden = !botId;
  const remove = form.querySelector('[data-remove]');
  const cancel = form.querySelector('[data-cancel]');
  const submit = form.querySelector('[type=submit]');
  const error = form.querySelector('[role=alert]');
  const confirm = form.querySelector('.mc-bot-remove');
  const canDelete = botId && botId !== 'default';
  remove.hidden = !canDelete;
  let busy = false, result = null;
  const askDelete = (ask) => {
    confirm.hidden = !ask;
    form.querySelector('.mc-bot-fields').hidden = ask;
    error.hidden = true;
    remove.hidden = ask || !canDelete;
    submit.textContent = ask ? '삭제' : '저장';
    submit.formNoValidate = ask;
    submit.classList.toggle('mc-delete', ask);
    (ask ? cancel : remove).focus();
  };
  remove.onclick = () => askDelete(true);
  cancel.onclick = () => confirm.hidden ? el.close() : askDelete(false);
  form.querySelector('.mc-dismiss').onclick = () => el.close();
  el.oncancel = (e) => { if (busy) e.preventDefault(); };
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    error.hidden = true;
    for (const control of form.elements) control.disabled = true;
    try {
      if (!confirm.hidden) {
        await store.deleteBot(botId);
        result = { deleted: botId };
      } else {
        const name = field('name').value.trim(), icon = field('icon').value.trim(), role = field('role').value;
        if (!name || !icon || !role.trim()) throw new Error('아이콘, 이름과 역할을 입력하세요.');
        const saved = await store.saveBot({ name, icon, role, model: models.value, effort: effort.value,
          ...(botId && { botId, memory: field('memory').value, revision: bot.revision }) });
        result = botId ? { updated: botId } : { created: saved.id };
      }
      el.close();
    } catch (e) {
      error.textContent = e?.message || '봇 설정을 저장하지 못했습니다';
      error.hidden = false;
      for (const control of form.elements) control.disabled = false;
      showEfforts(effort.value);
      busy = false;
    }
  };
  const closed = new Promise((resolve) => { el.onclose = () => { unsubscribe(); el.remove(); resolve(result); }; });
  document.querySelector('.mc').append(el);
  el.showModal();
  return closed;
}
