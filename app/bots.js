const intervals = { 30: '30분', 60: '1시간', 180: '3시간', 360: '6시간' };

function bindProactive(form, store, bot) {
  const saved = bot.proactive || { enabled: false, start: '09:00', end: '23:00', intervalMinutes: 60, dailyLimit: 3, instructions: '', threadId: '' };
  const { proactiveEnabled: toggle, proactiveMode: mode, proactiveStart: start, proactiveEnd: end, proactiveInterval: interval,
    proactiveLimit: limit, proactiveInstructions: instructions, proactiveThreadId: target } = form.elements;
  const body = form.querySelector('[data-proactive-body]');
  const hours = form.querySelector('[data-proactive-hours]');
  const summary = form.querySelector('[data-proactive-summary]');
  const hint = form.querySelector('[data-proactive-hint]');
  const memory = form.querySelector('[data-memory]');
  if (!bot.id) hint.after(memory);
  toggle.checked = saved.enabled;
  mode.value = saved.mode || 'assistant';
  start.value = saved.start;
  end.value = saved.end;
  interval.value = saved.intervalMinutes;
  limit.value = saved.dailyLimit;
  instructions.value = saved.instructions;
  const sync = () => {
    body.hidden = body.disabled = !toggle.checked;
    toggle.setAttribute('aria-expanded', String(toggle.checked));
    const a = start.value, b = end.value;
    const range = !a || !b ? '시간 미지정' : a === b ? '24시간' : `${a}–${a > b ? '다음 날 ' : ''}${b}`;
    const social = mode.value === 'conversation';
    memory.hidden = !bot.id && !social;
    summary.textContent = toggle.checked ? `${range} · 하루 최대 ${limit.value}회` : '알림을 받거나 장기 기억을 바탕으로 대화를 이어갑니다.';
    hint.textContent = social
      ? '장기 기억에 있는 주제로만 질문하거나 제안합니다. 기억이 비어 있으면 연락하지 않고, 답장이 없으면 더 오래 기다립니다.'
      : '일정이나 할 일처럼 지금 알려줄 내용이 있을 때만 연락합니다.';
    form.querySelector('[data-interval-label]').textContent = social ? '기본 간격' : '확인 간격';
    instructions.placeholder = social ? '예: 기억해 둔 목표에 대해 다음 단계가 떠오르면 짧게 제안해 줘.' : '예: 대화에서 정한 마감이 하루 남았을 때 알려 줘.';
    hours.textContent = a > b && b ? `Mac 시간 기준 · 다음 날 ${b}까지` : 'Mac 시간 기준 · 시작과 종료가 같으면 24시간';
  };
  toggle.onchange = () => {
    sync();
    if (toggle.checked) form.querySelector('[data-proactive]').scrollIntoView({ block: 'nearest' });
  };
  for (const el of [mode, start, end, limit]) el.oninput = sync;
  sync();

  let signature;
  const showChats = () => {
    const chats = bot.id ? [...store.s.threads.values()].filter((t) => t.personal && t.botId === bot.id && !t.archived)
      .sort((a, b) => b.updatedAt - a.updatedAt).map((t) => [t.id, t.name || t.preview?.slice(0, 60) || '새 대화']) : [];
    const next = JSON.stringify(chats);
    if (signature === next) return;
    const selected = signature === undefined ? saved.threadId : target.value;
    signature = next;
    const options = chats.map(([id, name]) => new Option(name, id));
    // Never silently redirect a pinned reminder to another conversation.
    if (selected && !chats.some(([id]) => id === selected)) options.push(new Option('사용할 수 없는 대화 · 다시 선택하세요', selected));
    target.replaceChildren(new Option('최근 대화 (자동)', ''), ...options);
    target.value = selected;
  };
  const read = () => ({
    enabled: toggle.checked, mode: mode.value, start: start.value || saved.start, end: end.value || saved.end,
    intervalMinutes: Number(interval.value), dailyLimit: Number(limit.value), instructions: instructions.value, threadId: target.value,
  });
  return { read, sync, showChats };
}

// Keep the editor outside the dashboard's render loop: incoming messages must not reset a form or its selection.
export async function editBot(store, botId) {
  const bot = botId ? await store.botSettings(botId) : { name: '', icon: '🤖', role: '', model: '', effort: '' };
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
        <label data-memory>장기 기억<textarea class="input" name="memory" rows="${botId ? 5 : 3}" placeholder="예: 다음 달 첫 10km 대회를 준비하고 있다."></textarea></label>
        <small>역할과 기억은 이 봇의 모든 대화에서 공유합니다. 대화 기록은 각각 따로 보관합니다.</small>
        <section class="mc-bot-proactive" data-proactive>
          <label class="mc-bot-proactive-toggle">
            <span class="mc-bot-proactive-head">
              <strong id="bot-proactive-heading">먼저 말 걸기</strong>
              <small data-proactive-summary></small>
            </span>
            <input type="checkbox" role="switch" class="mc-bot-proactive-switch" name="proactiveEnabled" aria-controls="bot-proactive-body" aria-expanded="false">
          </label>
          <fieldset id="bot-proactive-body" class="mc-bot-proactive-body" data-proactive-body aria-labelledby="bot-proactive-heading" hidden disabled>
            <div class="mc-bot-proactive-group">
              <div class="mc-bot-proactive-row">
                <label>연락 방식
                  <select class="input" name="proactiveMode" aria-describedby="bot-proactive-hint">
                    <option value="assistant">비서 알림</option>
                    <option value="conversation">자율 대화</option>
                  </select>
                </label>
                <label>대상 대화<select class="input" name="proactiveThreadId"></select></label>
              </div>
              <small id="bot-proactive-hint" data-proactive-hint></small>
            </div>
            <div class="mc-bot-proactive-group">
              <div class="mc-bot-proactive-row">
                <label>시작 시간<input class="input" type="time" name="proactiveStart" required></label>
                <label>종료 시간<input class="input" type="time" name="proactiveEnd" required></label>
              </div>
              <small data-proactive-hours></small>
            </div>
            <div class="mc-bot-proactive-row">
              <label><span data-interval-label></span>
                <select class="input" name="proactiveInterval">
                  ${Object.entries(intervals).map(([m, label]) => `<option value="${m}">${label}</option>`).join('')}
                </select>
              </label>
              <label>하루 최대
                <select class="input" name="proactiveLimit">
                  ${Array.from({ length: 10 }, (_, i) => `<option value="${i + 1}">${i + 1}회</option>`).join('')}
                </select>
              </label>
            </div>
            <label>언제 말을 걸까요? (선택)
              <textarea class="input" name="proactiveInstructions" rows="3" maxlength="2000"></textarea>
            </label>
            <small>선택한 대화와 기억, 현재 시각을 참고합니다. 웹 검색이나 도구 실행은 하지 않습니다. 확인할 때마다 모델 사용량이 발생하며, 푸시를 켠 기기에는 메시지가 올 때만 알립니다.</small>
          </fieldset>
        </section>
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
  const proactive = bindProactive(form, store, bot);
  let busy = false, result = null;
  for (const name of ['name', 'icon', 'role', 'memory']) field(name).value = bot[name] || '';
  const showEfforts = (value) => {
    const model = store.s.models.find((m) => m.id === models.value);
    const levels = (model?.supportedReasoningEfforts || []).map((e) => typeof e === 'string' ? e : e?.reasoningEffort).filter(Boolean);
    // Keep saved settings intact while OpenCode is still loading the model catalog.
    if (!model && models.value && value) levels.push(value);
    const label = levels.length ? '기본' : !models.value ? '모델 선택 후' : model ? '지원 안 함' : '확인 불가';
    effort.replaceChildren(new Option(label, ''), ...levels.map((level) => new Option(level, level)));
    effort.value = levels.includes(value) ? value : '';
    effort.disabled = busy || !levels.length;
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
  const syncFromStore = () => { showModels(); proactive.showChats(); };
  models.onchange = () => showEfforts('');
  syncFromStore();
  const unsubscribe = store.subscribe(syncFromStore);
  field('name').autofocus = !matchMedia('(pointer: coarse)').matches;
  const remove = form.querySelector('[data-remove]');
  const cancel = form.querySelector('[data-cancel]');
  const submit = form.querySelector('[type=submit]');
  const error = form.querySelector('[role=alert]');
  const confirm = form.querySelector('.mc-bot-remove');
  const canDelete = botId && botId !== 'default';
  remove.hidden = !canDelete;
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
        const schedule = proactive.read();
        const saved = await store.saveBot({ name, icon, role, model: models.value, effort: effort.value, proactive: schedule,
          ...((botId || (schedule.enabled && schedule.mode === 'conversation')) && { memory: field('memory').value }),
          ...(botId && { botId, revision: bot.revision }) });
        result = botId ? { updated: botId } : { created: saved.id };
      }
      el.close();
    } catch (e) {
      error.textContent = e?.message || '봇 설정을 저장하지 못했습니다';
      error.hidden = false;
      for (const control of form.elements) control.disabled = false;
      busy = false;
      showEfforts(effort.value);
      proactive.sync();
    }
  };
  const closed = new Promise((resolve) => { el.onclose = () => { unsubscribe(); el.remove(); resolve(result); }; });
  document.querySelector('.mc').append(el);
  el.showModal();
  return closed;
}
