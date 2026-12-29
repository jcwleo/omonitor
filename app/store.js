// Store — turns SessionClient events into view state. Pure helpers (replayTodos, parseTasks,
// activity, columnOf, viewSession, viewItems) are exported so UI and tests can reuse them.
const M = 60000;
export const COLS = [
  { key: 'working', label: '작업 중', color: 'var(--acc)' },
  { key: 'input', label: '입력 필요', color: 'var(--warn)' },
  { key: 'idle', label: '대기', color: 'var(--idle)' },
  { key: 'error', label: '오류', color: 'var(--err)' },
  { key: 'archived', label: '보관', color: 'var(--arch)' },
];
const COL = Object.fromEntries(COLS.map((c) => [c.key, c]));

export const dur = (ms) => {
  ms = Math.max(0, ms);
  const m = Math.floor(ms / M);
  if (m < 1) return `${Math.floor(ms / 1000)}초`;
  if (m < 60) return `${m}분`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}시간 ${m % 60}분`;
  return `${Math.floor(h / 24)}일`;
};
export const ago = (ms) => (ms < 60000 ? `${Math.max(1, Math.floor(ms / 1000))}초 전` : `${dur(ms)} 전`);
// Wall-clock time of a message: "오후 2:32" today, with the date on other days (and the year in other years). The
// formatters are made once: toLocaleTimeString builds a new one on every call, and the timeline has a time per turn.
const TIME_FMT = new Intl.DateTimeFormat('ko-KR', { hour: 'numeric', minute: '2-digit' });
const DAY_FMT = new Intl.DateTimeFormat('ko-KR', { month: 'long', day: 'numeric' });
const YEAR_DAY_FMT = new Intl.DateTimeFormat('ko-KR', { year: 'numeric', month: 'long', day: 'numeric' });
export function clock(ms, now) {
  const d = new Date(ms), n = new Date(now);
  const time = TIME_FMT.format(d);
  if (d.toDateString() === n.toDateString()) return time;
  return `${(d.getFullYear() !== n.getFullYear() ? YEAR_DAY_FMT : DAY_FMT).format(d)} ${time}`;
}
export const proj = (cwd = '') => cwd.split('/').filter(Boolean).pop() || cwd;
export const shortPath = (p = '') => p.replace(/^\/Users\/[^/]+/, '~');
// A session's project is its repo, so sessions started inside a worktree folder join the repo's other sessions; a folder
// outside git is a project of its own.
export const projOf = (T) => T.git?.repoName || proj(T.cwd);
const textOf = (it) => (it.contentItems || []).map((c) => c.text).filter(Boolean).join('\n');

// ── wire normalization ──
// A timestamp in Unix seconds (floats) is taken as such; every view here works in milliseconds.
const toMs = (v) => (typeof v === 'number' && v > 0 && v < 1e12 ? Math.round(v * 1000) : v);
// fileChange kinds arrive as { type: 'add' | 'delete' | 'update' }; the views compare plain strings.
const normChanges = (changes) => (Array.isArray(changes) ? changes.map((c) => (c && c.kind && typeof c.kind === 'object' ? { ...c, kind: c.kind.type || 'update' } : c)) : changes);
const normItem = (i) => (i && i.type === 'fileChange' ? { ...i, changes: normChanges(i.changes) } : i);
const normTurns = (turns) => (turns || []).map((u) => ({ ...u, items: (u.items || []).map(normItem) }));
// History wins, unless live notifications already carry more items for the same turn.
// File history defines membership and order; turns outside its window or branch must not return.
function mergeTurns(hist, live, includeUnseen = true) {
  const byId = new Map((live || []).map((u) => [u.id, u]));
  const out = hist.map((h) => {
    const l = byId.get(h.id);
    byId.delete(h.id);
    return l && (l.items || []).length > (h.items || []).length ? l : h;
  });
  return includeUnseen ? [...out, ...byId.values()] : out;
}
// A running turn that a background result woke (no user message of its own) is also the tail of the file's last turn.
// Tool call ids are the same in both; the agent text just before the first shared call belongs to that same reply.
function withoutLiveTail(fileTurn, live) {
  const ids = new Set(live.items.map((i) => i.id));
  const texts = new Set(live.items.filter((i) => i.type === 'agentMessage').map((i) => i.text));
  let cut = fileTurn.items.findIndex((i) => ids.has(i.id));
  if (cut < 0) cut = fileTurn.items.length;
  while (cut > 0 && fileTurn.items[cut - 1].type === 'agentMessage' && texts.has(fileTurn.items[cut - 1].text)) cut--;
  return { ...fileTurn, items: fileTurn.items.slice(0, cut) };
}
// A prompt sent just before its run starts is already in the file history (opencode2 stores it on delivery) while the
// live turn does not exist yet, so the history shows it in a file turn of its own. When the live copy arrives (same
// item id), the file copy goes, and a file turn left empty with it.
export function withoutFileCopy(turns, live, itemId) {
  const copy = (u) => u !== live && u.id.startsWith('file-') && (u.items || []).some((x) => x.id === itemId);
  if (!turns.some(copy)) return turns;
  return turns.map((u) => (copy(u) ? { ...u, items: u.items.filter((x) => x.id !== itemId) } : u)).filter((u) => u === live || !u.id.startsWith('file-') || u.items.length);
}
const isEmptyReasoning = (i) => i.type === 'reasoning' && ![...(i.summary || []), ...(i.content || [])].some((s) => String(s || '').trim());

// ── todo replay ──
// opencode2's todowrite replaces the whole list each call, every item with a status, and has no phases.
const WRITE_STATUS = { pending: 'pending', in_progress: 'in_progress', completed: 'completed', cancelled: 'abandoned' };
const writtenTodos = (a) => (a.todos.length ? [{ name: '할 일', tasks: a.todos.map((t) => ({ text: String(t?.content ?? ''), status: WRITE_STATUS[t?.status] || 'pending' })) }] : []);
export function replayTodos(items) {
  let phases = null;
  for (const it of items) {
    if (it.type !== 'dynamicToolCall' || it.tool !== 'todowrite') continue;
    let a = it.arguments;
    if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = null; } }
    // A call still streaming its input has no list yet.
    if (Array.isArray(a?.todos)) phases = writtenTodos(a);
  }
  return phases && { phases };
}
// A write replaces the entire list (including an explicit clear). Store updates replace u.items,
// so a token in the current turn never requires replaying tools from earlier turns.
const turnTodos = new WeakMap();
export function sessionTodos(T) {
  for (let i = (T.turns?.length || 0) - 1; i >= 0; i--) {
    const items = T.turns[i].items;
    if (!items?.length) continue;
    if (!turnTodos.has(items)) turnTodos.set(items, replayTodos(items));
    const todo = turnTodos.get(items);
    if (todo) return todo;
  }
  return null;
}
export function todoSummary(todo) {
  if (!todo || !todo.phases.length) return null;
  const tasks = todo.phases.flatMap((p) => p.tasks).filter((t) => t.status !== 'abandoned');
  const done = tasks.filter((t) => t.status === 'completed').length;
  const cur = todo.phases.flatMap((p) => p.tasks.map((t) => ({ ...t, phase: p.name }))).find((t) => t.status === 'in_progress')
    || todo.phases.flatMap((p) => p.tasks.map((t) => ({ ...t, phase: p.name }))).find((t) => t.status === 'pending');
  return { done, total: tasks.length, phase: cur?.phase ?? todo.phases[todo.phases.length - 1].name, current: cur?.text ?? '모두 완료' };
}

// ── subagents (thread/agents/updated, the backend's meta) — every field optional ──
export function parseTasks(data) {
  const list = Array.isArray(data) ? data : Array.isArray(data?.tasks) ? data.tasks : [];
  return list.filter((t) => t && typeof t === 'object').map((t, i) => {
    const live = t.live_progress && typeof t.live_progress === 'object' ? t.live_progress : null;
    const state = t.error_message ? 'error' : live ? 'running' : t.final_response ? 'done' : 'queued';
    return {
      // A name that is only the task id says nothing about the work; task_summary does.
      id: String(t.task_id ?? t.name ?? i), name: String((t.name !== t.task_id && t.name) || t.task_summary || t.description || t.agent_type || '작업'),
      summary: t.task_summary ? String(t.task_summary) : '', type: String(t.agent_type ?? t.category ?? 'agent'), category: t.category ? String(t.category) : '',
      model: t.model ? String(t.model) : '', childId: t.child_session_id ? String(t.child_session_id) : null, via: t.via ? String(t.via) : '',
      cost: Number(t.cost_usd) > 0 ? Number(t.cost_usd) : 0,
      estimated: Number.isFinite(t.estimated_usd) && t.estimated_usd > 0 ? t.estimated_usd : 0,
      activity: live?.activity ? String(live.activity) : '', tool: live?.current_tool ? String(live.current_tool) : '', startedAt: Number(live?.started_at) || null,
      final: t.final_response ? String(t.final_response) : '', error: t.error_message ? String(t.error_message) : '', stats: t.run_stats && typeof t.run_stats === 'object' ? t.run_stats : {}, state,
    };
  });
}

// ── derived thread facts ──
export const allItems = (T) => (T.turns || []).flatMap((u) => u.items || []);
export const currentTurn = (T) => (T.turns || []).find((u) => u.status === 'inProgress');
export function activity(T) {
  const turn = currentTurn(T);
  const live = turn ? [...turn.items].reverse().find((i) => i.status === 'inProgress') : null;
  if (live) {
    switch (live.type) {
      case 'commandExecution': return ['명령 실행 중', live.command || ''];
      case 'fileChange': return ['파일 수정 중', live.changes?.[0]?.path || ''];
      case 'mcpToolCall': return ['도구 호출 중', `${live.server || ''}.${live.tool || ''}`];
      case 'dynamicToolCall': return live.tool === 'question' ? ['답변 기다리는 중', ''] : ['도구 호출 중', live.tool || ''];
      case 'agentMessage': return ['응답 작성 중', ''];
      case 'reasoning': return ['생각 중', ''];
      case 'webSearch': return ['웹 검색 중', live.query || ''];
      case 'contextCompaction': return ['컨텍스트 압축 중', ''];
      default: return ['작업 중', live.type || ''];
    }
  }
  const st = T.status?.type;
  // A running turn with nothing in progress is waiting on the model: before its first output and between tool calls.
  if (st === 'active' && turn) return ['모델 응답 기다리는 중', ''];
  const cmds = T.commands || [];
  if (cmds.length) return [cmds.length > 1 ? `명령 ${cmds.length}개 실행 중` : '명령 실행 중', cmds[0].command || ''];
  if (st === 'active') return ['작업 중', ''];
  const runningAgents = (T.tasks || []).filter((task) => task.state === 'running').length;
  if (runningAgents && st !== 'systemError' && (T.turns || []).at(-1)?.status !== 'failed') return [`서브에이전트 ${runningAgents}개 실행 중`, ''];
  const last = (T.turns || []).at(-1);
  if (last?.status === 'failed' || st === 'systemError') {
    const cmd = [...(last?.items || [])].reverse().find((i) => i.type === 'commandExecution');
    return ['마지막 턴 실패', cmd?.command || ''];
  }
  if (last?.status === 'interrupted') return ['중단됨', ''];
  return ['대기 중', ''];
}
// Commands still running in the session's shells (backend `commands`), oldest first, for the card at the end of the timeline.
export function commandsView(T, now) {
  return [...(T.commands || [])].sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0)).map((c) => ({
    key: c.id, command: c.command || '',
    meta: [c.startedAt ? `${dur(now - c.startedAt)}째` : '', c.by, c.cwd && c.cwd !== T.cwd ? shortPath(c.cwd) : ''].filter(Boolean).join(' · '),
  }));
}
// The running turn's current step and how long it has lasted, shown once above the composer.
export function liveStatus(T, now) {
  const turn = currentTurn(T);
  if (!turn || T.status?.type !== 'active') return null;
  const [label, code] = activity(T);
  return { label, code, elapsed: turn.phaseAt ? dur(now - turn.phaseAt) : '' };
}
export function columnOf(T, reqs) {
  if (T.archived) return 'archived';
  const st = T.status?.type;
  if (reqs.length || (T.status?.activeFlags || []).some((f) => /waitingOn/.test(f))) return 'input';
  if (st === 'systemError' || (st !== 'active' && (T.turns || []).at(-1)?.status === 'failed')) return 'error';
  if (st === 'active' || T.commands?.length || (T.tasks || []).some((task) => task.state === 'running')) return 'working';
  return 'idle';
}
function diffStats(diff = '') {
  let add = 0, del = 0;
  for (const l of diff.split('\n')) { if (l.startsWith('+') && !l.startsWith('+++')) add++; else if (l.startsWith('-') && !l.startsWith('---')) del++; }
  return { add, del };
}
export function diffFiles(diff = '') {
  if (Array.isArray(diff)) return diff.map((f) => ({
    path: f.path, text: f.diff || '', isNew: f.kind === 'add', isDel: f.kind === 'delete', more: f.more,
    ...(f.add == null || f.del == null ? diffStats(f.diff) : { add: f.add, del: f.del }),
  }));
  if (!diff.trim()) return [];
  const files = [];
  let cur = null;
  for (const l of diff.split('\n')) {
    const m = l.match(/^\+\+\+ (?:b\/)?(.+)$/) || null;
    if (l.startsWith('diff --git')) { cur = { path: l.split(' b/').pop(), lines: [] }; files.push(cur); continue; }
    if (!cur && !l.trim()) continue;
    if (!cur) { cur = { path: '(unknown)', lines: [] }; files.push(cur); }
    if (m && m[1] !== '/dev/null') cur.path = m[1];
    cur.lines.push(l);
  }
  return files.filter((f) => f.lines.length).map((f) => ({ path: f.path, ...diffStats(f.lines.join('\n')), text: f.lines.join('\n'), isNew: f.lines.some((l) => l.startsWith('--- /dev/null')), isDel: f.lines.some((l) => l.startsWith('+++ /dev/null')) }));
}

const CELL = {
  completed: { bg: 'var(--acc)', bd: 'var(--acc)' },
  in_progress: { bg: 'var(--acc-tint)', bd: 'var(--acc)' },
  pending: { bg: 'transparent', bd: 'var(--line2)' },
  abandoned: { bg: 'transparent', bd: 'var(--line)' },
  failed: { bg: 'var(--err)', bd: 'var(--err)' },
};
const AG = {
  running: { color: 'var(--acc)', fill: 'var(--acc)', label: '실행 중' },
  done: { color: 'var(--fg2)', fill: 'transparent', label: '완료' },
  error: { color: 'var(--err)', fill: 'var(--err)', label: '오류' },
  queued: { color: 'var(--fg3)', fill: 'transparent', label: '대기' },
};
export const REQ_KIND = {
  'item/commandExecution/requestApproval': '명령 실행 승인',
  'item/fileChange/requestApproval': '파일 변경 승인',
  'item/tool/requestUserInput': '질문',
};
// A subagent's request waits in its top-level session with params.subagent naming the child (opencode.ts).
export function reqKind(r) {
  const p = r.params || {};
  if (r.method === 'item/tool/requestUserInput') return `${p.subagent ? '서브에이전트 ' : ''}질문 ${(p.questions || []).length}개`;
  return p.subagent ? '서브에이전트 승인' : REQ_KIND[r.method] || '승인 요청';
}

// ── branch and worktree (T.git, from the backend's git summary) ──
// One neutral pill for every kind, so it never competes with the status pill; the icon tells a worktree (accent folder)
// from the main checkout's branch.
const GIT_TONE = {
  wt: { fg: 'var(--fg)', icon: 'var(--acc-fg)', bg: 'var(--sel)', bd: 'transparent' },
  main: { fg: 'var(--fg2)', icon: 'var(--fg3)', bg: 'var(--sel)', bd: 'transparent' },
  detached: { fg: 'var(--fg2)', icon: 'var(--warn)', bg: 'var(--sel)', bd: 'transparent' },
  removed: { fg: 'var(--fg3)', icon: 'var(--fg3)', bg: 'transparent', bd: 'var(--line2)' },
};
const lastSeg = (p = '') => p.split('/').filter(Boolean).pop() || p;
export const worktreeLabel = (w, root) => (w.main ? '기본 체크아웃' : root && w.path.startsWith(`${root}/`) ? w.path.slice(root.length + 1) : shortPath(w.path));
export function gitView(T) {
  const g = T.git;
  if (!g) return { hasGit: false, noGit: true, gitLabel: '', gitTitle: '', gitAB: '', hasGitAB: false, gitCh: '', hasGitCh: false, gitWt: false, gitBr: false, gitFg: '', gitIcon: '', gitBg: '', gitBd: '', ...repoView(null) };
  const w = g.wt, removed = g.removed || !!w?.missing, main = !removed && !!w?.main;
  const kind = removed ? 'removed' : !g.branch ? 'detached' : main ? 'main' : 'wt';
  const name = g.branch || (removed ? lastSeg(g.worktree) : `HEAD 분리됨${g.head ? ` · ${g.head.slice(0, 7)}` : ''}`);
  const live = w && !removed;
  const ab = live ? [w.ahead && `↑${w.ahead}`, w.behind && `↓${w.behind}`].filter(Boolean).join(' ') : '';
  const where = main ? `기본 체크아웃 ${shortPath(g.worktree)}` : `워크트리 ${shortPath(g.worktree)}${removed ? ' (정리됨)' : ''}`;
  const title = [g.branch ? `브랜치 ${g.branch}` : name, where,
    live && w.upstream && `${w.upstream} 기준 올리지 않은 커밋 ${w.ahead}개 · 받지 않은 커밋 ${w.behind}개`,
    live && (w.changes ? `커밋하지 않은 변경 ${w.changes}개` : '변경 없음'),
    g.inferred && '세션이 도구 호출에서 마지막으로 다룬 워크트리입니다'].filter(Boolean).join('\n');
  const tone = GIT_TONE[kind];
  return { hasGit: true, noGit: false, gitKind: kind, gitLabel: removed ? `${name} · 정리됨` : name, gitTitle: title, gitWt: kind === 'wt' || kind === 'removed', gitBr: kind === 'main' || kind === 'detached',
    gitFg: tone.fg, gitIcon: tone.icon, gitBg: tone.bg, gitBd: tone.bd, gitAB: ab, hasGitAB: !!ab, gitCh: live && w.changes ? `변경 ${w.changes}` : '', hasGitCh: !!(live && w.changes), ...repoView(g) };
}
// The project head: the main checkout's branch and the repo's other worktrees.
function repoView(g) {
  const trees = (g?.worktrees || []).filter((w) => !w.missing), main = trees.find((w) => w.main), others = trees.filter((w) => !w.main);
  return { repoBranch: main ? main.branch || 'HEAD 분리됨' : '', hasRepoBranch: !!main, repoWtN: others.length ? `워크트리 ${others.length}` : '', hasRepoWt: others.length > 0,
    repoTitle: trees.map((w) => `${w.branch || 'HEAD 분리됨'} · ${worktreeLabel(w, g.root)}`).join('\n') };
}

export function viewSession(T, reqs, now) {
  const col = columnOf(T, reqs);
  const c = COL[col];
  const [actLabel, actCode] = activity(T);
  const todo = sessionTodos(T);
  const sum = todoSummary(todo);
  const failed = col === 'error';
  const lastErr = T.lastError || (T.turns || []).at(-1)?.error?.message || '';
  const o = {
    id: T.id, name: T.name || T.preview?.slice(0, 30) || '이름 없는 세션', cwd: shortPath(T.cwd), projectName: projOf(T),
    spin: col === 'working', showDot: col !== 'working',
    model: (T.settings?.model || '').replace(/^.*\//, ''), col, statusColor: c.color, statusLabel: col === 'idle' && T.status?.type && T.status.type !== 'idle' ? T.status.type : c.label,
    elapsed: dur(now - (T.createdAt || now)), updatedAgo: ago(now - (T.updatedAt || now)), actLabel, actCode,
    // A collapsed card shows one time. Columns are ordered by last activity, so resting sessions show that; running and
    // waiting ones keep their age.
    ...(col === 'working' || col === 'input'
      ? { headTime: dur(now - (T.createdAt || now)), headTitle: '만든 뒤 지난 시간' }
      : { headTime: ago(now - (T.updatedAt || now)), headTitle: '마지막 활동' }),
    hasError: failed && !!lastErr, error: lastErr,
    subscribed: !!T.subscribed, archived: !!T.archived, ...gitView(T),
  };
  if (sum) {
    const failedTurn = failed;
    o.phases = todo.phases.map((p) => {
      const tasks = p.tasks.filter((t) => t.status !== 'abandoned');
      const d = tasks.filter((t) => t.status === 'completed').length;
      const cur = p.tasks.some((t) => t.status === 'in_progress');
      return {
        name: p.name, flex: `${Math.max(1, tasks.length)} 1 0`, count: `${d}/${tasks.length}`, pct: `${tasks.length ? (d / tasks.length) * 100 : 0}%`,
        fill: cur && failedTurn ? 'var(--err)' : 'var(--acc)', nameColor: cur ? 'var(--fg)' : d === tasks.length ? 'var(--fg2)' : 'var(--fg3)',
        cells: tasks.map((t) => (failedTurn && t.status === 'in_progress' ? CELL.failed : CELL[t.status] || CELL.pending)),
      };
    });
    Object.assign(o, { hasTodo: true, todoText: `${sum.done}/${sum.total}`, phaseName: sum.phase, currentTask: sum.current });
  } else Object.assign(o, { hasTodo: false, phases: [] });
  const tasks = T.tasks || [];
  const agentView = (t) => ({ ...t, ...AG[t.state], stateLabel: AG[t.state].label,
    hasCost: t.cost > 0 || t.estimated > 0, costLabel: agentUsd(t.cost, t.estimated),
    act: t.state === 'running' ? [t.activity, t.tool, t.startedAt && dur(now - t.startedAt)].filter(Boolean).join(' · ') : t.state === 'done' ? `완료${t.stats?.duration_ms ? ` · ${dur(t.stats.duration_ms)}` : ''}${t.stats?.tool_calls ? ` · 도구 ${t.stats.tool_calls}회` : ''}` : t.error || '대기 중' });
  // Finished subagents (done or failed) leave the cards; the session's agents tab keeps them behind a toggle.
  const ended = (t) => t.state === 'done' || t.state === 'error';
  o.agents = tasks.filter((t) => !ended(t)).map(agentView);
  o.doneAgents = tasks.filter(ended).map(agentView);
  o.hasAgents = o.agents.length > 0;
  // As opencode's TUI counts subagent spend: the whole tree under this session, its own calls excluded.
  const agentCost = tasks.reduce((sum, t) => sum + (t.cost || 0), 0);
  const estimated = tasks.reduce((sum, t) => sum + (t.estimated || 0), 0);
  o.agentCost = agentUsd(agentCost, estimated);
  o.hasEstimates = estimated > 0;
  const n = (s) => tasks.filter((t) => t.state === s).length;
  o.agentSummary = [n('running') && `실행 ${n('running')}`, n('queued') && `대기 ${n('queued')}`].filter(Boolean).join(' · ');
  const r = reqs[0];
  o.hasReq = !!r;
  o.isApproval = !!r && r.method !== 'item/tool/requestUserInput';
  o.isQuestion = !!r && r.method === 'item/tool/requestUserInput';
  o.reqCount = reqs.length;
  if (r) {
    const p = r.params || {};
    o.reqId = r.id;
    o.reqKind = reqKind(r);
    o.reqCode = p.command || (p.changes || []).map((ch) => `${ch.kind === 'delete' ? '삭제' : ch.kind === 'add' ? '추가' : '수정'} ${ch.path}`).join(', ') || '';
    o.reqText = (p.questions || []).map((q) => q.question).join(' · ');
    o.reqShort = o.reqCode || (p.questions || []).map((q) => q.header || q.question).join(' · ');
    o.countdown = countdown(r, now);
  } else Object.assign(o, { reqKind: '', reqCode: '', reqText: '', reqShort: '', countdown: '' });
  o.usage = T.usage || null;
  return o;
}
export function countdown(r, now) {
  const t = r.params?.timeoutMs;
  if (!t) return '';
  const left = Math.max(0, r.receivedAt + t - now);
  return `${Math.floor(left / M)}:${String(Math.floor((left % M) / 1000)).padStart(2, '0')} 남음`;
}

// ── side questions (/btw) ──
// `/btw <question>` asks the session's model about the conversation without adding to it or stopping its run, as in
// opencode's TUI. null: not a /btw message; '': /btw with nothing to ask.
export const asideQuestion = (text = '') => { const m = text.match(/^\/btw(?:\s+([\s\S]*))?$/); return m ? (m[1] || '').trim() : null; };
const usd = (n) => `$${n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;
function agentUsd(cost = 0, estimated = 0) {
  if (!estimated) return cost > 0 ? usd(cost) : '';
  const total = cost + estimated;
  return total < 0.0001 ? '<$0.0001' : `≈${usd(total)}`;
}
export function asideView(a, now) {
  const running = a.status === 'running';
  return {
    key: a.id, question: a.question, running, done: a.status === 'done', failed: a.status === 'failed', answer: a.answer || '', error: a.error || '',
    wait: `답을 만드는 중… ${dur(now - a.createdAt)}`,
    meta: running ? '대화에 기록되지 않습니다' : ['대화에 기록 안 됨', a.cost ? usd(a.cost) : '', a.doneAt && dur(a.doneAt - a.createdAt)].filter(Boolean).join(' · '),
  };
}

// ── prompts not yet delivered (opencode2 inbox) ──
// A steered prompt reaches the agent before its next model call, so it waits at the end of the conversation, where it
// will land. Queued ones wait for the run to end and go one at a time, first one first.
export function inboxView(T) {
  const rows = (T?.inbox || []).map((p) => ({
    ...viewItem({ type: 'userMessage', id: p.id, content: [{ type: 'text', text: p.text }] }),
    key: `inbox-${p.id}`, inboxId: p.id, queued: p.delivery === 'queue',
  }));
  return { steer: rows.filter((r) => !r.queued), queue: rows.filter((r) => r.queued) };
}

// ── attachments ──
// Attached files travel as paths in the message text and the agent opens them itself. The block is parsed back out so
// the timeline shows thumbnails and file names instead of the paths. Lists of them are called `images` throughout: they
// held only pictures at first.
export const IMAGES_HEAD = 'Attached images (open each with the read tool before answering):';
export const FILES_HEAD = 'Attached files (open each before answering, with the read tool or another tool that suits its format):';
const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp)$/i;
export const withImages = (text, paths = []) => (paths.length ? [text, [paths.every((p) => IMAGE_PATH.test(p)) ? IMAGES_HEAD : FILES_HEAD, ...paths.map((p) => `- ${p}`)].join('\n')].filter(Boolean).join('\n\n') : text);
// Files from a paste, drop or file picker. For pastes, text on the clipboard wins: apps like Excel and Docs also put a
// picture of the selection there. A file copied in Finder comes with its own name as the text, which does not count.
export function attachedFiles(dt, { textWins = false } = {}) {
  if (!dt) return [];
  const fromItems = [...(dt.items || [])].filter((it) => it.kind === 'file').map((it) => it.getAsFile()).filter(Boolean);
  const files = fromItems.length ? fromItems : [...(dt.files || [])];
  const text = textWins ? (dt.getData?.('text/plain') || '').trim() : '';
  const names = new Set(files.map((f) => f.name.normalize('NFC')));
  return text && !text.split(/[\r\n]+/).every((l) => names.has(l.trim().normalize('NFC'))) ? [] : files;
}
const PREVIEW_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
// A file waiting in a message box. `url` arrives with the upload when the saved file is a picture the page can show.
export const newAttachment = (file) => ({
  id: Math.random().toString(36).slice(2), name: file.name || '파일', preview: PREVIEW_TYPES.has(file.type) ? URL.createObjectURL(file) : '',
  url: '', status: 'uploading', path: '', error: '',
});
export function attachmentChip(m) {
  const src = m.preview || m.url, ready = m.status === 'ready', failed = m.status === 'error';
  const note = ready ? '' : failed ? '실패' : '올리는 중';
  return {
    key: m.id, preview: src, isImage: !!src, isFile: !src, name: m.name, width: src ? '56px' : 'auto',
    title: failed ? `${m.name} · 올리지 못했습니다: ${m.error}` : m.path || '올리는 중…',
    bd: failed ? 'var(--err-line)' : 'var(--line2)', opacity: ready ? '1' : '.55',
    hasNote: !!note, note, noteColor: failed ? 'var(--err-fg)' : 'var(--fg2)',
    kind: note || m.name.match(/[^.]\.([^.\s]{1,8})$/)?.[1].toUpperCase() || '파일',
  };
}
export function attachmentNote(list) {
  const pics = list.filter((m) => m.isImage).length, files = list.length - pics;
  return [pics && `이미지 ${pics}장`, files && `파일 ${files}개`].filter(Boolean).join(' · ');
}
const UPLOAD_NAME = /\/\.omonitor\/uploads\/([0-9a-f-]{36}\.(?:png|jpg|gif|webp))$/;
export function splitImages(text = '') {
  const [i, head] = [IMAGES_HEAD, FILES_HEAD].map((h) => [text.lastIndexOf(h), h]).sort((a, b) => b[0] - a[0])[0];
  if (i < 0) return { text, images: [] };
  const paths = text.slice(i + head.length).split('\n').map((l) => l.match(/^- (.+)$/)?.[1]?.trim()).filter(Boolean);
  return { text: text.slice(0, i).trim(), images: paths.map((path) => ({ path, url: path.match(UPLOAD_NAME) ? `/uploads/${path.match(UPLOAD_NAME)[1]}` : '', isImage: IMAGE_PATH.test(path) })) };
}

// ── skills ──
// A message with skills attached starts with a `/skill:name` token for each (the backend adds them); they fold to the
// skill names and the request.
const SKILL_TOKEN = /^\/skill:([a-zA-Z][\w:-]*)(?:\s+|$)/;
function foldSkills(text = '') {
  const skills = [];
  let rest = text.trimStart(), m;
  while ((m = rest.match(SKILL_TOKEN))) { skills.push(m[1]); rest = rest.slice(m[0].length); }
  return { skills, text: skills.length ? rest : text };
}
const skillOf = (path) => (typeof path === 'string' && /(^|\/)SKILL\.md$/.test(path) ? path.split('/').at(-2) || '' : '');
const skillView = (i, names, key) => ({ key, isSkill: true, text: names.join(', '), live: i.status === 'inProgress', failed: key === i.id && i.success === false });

// ── timeline items ──
// Everything between two messages (thoughts, commands, edits, reads, skill loads, other tool calls) folds into one
// summary row, as opencode2's terminal does at its default verbosity ("3 commands, 1 edit, 2 thoughts, 4 reads"), so
// the answers read without the work in between. As there, the row counts finished steps in that order, and a running
// step shows only as the row's pulse (the composer names it); compactions and answered questions stand alone. Unlike there, failed,
// refused and interrupted steps are counted in red: exploring commands exit non-zero all the time (grep with no
// match), but a real failure must not vanish. `open` maps the summary rows the user expanded (by key).
const STEP_ORDER = ['명령', '수정', '생각', '읽기', '도구'];
const EDIT_TOOLS = new Set(['edit', 'write', 'patch', 'apply_patch', 'multiedit']);
const stepKind = (v) => (v.isCmd ? '명령' : v.isFile || EDIT_TOOLS.has(v.tool) ? '수정' : v.isReason ? '생각'
  : v.isSkill || v.tool === 'read' ? '읽기' : v.isTool || v.isTodo ? '도구' : '');
const problemOf = (v) => (v.declined ? '거절' : v.interrupted ? '중단' : (v.isCmd && !v.ok) || v.failed || v.status === 'failed' ? '실패' : '');
function stepsView(run) {
  const done = run.filter((v) => !v.live), busy = run.find((v) => v.live);
  const tally = (labels, of) => labels.map((label) => [label, done.filter((v) => of(v) === label).length]).filter(([, n]) => n);
  const counts = tally(STEP_ORDER, stepKind).map(([label, n]) => `${label} ${n}개`).join(' · ');
  const problems = tally(['실패', '거절', '중단'], problemOf).map(([label, n]) => `${label} ${n}`).join(' · ');
  return { text: counts || (busy ? busy.tool || stepKind(busy) : ''), live: !!busy, hasFails: !!problems, fails: problems };
}
// A turn's rows are kept between renders: the timeline is rebuilt every second and on every streamed token, and the
// rows change only with the turn's items, status, place, error, end time, the steps opened in it, or the day (the time
// row drops its date today).
const turnRowsMemo = new WeakMap();
const policyTitle = (p) => ['정책 차단', p.area].filter(Boolean).join(' · ');
function turnRows(u, ti, open, now, day) {
  const at = u.lastAt || toMs(u.completedAt), err = u.error?.message;
  const c = turnRowsMemo.get(u);
  if (c && c.items === u.items && c.status === u.status && c.ti === ti && c.err === err && c.at === at && c.day === day
    && c.steps.every(([key, was]) => !!open[key] === was)) return c;
  const head = [], tail = [], steps = [];
  const label = { inProgress: '진행 중', completed: '완료', failed: '실패', interrupted: '중단됨' }[u.status] || u.status || '';
  const proactive = u.items?.[0]?.proactive;
  head.push({ key: `turn-${u.id}`, isTurn: true, text: `턴 ${ti + 1}`, meta: proactive ? '먼저 보낸 메시지' : label, metaColor: u.status === 'failed' ? 'var(--err-fg)' : proactive || u.status === 'inProgress' ? 'var(--acc-fg)' : 'var(--fg3)' });
  // The run is keyed by its first step, so the row keeps its key (and its open state) while later steps join it.
  let run = [], named = false;
  const flush = () => {
    if (!run.length) return;
    const key = `steps-${run[0].key}`, expanded = !!open[key];
    steps.push([key, expanded]);
    head.push({ key, isSteps: true, open: expanded, ...stepsView(run) });
    if (expanded) head.push(...run.map((v) => ({ ...v, inSteps: true })));
    run = [];
  };
  const add = (v) => { if (stepKind(v)) return run.push(v); flush(); head.push(v); };
  const items = (u.items || []).filter((i) => !isEmptyReasoning(i));
  // A model picked after the turn ended goes below its error and end time, before the next turn.
  let end = items.length;
  while (u.status !== 'inProgress' && items[end - 1]?.type === 'modelChange') end--;
  items.slice(0, end).forEach((i) => {
    // A read of a SKILL.md is a skill load and gets a skill row instead of a tool row.
    const own = i.type === 'dynamicToolCall' && /^read$/i.test(i.tool || '') ? skillOf(i.arguments?.path || i.arguments?.file_path) : '';
    if (own) return add(skillView(i, [own], i.id));
    const v = viewItem(i);
    if (v.isAgent) { v.named = !named; named = true; }
    add(v);
  });
  flush();
  const policy = u.error?.policy;
  if (policy) tail.push({ key: `err-${u.id}`, isPolicy: true, title: policyTitle(policy), model: policy.model, by: `${policy.model.replace(/^.*\//, '') || '모델 제공자'} · 안전 정책에 따라 요청을 거부했습니다`, text: policy.reason, retry: policy.retry, hint: policy.retry ? '' : '모델을 바꿔도 풀리지 않을 수 있습니다. 요청 내용을 바꿔서 다시 보내세요.' });
  else if (err) tail.push({ key: `err-${u.id}`, isError: true, text: err });
  // A finished turn ends with the time of its last message (file history: lastAt; live: last item event).
  if (u.status !== 'inProgress' && at) tail.push({ key: `at-${u.id}`, isTime: true, text: clock(at, now), title: new Date(at).toLocaleString('ko-KR') });
  tail.push(...items.slice(end).map(viewItem));
  const rows = { items: u.items, status: u.status, ti, err, at, day, steps, head, tail };
  turnRowsMemo.set(u, rows);
  return rows;
}
// A subagent's result coming back to the session (opencode.ts subagentResult) stands on its own between the steps, as
// the TUI's "↳ Agent finished · task" row does, and names how the subagent ended.
const RESULT_STATE = {
  completed: ['완료', 'var(--acc-fg)', 'var(--acc-tint)'],
  error: ['실패', 'var(--err-fg)', 'var(--err-tint)'],
  cancelled: ['취소됨', 'var(--warn)', 'var(--warn-tint)'],
};
export function viewItems(T, now = Date.now(), open = {}) {
  const out = [];
  const day = new Date(now).toDateString();
  (T.turns || []).forEach((u, ti) => {
    const rows = turnRows(u, ti, open, now, day);
    out.push(...rows.head, ...rows.tail);
  });
  return out;
}
function viewItem(i) {
  const base = { key: i.id, status: i.status || 'completed', live: i.status === 'inProgress', declined: i.status === 'declined', interrupted: i.status === 'interrupted' };
  switch (i.type) {
    case 'userMessage': {
      const { skills, text: asked } = foldSkills((i.content || []).map((c) => c.text).filter(Boolean).join('\n'));
      const { text, images } = splitImages(asked);
      // prompt: the message as typed (skills as /skill: tokens, pictures apart), for copying it or sending it again.
      return { ...base, isUser: true, text, prompt: [...skills.map((name) => `/skill:${name}`), text].filter(Boolean).join(' '), hasText: !!text, hasSkills: skills.length > 0, skills: skills.map((name) => ({ key: name, name })), hasImages: images.length > 0,
        images: images.map((m, k) => ({ ...m, key: String(k), hasUrl: !!m.url, noUrl: !m.url, kind: m.isImage ? '이미지' : '파일', name: m.path.split('/').pop() })) };
    }
    case 'agentMessage': return { ...base, isAgent: true, text: i.text || '' };
    case 'questionAnswer': return { ...base, isAnswer: true, comment: i.comment || '',
      pairs: i.pairs.map(({ question, answers }) => ({ question, answer: answers.join(' · ') })) };
    case 'reasoning': return { ...base, isReason: true, text: [...(i.summary || []), ...(i.content || [])].join('\n') || '…' };
    case 'commandExecution': {
      const out = i.aggregatedOutput || '';
      return { ...base, isCmd: true, cmd: i.command || '', cwd: shortPath(i.cwd || ''), exitCode: i.exitCode, ok: i.exitCode === 0 || i.exitCode == null,
        meta: [i.exitCode != null && `exit ${i.exitCode}`, i.durationMs && `${(i.durationMs / 1000).toFixed(1)}s`, base.declined && '거절됨', base.interrupted && '중단됨'].filter(Boolean).join(' · ') || (base.live ? '실행 중' : ''),
        lines: out ? out.split('\n') : [] };
    }
    case 'fileChange': {
      const ch = i.changes || [];
      const files = ch.map((c) => ({ path: c.path, kind: c.kind, ...diffStats(c.diff || ''), lines: (c.diff || '').split('\n').filter((l) => !/^(diff --git|index |--- |\+\+\+ |new file)/.test(l)) }));
      return { ...base, isFile: true, files };
    }
    case 'dynamicToolCall': {
      if (i.tool === 'todowrite') {
        const list = Array.isArray(i.arguments?.todos) ? i.arguments.todos : [];
        const done = list.filter((t) => t?.status === 'completed').length;
        return { ...base, isTodo: true, glyph: '≡', text: list.length ? `todo 갱신 · ${done}/${list.length} 완료` : 'todo 갱신' };
      }
      const detail = i.arguments?.summary || i.arguments?.path || '';
      // Images the tool returned (a read image file, eval's display, a screenshot), as the agent saw them.
      const images = (i.contentItems || []).filter((c) => c.type === 'inputImage' && c.imageUrl).map((c, k) => ({ key: String(k), url: c.imageUrl }));
      return { ...base, isTool: true, tool: String(i.tool || '').toLowerCase(), text: `${i.tool}${detail ? ` · ${detail}` : ''}`, result: textOf(i), failed: i.success === false, hasImages: images.length > 0, images };
    }
    case 'mcpToolCall': return { ...base, isTool: true, text: `${i.server}.${i.tool}`, result: (i.result?.content || []).map((c) => c.text).join('\n') };
    case 'webSearch': return { ...base, isTool: true, text: `웹 검색 · ${i.query || ''}` };
    case 'contextCompaction': return { ...base, isCompact: true, text: base.live ? '컨텍스트 압축' : '컨텍스트를 압축했습니다' };
    // Drawn as the compaction row is: a line across the conversation. Two providers can offer a model under one id.
    case 'modelChange': {
      const [from, to] = [i.from, i.to].map((m) => m.replace(/^.*\//, ''));
      return { ...base, isCompact: true, text: `모델 변경: ${from === to ? `${i.from} → ${i.to}` : `${from} → ${to}`}` };
    }
    case 'subagentResult': {
      const [label, fg, bg] = RESULT_STATE[i.state] || RESULT_STATE.completed;
      return { ...base, isResult: true, agent: i.agent || '서브에이전트', text: i.description || '', hasDesc: !!i.description, childId: i.childId || '', resultLabel: label, resultFg: fg, resultBg: bg };
    }
    default: return { ...base, isTool: true, text: i.type || 'item' };
  }
}

const MAX_TURNS = 60;
// model/list names a model "provider/id"; thread responses return model and modelProvider separately.
const modelRef = (model, provider) => (model && provider && provider !== 'unknown' ? `${provider}/${model}` : model || '');

// ── Store ──
export class Store {
  constructor(client) {
    this.c = client;
    this.v = 0;
    this.fns = new Set();
    // unread: the backend's shared unread notifications (thread id → notification id), null where it keeps none (mock).
    // asides: side questions (/btw) by id, kept by the backend until dismissed.
    this.s = { conn: { state: 'closed' }, loading: true, threads: new Map(), requests: new Map(), asides: new Map(), models: [], skills: [], toasts: [], resolved: [], notify: { browser: true, sound: false, push: false }, unread: null };
    this.mine = new Set(); // asides asked from this page: their answer is announced here when the session is not on screen
    this.shown = () => null; // the session on screen, set by the page
    this.msgAt = new Map(); // thread id → last activity time (ms), via the backend
    this.readSent = ''; // "threadId:notificationId" last sent to the backend as read
    this.modelsSeq = 0; // model/list reads, see readModels
    this.s.bots = null; // Bot settings stay on the server until the editor opens.
    this.syncSeq = 0;
    this.resuming = new Map();
    this.historyReads = new Map();
    this.metaReads = new Map();
    client.on('notification', (n) => this.onNote(n));
    client.on('serverRequest', (r) => this.onReq(r));
    client.on('connection', (e) => this.onConn(e));
    this.raf = 0;
  }
  subscribe(fn) { this.fns.add(fn); return () => this.fns.delete(fn); }
  emit() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.v++; this.fns.forEach((f) => f(this.v)); });
  }
  // threadId: tapping the toast opens that session.
  toast(text, kind = 'error', threadId = null) {
    const t = { id: Math.random().toString(36).slice(2), text, kind, threadId };
    this.s.toasts = [...this.s.toasts, t];
    this.emit();
    // It fades out over its last 200ms. A toast that has gone stays as an empty slot until every toast has: the list is
    // drawn by position, so dropping it from the front would hand its element to the next toast mid-animation.
    const mark = (patch) => { this.s.toasts = this.s.toasts.map((x) => (x.id === t.id ? { ...x, ...patch } : x)); };
    setTimeout(() => { mark({ leaving: true }); this.emit(); }, 4800);
    setTimeout(() => { mark({ gone: true }); if (this.s.toasts.every((x) => x.gone)) this.s.toasts = []; this.emit(); }, 5000);
  }
  async guard(p, label, inlineFor) {
    try { return await p; } catch (e) {
      // The open composer keeps a persistent error with the draft. Don't cover its retry controls with a toast.
      if (!inlineFor || this.shown() !== inlineFor) this.toast(`${label}: ${e?.message || e}`);
      throw e;
    }
  }
  T(id) { return this.s.threads.get(id); }
  reqsFor(id) { return [...this.s.requests.values()].filter((r) => r.params?.threadId === id); }
  asidesFor(id) { return [...this.s.asides.values()].filter((a) => a.threadId === id).sort((a, b) => a.createdAt - b.createdAt); }

  async init() {
    await this.c.connect();
    // A disconnect after initialize but before thread/list must not leave the page in its fatal startup state.
    while (this.s.loading) {
      if (this.s.conn.state === 'reconnecting') await new Promise((resolve) => {
        const off = this.c.on('connection', (e) => {
          if (e.state === 'open' || e.state === 'closed') { off(); resolve(); }
        });
      });
      if (this.s.conn.state === 'closed') return;
      const seq = this.syncSeq;
      try { await this.bootstrap(seq); }
      catch (e) { if (seq === this.syncSeq) throw e; }
    }
  }
  async listAll(archived) {
    const out = [];
    let cursor = null;
    do { const r = await this.c.request('thread/list', { archived, cursor, limit: 50 }); out.push(...(r.data || [])); cursor = r.nextCursor; } while (cursor);
    return out;
  }
  async bootstrap(seq = this.syncSeq) {
    const talked = this.c.backend?.activity?.().catch((e) => { console.warn('[omonitor] 세션의 마지막 활동 시각을 읽지 못했습니다:', e?.message || e); return {}; });
    const models = this.readModels().catch((e) => console.warn('[omonitor] 모델 목록을 읽지 못했습니다:', e?.message || e));
    const [active, archived, loaded, msgAt] = await Promise.all([this.listAll(false), this.listAll(true), this.c.request('thread/loaded/list').catch(() => ({ data: [] })), talked, models]);
    if (seq !== this.syncSeq) return;
    this.msgAt = new Map(Object.entries(msgAt || {}));
    for (const t of [...active, ...archived.map((t) => ({ ...t, archived: true }))]) this.merge(t);
    if (active.some((t) => t.personal)) this.loadBots();
    this.s.loading = false;
    this.emit();
    // The sessions the backend reports as loaded (running, or waiting for an answer) are followed right away; the rest
    // are subscribed when opened.
    for (const id of loaded.data || []) if (this.T(id) && !this.T(id).archived) this.resume(id, true).catch(() => {});
    this.loadSkills();
    this.loadUnread();
    this.loadAsides();
  }
  loadAsides() {
    this.c.request('thread/aside/list').then((r) => { this.s.asides = new Map((r.data || []).map((a) => [a.id, a])); this.emit(); })
      .catch((e) => console.warn('[omonitor] /btw 답변을 읽지 못했습니다:', e?.message || e));
  }
  // The answer to a request can arrive after the notification that it finished; a running copy never replaces it.
  putAside(a) {
    const cur = this.s.asides.get(a.id);
    if (cur && cur.status !== 'running' && a.status === 'running') return;
    this.s.asides.set(a.id, a);
  }
  // Snapshots carry a revision, so one read late over the socket never undoes a newer one.
  setUnread(snap) {
    if (!snap || typeof snap.revision !== 'number' || !snap.unread) return;
    if (!this.s.unread || snap.revision > this.s.unread.revision) { this.s.unread = snap; this.emit(); }
  }
  loadUnread() {
    this.c.backend?.unread?.().then((u) => this.setUnread(u)).catch((e) => console.warn('[omonitor] 읽지 않은 알림을 읽지 못했습니다:', e?.message || e));
  }
  // A session on screen: its notification is read on every device. Each notification is sent once from here.
  markRead(id) {
    const n = this.s.unread?.unread[id];
    const key = `${id}:${n}`;
    if (!n || !this.c.backend?.markRead || this.readSent === key) return;
    this.readSent = key;
    this.c.backend.markRead(id, n).then((u) => this.setUnread(u)).catch((e) => { this.readSent = ''; console.warn('[omonitor] 알림을 읽음으로 표시하지 못했습니다:', e?.message || e); });
  }
  // Branch and worktree of each session and the worktrees of their repos (T.git), from the backend. Unchanged answers
  // are not drawn again.
  async refreshGit() {
    const read = this.c.backend?.gitSummary;
    if (!read || this.gitBusy) return;
    this.gitBusy = true;
    try {
      const list = [...this.s.threads.values()].filter((T) => !T.personal && !T.archived && T.cwd);
      const g = await read(list.map((T) => ({ id: T.id, cwd: T.cwd, path: T.path || '' })));
      const sig = JSON.stringify([g.repos, g.threads]);
      if (sig === this.gitSig) return;
      this.gitSig = sig;
      // A thread merged while the request ran (thread/resume, thread/list) is a new object, so write to the current one.
      for (const { id } of list) {
        const T = this.T(id);
        if (!T) continue;
        const tg = g.threads?.[id], repo = tg && g.repos?.[tg.repo];
        T.git = repo ? { ...tg, repoName: repo.name, root: repo.root, worktrees: repo.worktrees, wt: repo.worktrees.find((w) => w.path === tg.worktree) || null } : null;
      }
      this.emit();
    } catch (e) { console.warn('[omonitor] 브랜치·워크트리 정보를 읽지 못했습니다:', e?.message || e); }
    finally { this.gitBusy = false; }
  }
  // opencode2 answers with no models while it loads them (catalog/updated follows). The newest read wins, so an empty
  // answer to an earlier read cannot land after the full one.
  readModels() {
    const n = ++this.modelsSeq;
    return this.c.request('model/list').then((r) => { if (n === this.modelsSeq) { this.s.models = r.data || []; this.emit(); } });
  }
  // The `/` palette: commands and skills of the opencode2 server, read by the backend.
  loadSkills() {
    this.c.backend?.listSkills?.().then((sk) => { this.s.skills = sk || []; this.emit(); }).catch(() => {});
  }
  merge(t) {
    const prev = this.s.threads.get(t.id) || { turns: [], tasks: [], subscribed: false, settings: {} };
    const next = { ...prev, ...t };
    for (const k of ['createdAt', 'updatedAt', 'recencyAt']) if (k in t) next[k] = toMs(t[k]);
    // The backend's activity time wins over a listed updatedAt, unless live events seen here are newer.
    const talkedAt = this.msgAt.get(t.id);
    if (talkedAt != null && 'updatedAt' in t) next.updatedAt = Math.max(talkedAt, prev.liveAt || 0);
    next.turns = t.turns ? normTurns(t.turns) : prev.turns;
    this.s.threads.set(t.id, next);
    return next;
  }
  // List and resume responses can lag a live rename, archive or status change. Keep fields changed during the read.
  mergeSnapshot(thread, before) {
    const current = this.T(thread.id);
    if (before && current) {
      for (const key of Object.keys(thread)) if (current[key] !== before[key]) delete thread[key];
    }
    this.merge(thread);
  }
  // A tap can arrive while startup or reconnect is already opening this session.
  sessionPending(id) { return this.resuming.has(id) || this.historyReads.has(id); }
  async resume(id, silent, reloadHistory) {
    const seq = this.syncSeq, before = this.T(id) && { ...this.T(id) };
    const p = this.c.request('thread/resume', { threadId: id });
    this.resuming.set(id, p);
    let r;
    try { r = await (silent ? p : this.guard(p, '세션을 불러오지 못했습니다')); }
    finally {
      if (this.resuming.get(id) === p) {
        this.resuming.delete(id);
        if (this.shown() === id) this.emit();
      }
    }
    if (seq !== this.syncSeq || (before && !this.T(id)) || (!before?.archived && this.T(id)?.archived)) throw new Error('세션 연결이 변경되었습니다');
    // thread/resume never carries history (turns: []); keep what is already here and fetch history separately.
    const { turns, ...thread } = r.thread || {};
    this.mergeSnapshot({ ...thread, subscribed: true, restoring: false, loaded: true, settings: { model: modelRef(r.model, r.modelProvider), effort: r.reasoningEffort } }, before);
    if (reloadHistory || !this.T(id).historyLoaded) await this.loadHistory(id).catch(() => {});
    if (seq !== this.syncSeq || !this.T(id)) throw new Error('세션 연결이 변경되었습니다');
    this.emit();
    return this.T(id);
  }
  // Notifications sent while the socket was down are lost, and resume keeps the turns already on screen, so a reconnect
  // re-reads what a page load reads: the thread list, then subscriptions and history for subscribed and loaded threads.
  async resync() {
    const seq = ++this.syncSeq;
    if (this.s.bots || this.s.botsError) this.loadBots(true);
    const before = new Map();
    const subs = new Set();
    for (const T of this.s.threads.values()) {
      if (T.subscribed || T.restoring) { subs.add(T.id); T.restoring = true; T.subscribed = false; }
      T.historyLoaded = false;
      before.set(T.id, { original: T, snapshot: { ...T } });
    }
    try {
      const [active, archived, loaded, msgAt] = await Promise.all([this.listAll(false), this.listAll(true), this.c.request('thread/loaded/list').catch(() => ({ data: [] })), this.c.backend?.activity?.().catch(() => null)]);
      if (seq !== this.syncSeq) return;
      if (msgAt) this.msgAt = new Map(Object.entries(msgAt));
      // Both lists completed. Reconcile removals missed offline, but leave sessions created during the read alone.
      for (const { turns, ...t } of [...active, ...archived.map((t) => ({ ...t, archived: true }))]) {
        const old = before.get(t.id);
        if (this.T(t.id) === old?.original) this.mergeSnapshot({ ...t, archived: !!t.archived }, old?.snapshot);
        before.delete(t.id);
      }
      for (const [id, old] of before) if (this.T(id) === old.original) this.s.threads.delete(id);
      for (const id of loaded.data || []) subs.add(id);
    } catch (e) { console.warn('[omonitor] 다시 연결한 뒤 세션 목록을 읽지 못했습니다:', e?.message || e); }
    if (seq !== this.syncSeq) return;
    this.emit();
    // An opencode2 update restarts its server, which is one way the socket goes down; read the palette and the model list
    // again, since the new version may offer other models.
    this.loadSkills();
    this.loadUnread();
    this.loadAsides();
    this.readModels().catch((e) => console.warn('[omonitor] 다시 연결한 뒤 모델 목록을 읽지 못했습니다:', e?.message || e));
    await Promise.all([...subs].map((id) => {
      const T = this.T(id);
      if (!T || T.subscribed) return;
      if (T.archived) { T.restoring = false; return; }
      return this.resume(id, true, true).catch(() => {});
    }));
  }
  // History comes from the backend's saved record of the session (the simulator has none and answers thread/read). A
  // running turn is taken from thread/read so live notifications keep extending the same turn id.
  async loadHistory(id) {
    if (!this.T(id)) return;
    const token = { settled: false };
    this.historyReads.set(id, token);
    try { await this.readHistory(id, token); }
    finally {
      if (this.historyReads.get(id) === token) {
        this.historyReads.delete(id);
        if (!this.T(id)?.historyLoaded && this.shown() === id) this.emit();
      }
    }
  }
  async readHistory(id, token) {
    const read = async () => (await this.c.request('thread/read', { threadId: id, includeTurns: true })).thread?.turns || [];
    const fromFile = !!this.c.backend?.history;
    // A page can start halfway through a turn. Never merge that fragment into live items or persisted history.
    const t = this.T(id);
    const onRecent = !t.personal && !t.revert && !t.turns.length && this.shown() === id ? (turns) => {
      if (this.historyReads.get(id) !== token || token.settled) return;
      token.recent = normTurns(turns);
      this.emit();
    } : undefined;
    let turns = fromFile ? await this.c.backend.history(id, onRecent) : await read();
    if (this.historyReads.get(id) !== token) return;
    let live = null;
    if (fromFile) {
      live = (await read()).find((u) => u.status === 'inProgress');
      const userText = (u) => (u?.items || []).find((i) => i.type === 'userMessage')?.content?.map((c) => c.text).join('\n') || '';
      const last = turns.at(-1);
      if (live) turns = [...turns.slice(0, -1), ...(!last || (userText(last) && userText(last) === userText(live)) ? [] : [withoutLiveTail(last, live)]), live];
    }
    const cur = this.T(id);
    if (!cur || this.historyReads.get(id) !== token) return;
    // A turn can end between the file snapshot and thread/read. It then belongs to neither response.
    if (fromFile && token.settled) return this.loadHistory(id);
    // Saved turns start at user messages, live turns at every agent run, so their ids never match. Turns kept from live
    // notifications are already inside the saved history, except the running one.
    cur.turns = mergeTurns(normTurns(turns), fromFile ? cur.turns.filter((u) => u.id.startsWith('file-') || u.id === live?.id) : cur.turns, !fromFile);
    Object.assign(cur, { historyLoaded: true, historyFromFile: fromFile });
    this.refreshDiff(id, true);
    this.emit();
    this.loadMeta(id);
  }
  // Snapshot comparisons can be large. Keep only the open panel's read, coalescing edits while it runs.
  watchDiff(id) {
    if ((this.diffWatch?.id || null) === id) return;
    this.diffWatch = id ? { id } : null;
    if (id) this.refreshDiff(id);
  }
  async refreshDiff(id, reset = false) {
    const T = this.T(id);
    if (!T) return;
    T.diffCount = null;
    if (reset) T.diff = '';
    if (this.diffWatch?.id !== id) return;
    if (reset) this.diffWatch = { id };
    const watch = this.diffWatch;
    if (watch.loading) { watch.again = true; return; }
    watch.loading = true;
    watch.error = '';
    this.emit();
    try {
      const from = T.revert ? allItems(T).findLast((i) => i.type === 'userMessage')?.id : undefined;
      const { files } = await this.c.request('thread/diff', { threadId: id, from });
      if (this.diffWatch !== watch || !this.T(id)) return;
      watch.files = files;
      this.T(id).diffCount = files.length;
    } catch (e) {
      watch.error = `변경 내역을 읽지 못했습니다. ${e?.message || e}`;
    } finally {
      if (this.diffWatch === watch) {
        watch.loading = false;
        if (watch.again) { watch.again = false; this.refreshDiff(id); }
        this.emit();
      }
    }
  }
  // Settles an idle report that arrived without turn/completed by reading the thread's status back. The thread is loaded
  // (it reported idle), so thread/read has no side effects here.
  verifyStatus(id) {
    setTimeout(async () => {
      if (!this.T(id)?.pendingStatus) return; // turn/completed or a new item already settled it
      let status = null;
      try { status = (await this.c.request('thread/read', { threadId: id, includeTurns: false })).thread?.status || null; } catch {}
      const T = this.T(id);
      if (T?.pendingStatus) { T.status = status || T.pendingStatus; T.pendingStatus = null; this.emit(); }
    }, 500);
  }
  // Subagent runs and the context the last model call used, read by the backend.
  loadMeta(id) {
    const start = this.T(id);
    if (!start || !this.c.backend?.meta) return;
    const token = { tasks: start.tasks, usage: start.usage };
    this.metaReads.set(id, token);
    this.c.backend.meta(id).then((m) => {
      const T = this.T(id);
      if (!T || !m || this.metaReads.get(id) !== token) return;
      if (T.tasks === token.tasks && (m.agents?.length || !T.tasks?.length)) T.tasks = parseTasks(m.agents || []);
      if (T.usage === token.usage && m.usage) T.usage = m.usage;
      this.emit();
    }).catch((e) => console.warn('[omonitor] 에이전트·컨텍스트 정보를 읽지 못했습니다:', e?.message || e))
      .finally(() => { if (this.metaReads.get(id) === token) this.metaReads.delete(id); });
  }
  onConn(e) {
    this.s.conn = e;
    if (e.state === 'open' && e.reconnected && !this.s.loading) {
      this.resync();
      this.toast('다시 연결했습니다. 구독을 복구합니다.', 'info');
    }
    if (e.state === 'reconnecting' || e.state === 'closed') {
      this.syncSeq++;
      this.resuming.clear();
      this.historyReads.clear();
      this.diffWatch = null;
      this.metaReads.clear();
      this.s.requests.clear();
    }
    this.emit();
  }
  onReq(r) {
    this.s.requests.set(r.id, { ...r, params: r.params?.changes ? { ...r.params, changes: normChanges(r.params.changes) } : r.params, receivedAt: Date.now() });
    const T = this.T(r.params?.threadId);
    this.alert(T, r);
    this.relay(T, r);
    this.emit();
  }
  alert(T, r) {
    const sub = r.params?.subagent;
    const title = `${T?.name || '세션'} · ${sub ? reqKind(r) : REQ_KIND[r.method] || '요청'}`;
    // With Web Push on, this device already gets the request through the backend (relay below).
    if (this.s.notify.browser && !this.s.notify.push && typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.hidden) {
      const body = r.params?.command || r.params?.questions?.[0]?.question || '';
      try { new Notification(title, { body: sub ? `${sub.name}: ${body}` : body }); } catch {}
    }
    if (this.s.notify.sound) {
      try {
        const ctx = (this.ac = this.ac || new AudioContext());
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.frequency.value = 880; g.gain.setValueAtTime(0.06, ctx.currentTime); g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.25);
        o.connect(g).connect(ctx.destination); o.start(); o.stop(ctx.currentTime + 0.26);
      } catch {}
    }
  }
  // Questions and approvals reach only subscribed connections, so they are passed to the backend for Web Push.
  relay(T, r) {
    const send = this.c.backend?.pushRequest;
    if (!send || !r.params?.threadId) return;
    const q = r.method === 'item/tool/requestUserInput';
    const sub = r.params.subagent;
    const body = (q ? r.params.questions?.[0]?.question : r.params.command || r.params.reason) || (q ? '답을 기다립니다' : '승인을 기다립니다');
    send({ threadId: r.params.threadId, requestId: r.id, kind: q ? 'question' : 'approval', title: `${T?.name || '세션'} · ${sub ? '서브에이전트 ' : ''}${q ? '질문' : '승인 요청'}`.slice(0, 200), body: String(sub ? `${sub.name}: ${body}` : body).slice(0, 500) })
      .catch((e) => console.warn('[omonitor] 푸시 알림을 요청하지 못했습니다:', e?.message || e));
  }
  // Saved history comes as its last 60 turns (opencode.ts HISTORY_TURNS), and live turns are trimmed back to that as
  // they arrive. The session on screen keeps them all: the timeline is drawn by position, so rows dropped above would
  // move what is open and where the reader is; it is trimmed at its first new turn after leaving the screen.
  turnFor(T, turnId) {
    let u = T.turns.find((x) => x.id === turnId);
    if (!u) {
      u = { id: turnId, status: 'inProgress', items: [] };
      T.turns = [...T.turns, u];
      if (T.turns.length > MAX_TURNS && this.shown() !== T.id) T.turns = T.turns.slice(-MAX_TURNS);
    }
    return u;
  }
  onNote({ method, params: p = {} }) {
    const T = p.threadId ? this.T(p.threadId) : null;
    switch (method) {
      case 'agent/changed': this.loadBots(true); break;
      case 'agent/proactive': if (T?.personal && p.turn) {
        T.updatedAt = T.liveAt = Math.max(T.updatedAt, p.turn.lastAt);
        if (!T.turns.some((u) => u.id === p.turn.id)) T.turns.push(p.turn);
        const read = this.historyReads.get(T.id);
        if (read) read.settled = true;
      } break;
      case 'thread/started': { const { turns, ...t } = p.thread || {}; if (t.id) this.merge(t); } break;
      case 'thread/status/changed': if (T) {
        // Starting or finishing a turn is activity; the status a session reports when it is loaded or subscribed is not.
        const was = T.status?.type;
        if (p.status?.type === 'active' || was === 'active') T.updatedAt = T.liveAt = Date.now();
        // An "idle" report can arrive while the turn keeps running. A real end of turn comes with turn/completed, so a
        // drop from active waits for it (or is read back) instead of flipping the session to idle.
        if (was === 'active' && p.status?.type === 'idle') { T.pendingStatus = p.status; this.verifyStatus(T.id); }
        else { T.status = p.status; T.pendingStatus = null; }
        if (p.status?.type === 'active' && !T.subscribed && !T.archived) this.resume(T.id, true).catch(() => {});
      } break;
      case 'thread/archived': if (T) { T.archived = true; T.subscribed = T.restoring = false; } break;
      case 'thread/closed': if (T) T.subscribed = T.restoring = false; break;
      case 'thread/deleted': this.s.threads.delete(p.threadId); for (const r of this.reqsFor(p.threadId)) this.s.requests.delete(r.id); for (const a of this.asidesFor(p.threadId)) this.s.asides.delete(a.id); break;
      case 'thread/aside/updated': if (p.aside?.id) {
        const a = p.aside;
        this.putAside(a);
        if (a.status !== 'running' && this.mine.delete(a.id) && this.shown() !== a.threadId) {
          this.toast(`${T?.name || T?.preview?.slice(0, 30) || '세션'} · /btw ${a.status === 'done' ? '답변이 왔습니다' : '답을 받지 못했습니다'}`, a.status === 'done' ? 'info' : 'error', a.threadId);
        }
      } break;
      case 'thread/aside/removed': this.s.asides.delete(p.asideId); this.mine.delete(p.asideId); break;
      case 'thread/name/updated': if (T) T.name = p.threadName ?? p.name; break;
      case 'thread/settings/updated': if (T && p.threadSettings) T.settings = { model: modelRef(p.threadSettings.model, p.threadSettings.modelProvider), effort: p.threadSettings.effort }; break;
      case 'thread/unarchived': if (T) T.archived = false; break;
      case 'thread/tokenUsage/updated': if (T) T.usage = { used: p.tokenUsage?.total?.totalTokens ?? 0, window: p.tokenUsage?.modelContextWindow ?? 0, cache: p.tokenUsage?.cache ?? null }; break;
      // A subagent's completion wakes its parent with a new turn, so turn starts refresh the agents tab too.
      case 'turn/started': if (T) {
        const u = this.turnFor(T, p.turn.id);
        u.status = 'inProgress'; u.phaseAt = Date.now();
        T.diff = ''; T.diffCount = null;
        if (this.diffWatch?.id === T.id) this.diffWatch = { id: T.id, files: [] };
        this.loadMeta(T.id);
      } break;
      case 'turn/completed': if (T) {
        const u = this.turnFor(T, p.turn.id);
        u.status = p.turn.status;
        u.lastAt ||= Date.now();
        if (T.pendingStatus) { T.status = T.pendingStatus; T.pendingStatus = null; }
        if (p.turn.items?.length) u.items = p.turn.items.map(normItem);
        if (p.turn.error) { u.error = p.turn.error; T.lastError = p.turn.error.message; }
        const read = this.historyReads.get(T.id);
        if (read) read.settled = true;
        this.refreshDiff(T.id);
        this.loadMeta(T.id);
      } break;
      case 'item/started': case 'item/completed': if (T) {
        const u = this.turnFor(T, p.turnId);
        const item = normItem(p.item);
        // Items only start inside a running turn, whatever status was last broadcast.
        if (method === 'item/started') { T.pendingStatus = null; if (T.status?.type !== 'active') T.status = { type: 'active', activeFlags: [] }; }
        // An item sent without a status is running if the event started it, finished if it completed it.
        if (item.status == null) item.status = method === 'item/started' ? 'inProgress' : 'completed';
        const i = u.items.findIndex((x) => x.id === item.id);
        u.items = i >= 0 ? u.items.map((x, k) => (k === i ? { ...x, ...item } : x)) : [...u.items, item];
        if (i < 0) T.turns = withoutFileCopy(T.turns, u, item.id);
        T.updatedAt = T.liveAt = u.phaseAt = u.lastAt = Date.now();
        // A subagent call changes the agents tab.
        if (method === 'item/completed' && item.type === 'dynamicToolCall' && item.tool === 'subagent') this.loadMeta(T.id);
        if (method === 'item/completed' && (item.type === 'fileChange' || item.type === 'commandExecution' || EDIT_TOOLS.has(item.tool))) this.refreshDiff(T.id);
      } break;
      case 'item/agentMessage/delta': if (T) {
        const u = this.turnFor(T, p.turnId);
        u.items = u.items.map((x) => (x.id === p.itemId ? { ...x, text: (x.text || '') + p.delta } : x));
      } break;
      // Each thinking block streams into its own reasoning item (contentIndex is the block's place in the model output,
      // not an index into the item), so the text accumulates in content[0] until item/completed replaces it.
      case 'item/reasoning/textDelta': if (T) {
        const u = this.turnFor(T, p.turnId);
        u.items = u.items.map((x) => (x.id === p.itemId ? { ...x, content: [((x.content || [])[0] || '') + p.delta] } : x));
      } break;
      case 'turn/diff/updated': if (T && T.turns.at(-1)?.id === p.turnId) {
        T.diff = p.diff || '';
        T.diffCount = null;
        if (this.diffWatch?.id === T.id) this.diffWatch = { id: T.id };
      } break;
      // A revert was staged, cleared or committed. The conversation from the reverted message on leaves at once; the
      // reloaded history (which ends before a staged revert) confirms it, and brings the turns back when it is cleared.
      case 'thread/revert/updated': if (T) {
        T.revert = p.revert || null;
        T.diff = ''; T.diffCount = null;
        const at = T.revert ? T.turns.findIndex((u) => (u.items || []).some((i) => i.type === 'userMessage' && i.id === T.revert.messageId)) : -1;
        if (at >= 0) {
          const k = T.turns[at].items.findIndex((i) => i.id === T.revert.messageId);
          T.turns = [...T.turns.slice(0, at), ...(k > 0 ? [{ ...T.turns[at], items: T.turns[at].items.slice(0, k) }] : [])];
        }
        if (this.diffWatch?.id === T.id) this.diffWatch = { id: T.id };
        if (T.historyLoaded || this.historyReads.has(T.id)) this.loadHistory(T.id).catch(() => this.refreshDiff(T.id, true));
      } break;
      // The model was changed at rest. A history read under way may have missed it, so it is read again.
      case 'thread/model/changed': if (T?.turns.length) {
        const u = T.turns.at(-1);
        if (!u.items.some((i) => i.id === p.item.id)) u.items = [...u.items, p.item];
        const read = this.historyReads.get(T.id);
        if (read) read.settled = true;
      } break;
      case 'error': {
        const msg = p.error?.message || p.message || (typeof p.error === 'string' ? p.error : '');
        if (!p.threadId) { console.warn('[omonitor] 서버 오류:', msg); break; }
        if (T) T.lastError = msg || '알 수 없는 오류';
        // A refusal's card has the explanation and the retry button, which a toast over the open conversation would cover.
        const policy = p.error?.policy;
        if (!p.willRetry && !(policy && this.shown() === p.threadId)) this.toast(policy ? policyTitle(policy) : msg || '서버 오류');
        break;
      }
      case 'thread/agents/updated': if (T) T.tasks = parseTasks(p.agents); break;
      case 'push/unread': this.setUnread(p); return;
      // opencode2 has loaded its models, providers or commands: lists read while it was loading came back empty.
      case 'catalog/updated': {
        this.readModels().catch((e) => console.warn('[omonitor] 모델 목록을 다시 읽지 못했습니다:', e?.message || e));
        this.loadSkills();
        // A session without a model of its own shows opencode2's default model, which was not known then either.
        for (const t of this.s.threads.values()) if (t.subscribed && !t.settings?.model) this.resume(t.id, true).catch(() => {});
        return;
      }
      case 'thread/commands/updated': if (T) T.commands = Array.isArray(p.commands) ? p.commands : []; break;
      case 'thread/inbox/updated': if (T) T.inbox = Array.isArray(p.inbox) ? p.inbox : []; break;
      case 'serverRequest/resolved': {
        const r = this.s.requests.get(p.requestId);
        if (r) { this.s.requests.delete(p.requestId); if (!r.answeredHere) this.s.resolved = [{ threadId: r.params?.threadId, verdict: '다른 곳에서 처리됨', at: Date.now() }, ...this.s.resolved].slice(0, 20); }
        break;
      }
      default: break;
    }
    this.emit();
  }

  // ── actions ──
  mark(reqId, verdict) {
    const r = this.s.requests.get(reqId);
    if (!r) return;
    r.answeredHere = true;
    this.s.resolved = [{ threadId: r.params?.threadId, verdict, at: Date.now() }, ...this.s.resolved].slice(0, 20);
    this.s.requests.delete(reqId);
    this.emit();
  }
  respondApproval(reqId, decision) {
    this.c.respond(reqId, { decision });
    this.mark(reqId, { accept: '승인함', acceptForSession: '세션 동안 허용', decline: '거절함', cancel: '취소함' }[decision]);
  }
  async answer(reqId, answers, comment) {
    const r = this.s.requests.get(reqId);
    if (!r) return;
    this.c.respond(reqId, { answers, ...(comment ? { comment } : {}) });
    this.mark(reqId, '답변함');
  }
  // delivery 'queue': a message sent while the session works waits until the work is done instead of steering it.
  async send(id, text, delivery = 'steer') {
    const q = asideQuestion(text);
    if (q !== null) return this.aside(id, q);
    let T = this.T(id);
    const input = [{ type: 'text', text }];
    const mode = delivery === 'queue' ? { delivery } : {};
    if (!T.subscribed) T = await this.resume(id, this.shown() === id);
    const cur = currentTurn(T);
    if (cur && T.status?.type === 'active') return this.guard(this.c.request('turn/steer', { threadId: id, expectedTurnId: cur.id, input, ...mode }), mode.delivery ? '대기열에 넣지 못했습니다' : '끼어들기 실패', id);
    return this.guard(this.c.request('turn/start', { threadId: id, input, ...mode }), '메시지를 보내지 못했습니다', id);
  }
  // Goes on with another model after a provider's policy refused the request. opencode cannot rerun a failed step, so a
  // message asks for it; unlike a revert, that keeps the work and file changes made before the refusal.
  async retryWith(id, model) {
    if (this.T(id).settings?.model !== model) await this.setSettings(id, { model });
    try { await this.send(id, '마지막 요청을 이어서 진행해 주세요.'); }
    catch (e) {
      // send leaves the error of the session on screen to its message box, which did not send this.
      if (this.shown() === id) this.toast(`다시 시도하지 못했습니다: ${e?.message || e}`);
      throw e;
    }
  }
  // A prompt waiting in the session's inbox: steer it into the run now, hold it until the run ends, or take it back.
  moveInbox(id, inboxId, delivery) {
    return this.guard(this.c.request('thread/inbox/update', { threadId: id, inboxId, delivery }), delivery === 'queue' ? '대기열로 옮기지 못했습니다' : '끼어들기로 바꾸지 못했습니다');
  }
  // false: the agent had already received it.
  async cancelInbox(id, inboxId) {
    const r = await this.guard(this.c.request('thread/inbox/cancel', { threadId: id, inboxId }), '메시지를 취소하지 못했습니다');
    if (!r?.cancelled) this.toast('이미 에이전트에게 전달된 메시지입니다', 'info');
    return !!r?.cancelled;
  }
  async aside(id, question) {
    if (!question) { this.toast('/btw 뒤에 물어볼 내용을 적어 주세요'); return null; }
    const r = await this.guard(this.c.request('thread/aside/start', { threadId: id, question }), '/btw 질문을 보내지 못했습니다', id);
    this.putAside(r.aside);
    if (r.aside.status === 'running') this.mine.add(r.aside.id);
    this.emit();
    return r.aside;
  }
  dismissAside(asideId) {
    this.s.asides.delete(asideId);
    this.mine.delete(asideId);
    this.emit();
    this.c.request('thread/aside/dismiss', { asideId }).catch((e) => console.warn('[omonitor] /btw 답변을 닫지 못했습니다:', e?.message || e));
  }
  upload(file) { return this.guard(this.c.backend.upload(file), '파일을 올리지 못했습니다'); }
  open(target, cwd) { return this.guard(this.c.backend.open(target, cwd), '열지 못했습니다'); }
  async interrupt(id) {
    const cur = currentTurn(this.T(id));
    if (cur) await this.guard(this.c.request('turn/interrupt', { threadId: id, turnId: cur.id }), '중단 실패');
  }
  async loadBots(refresh = false) {
    if (this.botRead && !refresh) return this.botRead;
    this.s.botsError = '';
    this.emit();
    const read = this.c.request('agent/list').then(
      ({ data }) => { if (this.botRead === read) this.s.bots = data; },
      (e) => { if (this.botRead === read) this.s.botsError = e?.message || '봇 목록을 불러오지 못했습니다'; },
    ).finally(() => {
      if (this.botRead !== read) return this.botRead;
      this.botRead = null;
      this.emit();
    });
    this.botRead = read;
    return read;
  }
  async botSettings(botId) { return (await this.c.request('agent/get', { botId })).bot; }
  async draftBotRole(brief, model, effort) {
    const { role } = await this.c.request('agent/draftRole', { brief, model, effort });
    return role;
  }
  async saveBot(params) {
    const { bot } = await this.c.request(params.botId ? 'agent/update' : 'agent/create', params);
    // The change notification can arrive before the reply, or after a newer edit on another device.
    await this.loadBots();
    return bot;
  }
  async deleteBot(botId) {
    await this.c.request('agent/delete', { botId });
    await this.loadBots();
  }
  async openAgent({ botId, threadId, create }) {
    const seq = this.syncSeq;
    const before = threadId && { ...this.T(threadId) };
    const r = await this.c.request('agent/open', { botId, threadId, create });
    if (seq !== this.syncSeq || !r.thread?.personal || r.thread.botId !== botId || r.thread.archived || (threadId && r.thread.id !== threadId)) throw new Error('봇 대화를 확인하지 못했습니다');
    this.mergeSnapshot({ ...r.thread, subscribed: true, settings: { model: modelRef(r.model, r.modelProvider), effort: r.reasoningEffort } }, before);
    const T = this.T(r.thread.id);
    this.emit();
    if (!T.historyLoaded) await this.loadHistory(T.id);
    if (seq !== this.syncSeq || this.T(T.id)?.botId !== botId || this.T(T.id).archived) throw new Error('봇 연결이 변경되었습니다');
    return T.id;
  }
  async startThread(cwd, text, settings = {}) {
    const patch = Object.fromEntries(Object.entries(settings).filter(([, v]) => v));
    const r = await this.guard(this.c.request('thread/start', { cwd, ...patch }), '세션을 만들지 못했습니다');
    const T = this.merge({ ...r.thread, subscribed: true, settings: { model: modelRef(r.model, r.modelProvider), effort: r.reasoningEffort } });
    this.emit();
    // Apply any settings missing from the response before sending the first message.
    const missed = Object.fromEntries(Object.entries(patch).filter(([k, v]) => (k === 'model' ? T.settings.model : T.settings.effort) !== v));
    if (Object.keys(missed).length) await this.setSettings(T.id, missed).catch(() => {});
    if (text) await this.send(T.id, text);
    return T.id;
  }
  async rename(id, name) { await this.guard(this.c.request('thread/name/set', { threadId: id, name }), '이름을 바꾸지 못했습니다'); this.T(id).name = name; this.emit(); }
  // before: a user message the copy ends just before.
  async fork(id, before) { const r = await this.guard(this.c.request('thread/fork', { threadId: id, ...(before && { before }) }), '복제 실패'); this.merge({ ...r.thread, subscribed: true }); this.emit(); return r.thread.id; }
  // Takes the conversation back to just before a user message, file changes included, until the next message.
  async revert(id, messageId) { await this.guard(this.c.request('thread/revert', { threadId: id, messageId }), '되돌리지 못했습니다'); }
  async unrevert(id) { await this.guard(this.c.request('thread/revert/clear', { threadId: id }), '되살리지 못했습니다'); }
  async archive(id) { await this.guard(this.c.request('thread/archive', { threadId: id }), '보관 실패'); Object.assign(this.T(id), { archived: true, subscribed: false }); this.emit(); }
  async unarchive(id) { await this.guard(this.c.request('thread/unarchive', { threadId: id }), '보관 해제 실패'); this.T(id).archived = false; this.emit(); }
  async unsubscribe(id) {
    await this.guard(this.c.request('thread/unsubscribe', { threadId: id }), '구독 해제 실패');
    this.T(id).subscribed = false;
    for (const r of this.reqsFor(id)) this.s.requests.delete(r.id);
    this.emit();
  }
  async remove(id, botId) { await this.guard(this.c.request('thread/delete', { threadId: id, botId }), '삭제 실패'); this.s.threads.delete(id); this.emit(); }
  async compact(id) { await this.guard(this.c.request('thread/compact/start', { threadId: id }), '압축 실패'); }
  async setSettings(id, patch) {
    await this.guard(this.c.request('thread/settings/update', { threadId: id, ...patch }), '설정을 바꾸지 못했습니다');
    const T = this.T(id); T.settings = { ...T.settings, ...patch }; this.emit();
  }
}
