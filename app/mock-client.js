// MockClient — an in-memory simulator of the session protocol the backend serves for opencode2, implementing the
// SessionClient contract (connect / close / request / respond / on). Same message shapes as the real server.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const M = 60000, H = 3600000, D = 86400000;
let n = 0;
const nid = (p) => `${p}_${(++n).toString(36)}${Math.random().toString(36).slice(2, 5)}`;
const txt = (t) => [{ type: 'text', text: t }];

const user = (t) => ({ type: 'userMessage', id: nid('it'), content: txt(t) });
const agent = (t) => ({ type: 'agentMessage', id: nid('it'), text: t });
const think = (...s) => ({ type: 'reasoning', id: nid('it'), summary: s, content: [] });
const cmd = (command, cwd, out, exitCode = 0, durationMs = 1400) => ({ type: 'commandExecution', id: nid('it'), command, cwd, status: exitCode === 0 ? 'completed' : 'failed', exitCode, aggregatedOutput: out, durationMs });
const fc = (path, diff, kind = 'update') => ({ type: 'fileChange', id: nid('it'), status: 'completed', changes: [{ path, kind, diff }] });
const dyn = (tool, args, result, success = true) => ({ type: 'dynamicToolCall', id: nid('it'), tool, arguments: args, status: 'completed', success, contentItems: [{ type: 'inputText', text: result }] });
// todowrite carries the whole list each call: the first `done` items are finished, the next one is under way, and `set`
// gives single items another status (cancelled).
const plan = (items, done = 0, set = {}) => ({ todos: items.map((content, i) => ({ content, status: set[content] || (i < done ? 'completed' : i === done ? 'in_progress' : 'pending') })) });
const todo = (items, done, set) => dyn('todowrite', plan(items, done, set), 'ok');
const agentResult = (agent, description, childId = '', state = 'completed') => ({ type: 'subagentResult', id: nid('it'), status: 'completed', agent, description, childId, state });
// The turns before a user message and the ones from it on; a message inside a turn splits that turn.
function cutAt(turns, id) {
  const at = turns.findIndex((u) => u.items.some((i) => i.id === id));
  if (at < 0) return [turns, []];
  const u = turns[at], k = u.items.findIndex((i) => i.id === id);
  return [[...turns.slice(0, at), ...(k > 0 ? [{ ...u, items: u.items.slice(0, k) }] : [])], [{ ...u, id: k > 0 ? nid('tu') : u.id, items: u.items.slice(k) }, ...turns.slice(at + 1)]];
}
const mcp = (server, tool, args, result) => ({ type: 'mcpToolCall', id: nid('it'), server, tool, arguments: args, status: 'completed', result: { content: [{ type: 'text', text: result }] } });
const PROACTIVE_INTERVALS = new Set([30, 60, 180, 360]);
function permissionMode(value = 'ask') {
  if (value !== 'ask' && value !== 'yolo') throw new Error('봇의 실행 권한을 확인하세요');
  return value;
}
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
function parseProactive(raw, botId, threads) {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('먼저 말 걸기 설정 형식을 확인하세요');
  if (typeof raw.enabled !== 'boolean') throw new Error('먼저 말 걸기 사용 여부를 확인하세요');
  const { mode, start, end, intervalMinutes, dailyLimit, instructions, threadId } = raw;
  if (mode !== undefined && mode !== 'assistant' && mode !== 'conversation') throw new Error('연락 방식을 확인하세요');
  if (typeof start !== 'string' || !TIME_RE.test(start) || typeof end !== 'string' || !TIME_RE.test(end)) {
    throw new Error('먼저 말 걸기 시간은 HH:MM 형식으로 입력하세요');
  }
  if (!PROACTIVE_INTERVALS.has(intervalMinutes)) throw new Error('확인 간격은 30, 60, 180, 360분 중 하나여야 합니다');
  if (!Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 10) throw new Error('하루 최대 횟수는 1~10 사이여야 합니다');
  if (typeof instructions !== 'string' || instructions.length > 2000) throw new Error('먼저 말 걸 때 지침은 2,000자 이내로 입력하세요');
  if (typeof threadId !== 'string' || threadId.length > 256) throw new Error('대상 대화 형식을 확인하세요');
  if (raw.enabled && threadId) {
    const t = botId ? threads.get(threadId) : null;
    if (!t || !t.personal || t.botId !== botId || t.archived || t.hidden) {
      throw new Error('이 봇의 보관되지 않은 대화만 선택할 수 있습니다');
    }
  }
  return { enabled: raw.enabled, ...(mode && { mode }), start, end, intervalMinutes, dailyLimit, instructions, threadId };
}

const PAY = '/Users/me/work/payments-api';
const SKILLS = [
  ...[['btw', '곁가지 질문 · 대화에 남지 않고 작업도 멈추지 않습니다'], ['init', 'AGENTS.md 만들기'], ['review', '변경 사항 리뷰']].map(([name, desc]) => ({ kind: 'command', name, desc, source: 'builtin' })),
  ...[['refactor', '리팩터링 + 테스트 검증'], ['git-master', '원자적 커밋 · 리베이스 · 이력 추적'], ['frontend', 'UI/UX 구현 · 스타일링'], ['debugging', '재현 → 원인 추적 → 수정 검증'], ['security-review', '변경 사항 보안 검토'], ['payments-runbook', '결제 장애 대응 절차 (사용자 스킬)', 'user'], ['korean-copy', '한국어 UI 카피 톤 가이드 (사용자 스킬)', 'user']].map(([name, desc, source = 'builtin']) => ({ kind: 'skill', name, label: `/skill:${name}`, insert: `/skill:${name} `, desc, source })),
];
const PAY_PLAN = ['기존 PaymentService 호출부 파악', '게이트웨이별 차이점 정리', '테스트 커버리지 확인', 'PaymentAdapter 인터페이스 정의', 'TossAdapter 구현', 'StripeAdapter 구현', 'PaymentService 의존성 주입으로 교체', '단위 테스트 추가', '통합 테스트 실행'];
const PAY_PLAN2 = [...PAY_PLAN, '부분 capture 가드 추가'];
const CI_PLAN = ['워크플로 현황 파악', 'bun으로 전환', 'lint 잡 통합', '브랜치에 푸시'];
const MIG_PLAN = ['스키마 확인', '마이그레이션 작성', 'dry-run', '롤백 스크립트', '리뷰 요청'];
const DIFF_IFACE = `diff --git a/src/payments/adapter.ts b/src/payments/adapter.ts
new file mode 100644
--- /dev/null
+++ b/src/payments/adapter.ts
@@ -0,0 +1,12 @@
+export interface PaymentAdapter {
+  readonly gateway: 'toss' | 'stripe'
+  authorize(req: AuthorizeRequest): Promise<AuthorizeResult>
+  capture(paymentId: string, amount: Money): Promise<CaptureResult>
+  refund(paymentId: string, amount?: Money): Promise<RefundResult>
+}
+
+export type Money = { currency: 'KRW' | 'USD'; value: number }
+export interface AuthorizeRequest { orderId: string; amount: Money; idempotencyKey: string }
+export interface AuthorizeResult { paymentId: string; status: 'authorized' | 'declined' }
+export interface CaptureResult { status: 'captured' | 'failed' }
+export interface RefundResult { status: 'refunded' | 'failed' }`;
const DIFF_TOSS = `diff --git a/src/payments/toss.ts b/src/payments/toss.ts
--- a/src/payments/toss.ts
+++ b/src/payments/toss.ts
@@ -1,9 +1,14 @@
-import { PaymentService } from './service'
+import type { PaymentAdapter, AuthorizeRequest } from './adapter'
 
-export async function payWithToss(orderId: string, amount: number) {
-  const res = await PaymentService.call('toss', { orderId, amount })
-  return res.data
+export class TossAdapter implements PaymentAdapter {
+  readonly gateway = 'toss' as const
+  constructor(private http: HttpClient, private secret: string) {}
+
+  async authorize(req: AuthorizeRequest) {
+    const res = await this.http.post('/v1/payments/confirm', toTossBody(req))
+    return { paymentId: res.paymentKey, status: mapStatus(res.status) }
+  }
 }`;
const DIFF_STRIPE = `diff --git a/src/payments/stripe.ts b/src/payments/stripe.ts
new file mode 100644
--- /dev/null
+++ b/src/payments/stripe.ts
@@ -0,0 +1,16 @@
+import Stripe from 'stripe'
+import type { PaymentAdapter, AuthorizeRequest } from './adapter'
+
+export class StripeAdapter implements PaymentAdapter {
+  readonly gateway = 'stripe' as const
+  constructor(private stripe: Stripe) {}
+
+  async authorize(req: AuthorizeRequest) {
+    const intent = await this.stripe.paymentIntents.create(
+      { amount: req.amount.value, currency: req.amount.currency.toLowerCase(), capture_method: 'manual' },
+      { idempotencyKey: req.idempotencyKey },
+    )
+    return { paymentId: intent.id, status: intent.status === 'requires_capture' ? 'authorized' : 'declined' }
+  }
+}`;
const DIFF_SERVICE = `diff --git a/src/payments/service.ts b/src/payments/service.ts
--- a/src/payments/service.ts
+++ b/src/payments/service.ts
@@ -3,18 +3,11 @@
-export class PaymentService {
-  static async call(gateway: string, body: unknown) {
-    if (gateway === 'toss') return tossClient.post('/confirm', body)
-    if (gateway === 'stripe') return stripeClient.charge(body)
-    throw new Error('unknown gateway')
-  }
-}
+export class PaymentService {
+  constructor(private adapters: Record<Gateway, PaymentAdapter>) {}
+
+  authorize(gateway: Gateway, req: AuthorizeRequest) {
+    return this.adapters[gateway].authorize(req)
+  }
+}`;
const DIFF_CI = `diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml
--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -8,20 +8,12 @@ jobs:
   test:
     runs-on: ubuntu-latest
     steps:
       - uses: actions/checkout@v4
-      - uses: actions/setup-node@v4
-        with:
-          node-version: 20
-      - run: npm ci
-      - run: npm run lint
-      - run: npm test
+      - uses: oven-sh/setup-bun@v2
+      - run: bun install --frozen-lockfile
+      - run: bun run check
-  lint:
-    runs-on: ubuntu-latest
-    steps:
-      - uses: actions/checkout@v4
-      - run: npm ci && npm run lint`;
const DIFF_COPY = `diff --git a/src/onboarding/copy.ko.json b/src/onboarding/copy.ko.json
--- a/src/onboarding/copy.ko.json
+++ b/src/onboarding/copy.ko.json
@@ -1,6 +1,6 @@
 {
-  "welcome.title": "환영합니다! 서비스를 시작하시겠습니까?",
+  "welcome.title": "시작해 볼까요?",
-  "permission.body": "원활한 서비스 이용을 위하여 알림 권한을 허용하여 주십시오.",
+  "permission.body": "중요한 소식만 알려 드릴게요.",
   "done.cta": "완료"
 }`;

function longTestOutput() {
  const files = ['adapter', 'toss', 'stripe', 'service', 'refund', 'capture', 'webhook', 'idempotency'];
  const out = ['bun test v1.2.21', ''];
  let i = 0;
  for (const f of files) {
    out.push(`src/payments/__tests__/${f}.test.ts:`);
    for (let k = 0; k < 78; k++) { i++; out.push(`✓ ${f} › case ${String(k + 1).padStart(2, '0')} ${['authorizes', 'captures', 'refunds', 'rejects invalid amount', 'retries on 429', 'keeps idempotency'][k % 6]} [${(Math.random() * 9 + 0.4).toFixed(2)}ms]`); }
    out.push('');
  }
  out.push(` ${i} pass`, ' 0 fail', ` ${i * 3} expect() calls`, `Ran ${i} tests across ${files.length} files. [2.41s]`);
  return out.join('\n');
}

function seed(now) {
  const T = (ms) => now - ms;
  const threads = new Map();
  const add = (t) => threads.set(t.id, t);
  const base = (o) => ({ preview: '', archived: false, loaded: true, hidden: false, tasks: null, settings: { model: 'claude-opus-5', effort: 'high' }, turns: [], ...o });

  // 1. todo 5/9 + 3 subagents, actively working
  const pay1 = [
    user('결제 모듈을 게이트웨이별 어댑터로 분리해줘. 기존 테스트는 전부 통과해야 해.'),
    think('PaymentService가 toss/stripe 분기를 직접 들고 있다.', '어댑터 인터페이스를 먼저 정의하고 게이트웨이별 구현을 옮기는 순서가 안전하다.'),
    dyn('read', { path: '/Users/me/.config/opencode/skills/refactor/SKILL.md' }, '---\nname: refactor\n---'),
    todo(PAY_PLAN, 0),
    cmd('rg -n "PaymentService" src --stats', PAY, 'src/checkout/confirm.ts:14:  const res = await PaymentService.call(gateway, body)\nsrc/payments/toss.ts:1:import { PaymentService } from \'./service\'\nsrc/payments/stripe-legacy.ts:3:import { PaymentService } from \'./service\'\nsrc/subscriptions/renew.ts:41:    await PaymentService.call(\'stripe\', payload)\n\n4 matches\n4 matched lines\n4 files contained matches', 0, 380),
    todo(PAY_PLAN, 1),
    todo(PAY_PLAN, 2),
    agentResult('general', 'PaymentIntent 문서 조사'),
    cmd('bun test --coverage src/payments', PAY, 'src/payments/__tests__/service.test.ts:\n✓ PaymentService › toss confirm [3.12ms]\n✓ PaymentService › stripe charge [2.87ms]\n\n 2 pass\n 0 fail\n---------------------|---------|---------|\nFile                 | % Funcs | % Lines |\n---------------------|---------|---------|\nsrc/payments/service |   66.67 |   58.33 |\n---------------------|---------|---------|', 0, 2100),
    todo(PAY_PLAN, 3),
    fc('src/payments/adapter.ts', DIFF_IFACE, 'add'),
    todo(PAY_PLAN, 4),
    fc('src/payments/toss.ts', DIFF_TOSS),
    todo(PAY_PLAN, 5),
    agent('**TossAdapter**까지 옮겼습니다. 다음은 `StripeAdapter`입니다.\n\n- `PaymentAdapter` 인터페이스: `authorize` / `capture` / `refund`\n- Toss는 `paymentKey`를 `paymentId`로 매핑\n\nStripe 쪽은 idempotency key 처리 방식을 서브에이전트에게 확인시키고 있습니다.'),
  ];
  add(base({ id: 'th_pay', name: '결제 모듈 리팩터링', cwd: PAY, preview: '결제 모듈을 게이트웨이별 어댑터로 분리해줘…', status: { type: 'active', activeFlags: [] }, createdAt: T(47 * M), updatedAt: T(6000),
    turns: [{ id: 'tu_pay1', status: 'inProgress', startedAt: T(47 * M), items: pay1 }],
    tasks: [
      { task_id: 'bg_7f2a', name: 'Stripe SDK 사용처 탐색', task_summary: 'stripe.* 호출부와 버전별 차이 수집', agent_type: 'explore', model: 'gpt-5.6-luna-fast', cost_usd: 0.0412, live_progress: { activity: 'grep 결과 정리 중', started_at: T(4 * M), current_tool: 'grep' }, run_stats: { tool_calls: 14, tokens: 38200 } },
      { task_id: 'bg_7f2b', name: 'PaymentIntent 문서 조사', task_summary: 'manual capture + idempotency 규칙 확인', agent_type: 'general', model: 'gpt-5.6-luna-fast', cost_usd: 0.1837, run_stats: { tool_calls: 9, tokens: 61000, duration_ms: 142000 }, final_response: 'PaymentIntent 생성 시 capture_method=manual을 쓰면 7일 내 capture해야 합니다. idempotencyKey는 요청 옵션으로 넘기며 24시간 유지됩니다.' },
      { task_id: 'bg_7f2c', name: '어댑터 경계 설계 리뷰', task_summary: '환불·부분취소가 인터페이스에 맞는지 검토', agent_type: 'general', model: 'gpt-6.3-astra', child_session_id: 'th_review', cost_usd: 0, estimated_usd: 0.112, live_progress: { activity: '설계안 검토', started_at: T(2 * M), current_tool: 'read' }, run_stats: { tool_calls: 3, tokens: 38500, cached_tokens: 30000 } },
    ] }));
  add(base({ id: 'th_review', hidden: true, parentId: 'th_pay', name: 'general · 어댑터 경계 설계 리뷰', cwd: PAY, status: { type: 'active', activeFlags: [] }, createdAt: T(2 * M), updatedAt: T(8000), settings: { model: 'gpt-6.3-astra', effort: 'high' },
    turns: [{ id: 'tu_or1', status: 'inProgress', startedAt: T(2 * M), items: [user('PaymentAdapter 설계안을 리뷰해 줘. 환불/부분취소가 인터페이스에 맞는지 확인할 것.'), think('refund(paymentId, amount?)는 부분 환불을 표현할 수 있다.', '부분 capture는 Stripe에만 있으므로 선택 기능으로 분리할지 판단 필요.'), dyn('read', { path: 'src/payments/adapter.ts' }, '12 lines')] }] }));

  // 2. waiting on command approval
  add(base({ id: 'th_ci', name: 'CI 파이프라인 정리', cwd: '/Users/me/work/infra', preview: 'CI를 bun으로 바꾸고 lint 잡을 합쳐줘', status: { type: 'active', activeFlags: ['waitingOnApproval'] }, createdAt: T(22 * M), updatedAt: T(90000), settings: { model: 'claude-sonnet-5', effort: 'medium' },
    turns: [{ id: 'tu_ci1', status: 'inProgress', startedAt: T(22 * M), items: [
      user('CI를 bun으로 바꾸고 lint 잡을 test 잡에 합쳐줘. 정리한 커밋은 chore/ci-cleanup에 올려.'),
      todo(CI_PLAN, 0),
      cmd('gh workflow list', '/Users/me/work/infra', 'ci        active  48211093\nrelease   active  48211107\nnightly   active  51902214', 0, 820),
      todo(CI_PLAN, 1),
      fc('.github/workflows/ci.yml', DIFF_CI),
      todo(CI_PLAN, 2),
      todo(CI_PLAN, 3),
      cmd('git rebase -i --autosquash origin/main', '/Users/me/work/infra', 'Successfully rebased and updated refs/heads/chore/ci-cleanup.', 0, 1900),
    ] }] }));

  // 3. waiting on 2 multiple-choice questions
  add(base({ id: 'th_copy', name: '온보딩 화면 카피', cwd: '/Users/me/work/web-app', preview: '온보딩 카피를 더 자연스럽게 다듬어줘', status: { type: 'active', activeFlags: ['waitingOnUserInput'] }, createdAt: T(9 * M), updatedAt: T(40000), settings: { model: 'claude-sonnet-5', effort: 'low' },
    turns: [{ id: 'tu_copy1', status: 'inProgress', startedAt: T(9 * M), items: [
      user('온보딩 카피를 더 자연스럽게 다듬어줘. 번역투 같은 문장이 많아.'),
      cmd('rg -c "" src/onboarding/copy.ko.json', '/Users/me/work/web-app', '38', 0, 120),
      think('번역투 표현이 12곳. 톤을 정하지 않으면 전체를 두 번 고쳐야 한다.'),
      agent('카피 38줄 중 번역투로 보이는 문장이 **12곳** 있습니다. 톤과 범위를 먼저 정해 주세요.'),
    ] }] }));

  // 4. idle, two finished turns
  add(base({ id: 'th_docs', name: '문서 사이트 빌드', cwd: '/Users/me/work/docs', preview: '사이드바 정렬을 frontmatter order 기준으로', status: { type: 'idle' }, createdAt: T(5 * H), updatedAt: T(2 * H), settings: { model: 'claude-sonnet-5', effort: 'medium' },
    turns: [
      { id: 'tu_d1', status: 'completed', startedAt: T(5 * H), completedAt: T(4.6 * H), items: [user('빌드가 3분 넘게 걸려. 원인 찾아서 줄여줘.'), agent('이미지 최적화 플러그인이 매번 전체를 다시 처리하고 있었습니다. 캐시를 켜서 빌드가 **3분 12초 → 48초**로 줄었습니다.')] },
      { id: 'tu_d2', status: 'completed', startedAt: T(2.4 * H), completedAt: T(2 * H), items: [user('사이드바 정렬을 frontmatter order 기준으로 바꿔줘.'), agent('`sidebar.ts`가 frontmatter의 `order` 값으로 정렬하고, 값이 없는 문서는 제목 순으로 뒤에 둡니다.')] },
    ] }));

  // 5. stopped with an error
  add(base({ id: 'th_mig', name: '마이그레이션 스크립트', cwd: PAY, preview: 'orders 테이블 파티셔닝 마이그레이션 작성', status: { type: 'systemError' }, createdAt: T(80 * M), updatedAt: T(14 * M), lastError: '모델 제공자 응답 시간 초과 — 3회 재시도 후 중단했습니다.', settings: { model: 'gpt-5.6-sol', effort: 'high' },
    turns: [{ id: 'tu_m1', status: 'failed', startedAt: T(80 * M), completedAt: T(14 * M), error: { message: '모델 제공자 응답 시간 초과 — 3회 재시도 후 중단했습니다.' }, items: [
      user('orders 테이블을 월 단위로 파티셔닝하는 마이그레이션 작성해줘. dry-run까지.'),
      todo(MIG_PLAN, 0),
      todo(MIG_PLAN, 1),
      fc('migrations/0042_partition_orders.sql', `--- /dev/null\n+++ b/migrations/0042_partition_orders.sql\n@@ -0,0 +1,6 @@\n+CREATE TABLE orders_p (LIKE orders INCLUDING ALL)\n+  PARTITION BY RANGE (created_at);\n+\n+CREATE TABLE orders_2026_09 PARTITION OF orders_p\n+  FOR VALUES FROM ('2026-09-01') TO ('2026-10-01');\n+-- TODO: backfill`, 'add'),
      todo(MIG_PLAN, 2),
      cmd('bun run migrate:dry 0042', PAY, '▶ dry-run 0042_partition_orders\n  ✓ CREATE TABLE orders_p\n  ✗ CREATE TABLE orders_2026_09\n    error: no partition of relation "orders_p" found for row\n    DETAIL: Partition key of the failing row contains (created_at) = (2025-12-31 23:59:59+09).\n\n1 statement failed. Rolled back.', 1, 3400),
    ] }] }));

  // 6. archived
  add(base({ id: 'th_arch', name: '로그 파서 프로토타입', cwd: '/Users/me/work/log-parser', preview: 'nginx 로그를 파싱해서 p95 레이턴시 뽑기', archived: true, loaded: false, status: { type: 'idle' }, createdAt: T(4 * D), updatedAt: T(3 * D),
    turns: [{ id: 'tu_a1', status: 'completed', startedAt: T(4 * D), completedAt: T(3 * D), items: [user('nginx 로그를 파싱해서 p95 레이턴시 뽑아줘'), agent('`parse.ts`로 p95를 계산합니다. 샘플 로그 기준 **p95 = 184ms**.')] }] }));

  return threads;
}

// Branches and worktrees of the seeded sessions: payments-api runs two tasks in worktrees beside its main checkout,
// docs' worktree has already been cleaned up, and log-parser sits on a detached HEAD.
function mockGit(threads) {
  const W = '/Users/me/work';
  const tree = (path, branch, o = {}) => ({ path, branch, head: o.head || null, main: !!o.main, locked: false, missing: false, upstream: o.upstream || null, ahead: o.ahead || 0, behind: o.behind || 0, changes: o.changes || 0 });
  const repo = (root, trees) => [`${root}/.git`, { root, name: root.split('/').pop(), worktrees: trees }];
  const repos = Object.fromEntries([
    repo(PAY, [tree(PAY, 'main', { main: true, upstream: 'origin/main', behind: 2 }), tree(`${PAY}/.worktree/payment-adapters`, 'refactor/payment-adapters', { changes: 4 }),
      tree(`${PAY}/.worktree/partition-orders`, 'feat/partition-orders', { upstream: 'origin/feat/partition-orders', ahead: 2, changes: 1 })]),
    repo(`${W}/infra`, [tree(`${W}/infra`, 'chore/ci-cleanup', { main: true, upstream: 'origin/chore/ci-cleanup', ahead: 3 })]),
    repo(`${W}/web-app`, [tree(`${W}/web-app`, 'main', { main: true, upstream: 'origin/main', changes: 1 })]),
    repo(`${W}/docs`, [tree(`${W}/docs`, 'main', { main: true, upstream: 'origin/main' })]),
    repo(`${W}/log-parser`, [tree(`${W}/log-parser`, null, { main: true, head: '4f2c9a1e7b0d5c3a9e8f1b2c4d6e8f0a1b3c5d7e' })]),
  ]);
  const at = (root, path, o = {}) => {
    const id = `${root}/.git`, w = repos[id].worktrees.find((x) => x.path === path);
    return { repo: id, worktree: path, branch: o.branch ?? w?.branch ?? null, head: w?.head ?? null, removed: !w, inferred: path !== root };
  };
  const all = {
    th_pay: at(PAY, `${PAY}/.worktree/payment-adapters`), th_review: at(PAY, `${PAY}/.worktree/payment-adapters`), th_mig: at(PAY, `${PAY}/.worktree/partition-orders`),
    th_ci: at(`${W}/infra`, `${W}/infra`), th_copy: at(`${W}/web-app`, `${W}/web-app`), th_arch: at(`${W}/log-parser`, `${W}/log-parser`),
    th_docs: at(`${W}/docs`, `${W}/docs/.worktree/sidebar-order`, { branch: 'docs/sidebar-order' }),
  };
  const ids = new Set(threads.map((t) => t.id));
  return { checkedAt: Date.now(), repos, threads: Object.fromEntries(Object.entries(all).filter(([id]) => ids.has(id))) };
}

export class MockClient {
  constructor(opts = {}) {
    this.speed = opts.speed ?? 1;
    this.ls = { notification: new Set(), serverRequest: new Set(), connection: new Set() };
    this.connState = 'closed';
    this.subs = new Set();
    this.bots = new Map([['default', { id: 'default', name: 'Agent', icon: '🤖', model: '', effort: '', permissionMode: 'ask', role: '이 컴퓨터의 개인 비서입니다.', memory: '', revision: '1' }]]);
    this.pending = new Map();
    this.runners = new Map();
    this.reqSeq = 700;
    this.started = new Set();
    this.asides = new Map();
    this.threads = seed(Date.now());
    this.models = [
      { id: 'claude-opus-5', displayName: 'Claude Opus 5', defaultReasoningEffort: 'high', supportedReasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'claude-sonnet-5', displayName: 'Claude Sonnet 5', defaultReasoningEffort: 'high', supportedReasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'gpt-5.6-sol', displayName: 'GPT-5.6 Sol', defaultReasoningEffort: 'high', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'kimi-k3', displayName: 'Kimi K3', supportedReasoningEfforts: ['low', 'medium', 'max'] },
    ];
    this.seedRequests();
    // omonitor's own usage logins, faked in the page (nothing is sent anywhere): see _loginStart/_loginComplete.
    this.auth = { claude: { connected: true, email: 'me@example.com', expiresAt: Date.now() + 8 * H }, chatgpt: { connected: true, email: 'me@example.com', expiresAt: Date.now() + 9 * D } };
    this.logins = new Map();
    this.backend = {
      listSkills: async () => { await sleep(200); return SKILLS; },
      usage: async () => {
        await sleep(300);
        const at = (h) => Date.now() + h * 3600 * 1000;
        return { checkedAt: Date.now(), accounts: [
          { provider: 'claude', name: 'Claude', plan: null, windows: [{ label: '5시간', percent: 38, resetsAt: at(2.4) }, { label: '주간', percent: 74, resetsAt: at(61) }, { label: '주간 Opus', percent: 12, resetsAt: at(61) }] },
          { provider: 'chatgpt', name: 'ChatGPT', plan: 'pro', windows: [{ label: '5시간', percent: 9, resetsAt: at(4.1) }, { label: '주간', percent: 93, resetsAt: at(30) }] },
        ].map((a) => this.auth[a.provider].connected ? a : { ...a, plan: null, windows: [], errorCode: 'credentials', error: '설정의 구독 계정에서 로그인하세요' }) };
      },
      usageAuth: async () => {
        await sleep(150);
        return { accounts: ['claude', 'chatgpt'].map((provider) => ({ provider, ...this.auth[provider] })), pending: [...this.logins.values()].map((f) => ({ ...f.view })) };
      },
      usageLogin: async (provider) => { await sleep(250); return this._loginStart(provider); },
      usageComplete: (provider, id, input) => this._loginComplete(provider, id, input),
      usageCancel: async (provider, id) => { await sleep(150); this._loginFlow(provider, id); this._loginEnd(provider); return { ok: true }; },
      usageLogout: async (provider) => { await sleep(250); this._loginEnd(provider); this.auth[provider] = { connected: false, email: null, expiresAt: null }; return { ok: true }; },
      gitSummary: async (threads) => { await sleep(250); return mockGit(threads); },
      // The simulator opens nothing on the Mac: a URL goes to a browser tab as before, a file path only reports back.
      open: async (target) => {
        if (/^https?:\/\//i.test(target)) { window.open(target, '_blank', 'noopener'); return { opened: 'browser' }; }
        await sleep(150);
        return { opened: 'app' };
      },
      // A pretend omonitor update; the flag outlives the page reload that follows an update, like the real new version would.
      omonitorVersion: async () => {
        await sleep(300);
        const base = { upstream: 'origin/main', ahead: 0, blocked: null, fetchError: null, checkedAt: Date.now() };
        if (sessionStorage.getItem('mc.mockOmonitorUpdated')) return { ...base, current: '9c1e2d4', latest: '9c1e2d4', behind: 0, commits: [], updateAvailable: false, restartNeeded: false };
        const ago = (h) => Date.now() - h * 3600 * 1000;
        return { ...base, current: '38a3f12', latest: '9c1e2d4', behind: 3, updateAvailable: true, restartNeeded: true, commits: [
          { sha: '9c1e2d4', subject: 'Show omonitor updates beside the opencode2 version', at: ago(2) },
          { sha: '71b0a3e', subject: 'Keep the session list order while a turn streams', at: ago(20) },
          { sha: '5d2f8c1', subject: 'Tighten the session list spacing on phones', at: ago(30) },
        ] };
      },
      omonitorUpdate: async () => {
        await sleep(1500);
        sessionStorage.setItem('mc.mockOmonitorUpdated', '1');
        return { from: '38a3f12', to: '9c1e2d4', installed: false, restartNeeded: false, restarting: false };
      },
    };
  }
  _usage(t, add = 0) {
    if (t.id !== 'th_pay') return;
    t.used = Math.min(200000, (t.used || 121400) + add);
    // The bridge's shape: each call re-reads the previous prompt from the cache and sends only what is new.
    const prompt = t.used - 900, read = Math.max(0, prompt - add - 1800), hit = (read / prompt) * 100;
    const cache = { hit: hit >= 99 && hit < 100 ? Math.floor(hit * 10) / 10 : Math.round(hit), cold: false, read, prompt };
    this._notify('thread/tokenUsage/updated', { threadId: t.id, tokenUsage: { total: { totalTokens: t.used }, modelContextWindow: 200000, cache } });
  }
  // A pretend browser login with the real backend's states. Claude finishes with a pasted code#state; ChatGPT's local
  // callback "arrives" 8s after start, or a pasted http://localhost:1455/auth/callback?code=… finishes it (?error=…
  // plays a refused login). Input starting with "fail" plays a failed token exchange.
  _loginStart(provider) {
    this._loginEnd(provider);
    const view = { provider, id: nid('login'), url: `${provider === 'claude' ? 'https://claude.ai' : 'https://auth.openai.com'}/oauth/authorize?client_id=omonitor-simulator&state=${nid('st')}`, expiresAt: Date.now() + 10 * M, mode: provider === 'chatgpt' ? 'callback' : 'paste', status: 'pending' };
    const f = { view, timers: [setTimeout(() => Object.assign(view, { status: 'error', error: '로그인 요청이 만료됐습니다. 다시 로그인하세요' }), 10 * M)] };
    if (provider === 'chatgpt') f.timers.push(setTimeout(() => { if (view.status === 'pending') this._loginExchange(f, true); }, 8000));
    this.logins.set(provider, f);
    return { ...view };
  }
  _loginFlow(provider, id) {
    const f = this.logins.get(provider);
    if (!f || f.view.id !== id) throw new Error('로그인 요청을 찾지 못했습니다');
    return f;
  }
  _loginEnd(provider) { this.logins.get(provider)?.timers.forEach(clearTimeout); this.logins.delete(provider); }
  async _loginExchange(f, ok) {
    f.view.status = 'exchanging';
    await sleep(1200);
    if (this.logins.get(f.view.provider) !== f) return '로그인 요청이 취소됐습니다';
    f.timers.forEach(clearTimeout);
    if (!ok) return Object.assign(f.view, { status: 'error', error: '인증 교환에 실패했습니다 (HTTP 400). 구독 계정에서 다시 로그인하세요' }).error;
    this.auth[f.view.provider] = { connected: true, email: 'me@example.com', expiresAt: Date.now() + 8 * H };
    f.view.status = 'complete';
    return null;
  }
  async _loginComplete(provider, id, input) {
    await sleep(200);
    const f = this._loginFlow(provider, id), text = input.trim();
    if (f.view.status !== 'pending') throw new Error('이미 처리된 로그인 요청입니다');
    const mismatch = '승인 코드가 이 로그인 요청과 일치하지 않습니다. 다시 로그인하세요';
    if (provider === 'claude' && !/^[^#\s]+#[^#\s]+$/.test(text)) throw new Error(mismatch);
    if (provider === 'chatgpt') {
      let url;
      try { url = new URL(text); } catch (e) { if (e instanceof TypeError) throw new Error('로그인 후 이동한 주소 전체를 붙여넣으세요'); throw e; }
      if (url.origin !== 'http://localhost:1455' || url.pathname !== '/auth/callback') throw new Error('ChatGPT 로그인 콜백 주소가 아닙니다');
      if (url.searchParams.has('error')) throw new Error('ChatGPT 로그인이 취소됐습니다');
      if (!url.searchParams.get('code')) throw new Error(mismatch);
    }
    const failed = await this._loginExchange(f, !text.startsWith('fail'));
    if (failed) throw new Error(failed);
    return { ok: true };
  }
  setSpeed(s) { this.speed = s; }
  on(ev, cb) { this.ls[ev].add(cb); return () => this.ls[ev].delete(cb); }
  _emit(ev, p) { for (const cb of [...this.ls[ev]]) { try { cb(p); } catch (e) { console.error(e); } } }
  _conn(state, extra = {}) { this.connState = state; this._emit('connection', { state, ...extra }); }
  async _tick(ms) { let left = ms; while (left > 0) { await sleep(120); if (this.connState === 'open' && this.speed > 0) left -= 120 * this.speed; } }

  async connect() {
    this._conn('connecting');
    await sleep(900);
    this._conn('open');
    // Like opencode2 loading a location that sat idle: no models at first, then catalog/updated once they are in.
    setTimeout(() => { this.catalogReady = true; this._notify('catalog/updated', {}, false); }, 600);
    await this.request('initialize', { clientInfo: { name: 'omonitor', version: '0.1.0' }, capabilities: { experimentalApi: true } });
  }
  close() { this._conn('closed'); for (const r of this.runners.values()) r.cancel = true; }
  async wake() {}
  simulateDisconnect() {
    if (this.connState !== 'open') return;
    this.subs.clear();
    this._conn('reconnecting', { attempt: 1, retryInMs: 3000 });
    setTimeout(() => this._conn('reconnecting', { attempt: 2, retryInMs: 3000 }), 3000);
    setTimeout(() => this._conn('open', { reconnected: true }), 6000);
  }
  reconnectNow() { if (this.connState === 'reconnecting') this._conn('open', { reconnected: true }); }

  _notify(method, params, scoped = true) {
    if (this.connState !== 'open') return;
    if (scoped && params.threadId && !this.subs.has(params.threadId)) return;
    this._emit('notification', { method, params, emittedAtMs: Date.now() });
  }
  _proactive(threadId, text) {
    const t = this._th(threadId), p = this.bots.get(t.botId)?.proactive;
    if (!p?.enabled || (p.threadId && threadId !== p.threadId) || t.archived || t.status.type !== 'idle') return;
    t.updatedAt = Date.now();
    const turn = { id: nid('tu'), status: 'completed', lastAt: t.updatedAt, items: [{ ...agent(text), proactive: true }] };
    t.turns.push(turn);
    this._notify('agent/proactive', { threadId, turn }, false);
  }
  _serverRequest(method, params, onResult) {
    const id = ++this.reqSeq;
    const t = this.threads.get(params.threadId);
    if (method.endsWith('/requestApproval') && t?.personal && !t.archived && this.bots.get(t.botId)?.permissionMode === 'yolo') {
      onResult?.({ decision: 'accept' });
      return id;
    }
    const req = { id, method, params, onResult, emitted: false };
    this.pending.set(id, req);
    if (this.subs.has(params.threadId)) this._emitReq(req);
    return id;
  }
  _emitReq(req) {
    req.emitted = true;
    this._emit('serverRequest', { id: req.id, method: req.method, params: req.params });
    if (req.params.timeoutMs && !req.timer) {
      req.timer = setTimeout(() => { if (this.pending.has(req.id)) this._resolve(req.id, { timedOut: true }); }, req.params.timeoutMs);
    }
  }
  _resolve(id, result) {
    const req = this.pending.get(id); if (!req) return;
    this.pending.delete(id); clearTimeout(req.timer);
    this._notify('serverRequest/resolved', { threadId: req.params.threadId, requestId: id });
    req.onResult?.(result);
  }
  respond(id, result) { setTimeout(() => this._resolve(id, result), 120); }
  respondError(id) { this._resolve(id, { decision: 'decline' }); }

  async request(method, params = {}) {
    await sleep(60 + Math.random() * 140);
    if (this.connState !== 'open') throw { code: -32000, message: '시뮬레이터에 연결되어 있지 않습니다' };
    const h = this.h[method];
    if (!h) throw { code: -32601, message: `Method not found: ${method}` };
    return h.call(this, params);
  }

  // ─── helpers ───
  _th(id) { const t = this.threads.get(id); if (!t) throw { code: -32602, message: `thread not found: ${id}` }; return t; }
  _pub(t, withTurns) {
    const { turns, reverted, tasks, settings, hidden, loaded, lastError, ...pub } = t;
    const out = { ...pub, cwd: t.cwd, status: t.status, revert: this._revertView(t), inbox: (t.inbox || []).map((p) => ({ ...p })) };
    if (withTurns) out.turns = turns.map((u) => ({ ...u, items: u.items.map((i) => ({ ...i })) }));
    return out;
  }
  _status(t, status) { t.status = status; t.updatedAt = Date.now(); this._notify('thread/status/changed', { threadId: t.id, status }, false); }
  _curTurn(t) { return t.turns.find((u) => u.status === 'inProgress'); }
  _startTurn(t, input) {
    const turn = { id: nid('tu'), status: 'inProgress', startedAt: Date.now(), items: [] };
    t.turns.push(turn);
    this._status(t, { type: 'active', activeFlags: [] });
    this._notify('turn/started', { threadId: t.id, turn: { id: turn.id, status: 'inProgress', items: [] } });
    if (input) this._item(t, turn, { type: 'userMessage', id: nid('it'), content: input }, true);
    return turn;
  }
  _endTurn(t, turn, status = 'completed', error) {
    turn.status = status; turn.completedAt = Date.now(); if (error) turn.error = error;
    this._notify('turn/completed', { threadId: t.id, turn: { id: turn.id, status, error } });
    this._status(t, status === 'failed' ? { type: 'systemError' } : { type: 'idle' });
    this.runners.delete(t.id);
    // As in opencode, queued prompts wait out the work and then go one at a time; an interrupted run leaves them waiting.
    if (status === 'completed' && t.inbox?.length) setTimeout(() => this._nextPrompt(t), 500 / Math.max(this.speed, 0.2));
  }
  // The session's undelivered prompts (opencode2 inbox), for every dashboard.
  _inbox(t) { this._notify('thread/inbox/updated', { threadId: t.id, inbox: (t.inbox || []).map((p) => ({ ...p })) }, false); }
  _takePrompt(t, p) {
    t.inbox = t.inbox.filter((x) => x !== p);
    this._inbox(t);
    return [{ type: 'text', text: p.text }];
  }
  // A session at rest runs its next waiting prompt: steered ones first, then the head of the queue.
  _nextPrompt(t) {
    if (this._curTurn(t) || t.archived) return;
    const p = t.inbox?.find((x) => x.delivery === 'steer') || t.inbox?.[0];
    if (!p) return;
    const input = this._takePrompt(t, p);
    const turn = this._startTurn(t, input);
    this._genericScript(t, turn, p.text);
  }
  _item(t, turn, item, done = false) {
    const it = { ...item, status: done ? item.status ?? 'completed' : 'inProgress' };
    const i = turn.items.findIndex((x) => x.id === it.id);
    if (i >= 0) turn.items[i] = it; else turn.items.push(it);
    t.updatedAt = Date.now();
    this._notify(done ? 'item/completed' : 'item/started', { threadId: t.id, turnId: turn.id, item: it });
    return it;
  }
  _startItem(t, turn, item) { return this._item(t, turn, { ...item, status: 'inProgress' }); }
  _doneItem(t, turn, item, patch = {}) { return this._item(t, turn, { ...item, status: 'completed', ...patch }, true); }
  async _stream(r, t, turn, text) {
    const it = this._startItem(t, turn, { type: 'agentMessage', id: nid('it'), text: '' });
    let acc = '';
    const chunks = text.match(/[\s\S]{1,5}/g) || [];
    for (const c of chunks) {
      if (r.cancel) return;
      await this._tick(55); acc += c;
      const cur = turn.items.find((x) => x.id === it.id); if (cur) cur.text = acc;
      this._notify('item/agentMessage/delta', { threadId: t.id, turnId: turn.id, itemId: it.id, delta: c });
    }
    this._doneItem(t, turn, { ...it, text: acc });
  }
  _todo(t, turn, items, done, set) { const it = { type: 'dynamicToolCall', id: nid('it'), tool: 'todowrite', arguments: plan(items, done, set), contentItems: [], success: true }; this._startItem(t, turn, it); this._doneItem(t, turn, { ...it, contentItems: [{ type: 'inputText', text: 'ok' }] }); }
  _tasks(t) { this._notify('thread/agents/updated', { threadId: t.id, agents: t.tasks }); }
  // A staged revert, as the backend reports it: the message it starts at and how many of the user's messages it took.
  _revertView(t) { return t.revert ? { ...t.revert, count: t.reverted.reduce((n, u) => n + u.items.filter((i) => i.type === 'userMessage').length, 0) } : null; }
  // The next message commits a staged revert: what it took back is gone.
  _commitRevert(t) { if (!t.revert) return; t.revert = null; t.reverted = []; this._notify('thread/revert/updated', { threadId: t.id, revert: null }); }
  _run(t, steps) {
    const prev = this.runners.get(t.id); if (prev) prev.cancel = true;
    const r = { cancel: false };
    this.runners.set(t.id, r);
    (async () => {
      for (const s of steps) {
        if (r.cancel) return;
        await this._tick(s[0]);
        if (r.cancel) return;
        // Steered prompts reach the run between its steps.
        for (let p; (p = t.inbox?.find((x) => x.delivery === 'steer'));) {
          const turn = this._curTurn(t);
          if (!turn) break;
          this._item(t, turn, { type: 'userMessage', id: p.id, content: this._takePrompt(t, p) }, true);
          await this._stream(r, t, turn, `방향 수정 반영합니다: “${p.text.slice(0, 40)}”. 남은 작업에 적용할게요.`);
          await this._tick(600);
        }
        await s[1](r);
      }
    })();
    return r;
  }
  _approval(t, turn, method, params) {
    return new Promise((res) => this._serverRequest(method, { threadId: t.id, turnId: turn.id, ...params }, res));
  }

  seedRequests() {
    const ci = this.threads.get('th_ci'), copy = this.threads.get('th_copy');
    const ciTurn = ci.turns[0], copyTurn = copy.turns[0];
    const pushItem = { type: 'commandExecution', id: nid('it'), command: 'git push --force-with-lease origin chore/ci-cleanup', cwd: '/Users/me/work/infra', status: 'inProgress', aggregatedOutput: '' };
    ciTurn.items.push(pushItem);
    this._serverRequest('item/commandExecution/requestApproval', { threadId: ci.id, turnId: ciTurn.id, itemId: pushItem.id, command: pushItem.command, cwd: pushItem.cwd, reason: '리베이스로 정리한 커밋을 원격 브랜치에 덮어씁니다. 원격에 다른 사람의 커밋이 있으면 거부됩니다.' }, (res) => {
      const d = res.decision;
      this._run(ci, d === 'accept' || d === 'acceptForSession' ? [
        [500, () => this._startItem(ci, ciTurn, pushItem)],
        [1800, () => this._doneItem(ci, ciTurn, pushItem, { exitCode: 0, durationMs: 2100, aggregatedOutput: 'Enumerating objects: 9, done.\nWriting objects: 100% (5/5), 1.02 KiB | 1.02 MiB/s, done.\nTo github.com:me/infra.git\n + 3f9a1c2...8be04d1 chore/ci-cleanup -> chore/ci-cleanup (forced update)' })],
        [600, () => this._todo(ci, ciTurn, CI_PLAN, 4)],
        [700, (r) => this._stream(r, ci, ciTurn, '`chore/ci-cleanup`에 푸시했습니다. CI는 **bun 한 잡**으로 합쳐졌고 평균 실행 시간이 4분 → 1분 40초로 줄 것으로 보입니다.')],
        [800, () => this._endTurn(ci, ciTurn)],
      ] : d === 'cancel' ? [[300, () => this._endTurn(ci, ciTurn, 'interrupted')]] : [
        [400, () => this._doneItem(ci, ciTurn, pushItem, { status: 'declined', aggregatedOutput: '' })],
        [600, () => this._todo(ci, ciTurn, CI_PLAN, 3, { '브랜치에 푸시': 'cancelled' })],
        [600, (r) => this._stream(r, ci, ciTurn, '강제 푸시는 건너뛰었습니다. 로컬 브랜치에 커밋이 정리되어 있으니 직접 확인 후 푸시해 주세요.')],
        [700, () => this._endTurn(ci, ciTurn)],
      ]);
    });
    const askItem = { type: 'dynamicToolCall', id: nid('it'), tool: 'question', arguments: {}, status: 'inProgress', contentItems: null, success: null };
    copyTurn.items.push(askItem);
    const questions = [
      { id: 'tone', header: '톤', question: '온보딩 카피의 톤을 어떻게 할까요?', multiSelect: false, options: [
        { label: '친근한 존댓말', description: '“시작해 볼까요?” 처럼 가볍고 부드럽게' },
        { label: '표준 존댓말', description: '“시작해 보세요” 처럼 무난하게' },
        { label: '간결한 명사형', description: '“시작하기” 처럼 짧게' } ] },
      { id: 'scope', header: '범위', question: '이번에 카피를 바꿀 화면을 모두 골라 주세요.', multiSelect: true, options: [
        { label: '환영', description: '첫 화면 제목·부제' }, { label: '권한 요청', description: '알림·위치 권한 안내' }, { label: '프로필 설정', description: '입력 필드 라벨·도움말' }, { label: '완료', description: '마지막 CTA' } ] },
    ];
    this._serverRequest('item/tool/requestUserInput', { threadId: copy.id, turnId: copyTurn.id, itemId: askItem.id, waitForAnswer: true, timeoutMs: 8 * M, questions }, (res) => {
      const pairs = questions.map((q) => ({ question: q.question, answers: res.answers?.[q.id]?.answers || [] })).filter((p) => p.answers.length);
      this._doneItem(copy, copyTurn, pairs.length ? { type: 'questionAnswer', id: askItem.id, pairs, comment: res.comment }
        : { ...askItem, contentItems: [{ type: 'inputText', text: '답 없음' }], success: true });
      if (res.timedOut) { this._run(copy, [[400, (r) => this._stream(r, copy, copyTurn, '답이 없어 **표준 존댓말**로 전체 화면을 수정하겠습니다.')], [600, () => this._endTurn(copy, copyTurn)]]); return; }
      const tone = res.answers?.tone?.answers?.[0] ?? '표준 존댓말';
      const scope = res.answers?.scope?.answers ?? [];
      const items = scope.length ? scope.map((s) => `${s} 화면 수정`) : ['전체 화면 수정'];
      this._run(copy, [
        [500, () => this._todo(copy, copyTurn, items, 0)],
        [900, (r) => this._stream(r, copy, copyTurn, `**${tone}** 톤으로 ${scope.length ? scope.join(', ') : '전체'} 화면을 고칩니다.${res.comment ? `\n\n메모 반영: “${res.comment}”` : ''}`)],
        [900, () => { const it = fc('src/onboarding/copy.ko.json', DIFF_COPY); this._startItem(copy, copyTurn, it); this._notify('turn/diff/updated', { threadId: copy.id, turnId: copyTurn.id, diff: DIFF_COPY }); }],
        [900, () => { const it = copyTurn.items.at(-1); this._doneItem(copy, copyTurn, it); }],
        ...scope.map((s, k) => [500, () => this._todo(copy, copyTurn, items, k + 1)]),
        [700, () => this._endTurn(copy, copyTurn)],
      ]);
    });
  }

  _payScript(t) {
    const turn = this._curTurn(t); if (!turn) return;
    const task = (id, patch) => { t.tasks = t.tasks.map((x) => (x.task_id === id ? { ...x, ...patch } : x)); this._tasks(t); };
    const test = cmd('bun test src/payments', PAY, '', 0); const long = longTestOutput();
    const fStripe = fc('src/payments/stripe.ts', DIFF_STRIPE, 'add'); const fSvc = fc('src/payments/service.ts', DIFF_SERVICE);
    const rmLegacy = { type: 'fileChange', id: nid('it'), changes: [{ path: 'src/payments/stripe-legacy.ts', kind: 'delete', diff: '--- a/src/payments/stripe-legacy.ts\n+++ /dev/null\n@@ -1,4 +0,0 @@\n-// deprecated: use StripeAdapter\n-import { PaymentService } from \'./service\'\n-export const chargeLegacy = (b: unknown) => PaymentService.call(\'stripe\', b)\n-export default chargeLegacy' }] };
    let diff = DIFF_IFACE + '\n' + DIFF_TOSS;
    const pushDiff = (d) => { diff += '\n' + d; this._notify('turn/diff/updated', { threadId: t.id, turnId: turn.id, diff }); this._usage(t, 4200); };
    this._run(t, [
      [1200, () => { this._tasks(t); pushDiff(''); }],
      [1800, () => this._item(t, turn, think('서브에이전트 결과: idempotencyKey는 요청 옵션으로 전달.', 'manual capture로 authorize/capture를 분리하면 Toss와 의미가 맞는다.'), true)],
      [1400, () => this._startItem(t, turn, fStripe)],
      [2200, () => { this._doneItem(t, turn, fStripe); pushDiff(DIFF_STRIPE); }],
      [1200, () => { task('bg_7f2a', { live_progress: undefined, cost_usd: 0.0526, final_response: 'stripe.* 호출은 3곳, 모두 v14 API. charges.create는 subscriptions/renew.ts 한 곳뿐.', run_stats: { tool_calls: 19, tokens: 44100, duration_ms: 260000 } }); this._doneItem(t, turn, agentResult('explore', 'Stripe SDK 사용처 탐색')); }],
      [1000, () => this._todo(t, turn, PAY_PLAN, 6)],
      [1600, () => task('bg_7f2c', { estimated_usd: 0.188, live_progress: { activity: '부분 capture 처리 방식 검토', started_at: Date.now() - 150000, current_tool: 'think' }, run_stats: { tool_calls: 6, tokens: 72500, cached_tokens: 60000 } })],
      [1400, () => this._startItem(t, turn, fSvc)],
      [2400, () => { this._doneItem(t, turn, fSvc); pushDiff(DIFF_SERVICE); }],
      [1200, async () => {
        const r = await this._approval(t, turn, 'item/fileChange/requestApproval', { itemId: rmLegacy.id, reason: '더 이상 쓰지 않는 레거시 Stripe 래퍼를 삭제합니다. subscriptions/renew.ts는 StripeAdapter로 옮겼습니다.', changes: rmLegacy.changes });
        if (r.decision === 'accept' || r.decision === 'acceptForSession') { this._doneItem(t, turn, rmLegacy); pushDiff(rmLegacy.changes[0].diff); }
        else this._doneItem(t, turn, { ...rmLegacy, status: 'declined' });
      }],
      [1000, () => this._todo(t, turn, PAY_PLAN, 7)],
      [1200, () => { task('bg_7f2c', { live_progress: undefined, estimated_usd: 0.2392, final_response: '경계는 적절합니다. 부분 capture는 Stripe 전용이므로 `capture(amount?)`를 선택 인자로 두고 Toss에서는 전체 금액만 허용하세요.', run_stats: { tool_calls: 8, tokens: 92000, cached_tokens: 78000, duration_ms: 310000 } }); this._doneItem(t, turn, agentResult('general', '어댑터 경계 설계 리뷰', 'th_review')); }],
      [1400, () => this._todo(t, turn, PAY_PLAN2, 7)],
      [1500, () => this._startItem(t, turn, test)],
      [3000, () => this._doneItem(t, turn, test, { exitCode: 0, durationMs: 2410, aggregatedOutput: long })],
      [900, () => this._todo(t, turn, PAY_PLAN2, 8)],
      [1400, () => this._todo(t, turn, PAY_PLAN2, 9)],
      [1400, () => this._todo(t, turn, PAY_PLAN2, 10)],
      [900, (r) => this._stream(r, t, turn, '리팩터링을 마쳤습니다.\n\n- `PaymentAdapter` + Toss/Stripe 구현\n- `PaymentService`는 어댑터 주입 방식으로 교체\n- 테스트 **624개 통과**, 커버리지 58% → 91%\n\n레거시 래퍼 삭제 여부는 승인 결과대로 반영했습니다.')],
      [1000, () => this._endTurn(t, turn)],
    ]);
  }
  _reviewScript(t) {
    const turn = this._curTurn(t); if (!turn) return;
    this._run(t, [
      [2000, () => this._item(t, turn, dyn('read', { path: 'src/payments/toss.ts' }, '14 lines'), true)],
      [2400, () => this._item(t, turn, think('Toss는 부분 capture가 없다.', 'capture(amount?)를 선택 인자로 두는 편이 인터페이스를 덜 오염시킨다.'), true)],
      [2600, (r) => this._stream(r, t, turn, '경계는 적절합니다. 부분 capture는 Stripe 전용이므로 `capture(amount?)`를 선택 인자로 두고 Toss에서는 전체 금액만 허용하세요.')],
      [800, () => this._endTurn(t, turn)],
    ]);
  }
  // A message mentioning 백그라운드 moves a command to the background: the turn ends while the session keeps working.
  _bgScript(t, turn) {
    const c = { id: nid('sh'), command: 'bun run build && bun test --timeout 600000', cwd: t.cwd, startedAt: Date.now() };
    const it = cmd(c.command, t.cwd, '', 0);
    const set = (list) => { t.commands = list; this._notify('thread/commands/updated', { threadId: t.id, commands: list }, false); };
    this._run(t, [
      [700, () => this._startItem(t, turn, it)],
      [900, () => { set([c]); this._doneItem(t, turn, it, { aggregatedOutput: `Command moved to the background (shell ID: ${c.id}).` }); }],
      [700, (r) => this._stream(r, t, turn, '빌드와 테스트를 백그라운드로 돌렸습니다. 끝나면 결과를 확인하겠습니다.')],
      [500, () => { this._endTurn(t, turn); this._status(t, { type: 'active', activeFlags: [] }); }],
      [12000, () => set([])],
      [300, async (r) => { const u = this._startTurn(t); await this._stream(r, t, u, '빌드와 테스트가 모두 통과했습니다.'); this._endTurn(t, u); }],
    ]);
  }
  _genericScript(t, turn, text) {
    if (/백그라운드/.test(text)) return this._bgScript(t, turn);
    // "정책 차단" is refused as Claude's safety filter does it; "추론 과정" in it plays one no other model helps with.
    if (/정책 차단/.test(text)) {
      const reword = /추론 과정/.test(text), area = reword ? '추론 과정 출력' : '사이버 보안';
      const reason = reword ? 'This request asks for the model’s reasoning.' : 'This request triggered restrictions on violative cyber content and was blocked under Anthropic\'s Usage Policy. To learn more, see https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback.';
      const error = { message: `정책 차단 · ${area} · ${reason}`, policy: { area, reason, model: t.settings.model, retry: !reword } };
      this._run(t, [[900, () => this._item(t, turn, think('요청 파악'), true)], [900, () => { this._notify('error', { threadId: t.id, error, willRetry: false }); this._endTurn(t, turn, 'failed', error); }]]);
      return;
    }
    this._run(t, [
      [900, () => this._item(t, turn, think(`요청 파악: ${text.slice(0, 60)}`), true)],
      [1300, () => { const it = dyn('read', { path: 'README.md' }, '82 lines'); this._startItem(t, turn, it); setTimeout(() => this._doneItem(t, turn, it), 900 / Math.max(this.speed, 0.2)); }],
      [1800, (r) => this._stream(r, t, turn, `확인했습니다. 요청하신 “${text.slice(0, 50)}${text.length > 50 ? '…' : ''}” 작업을 진행했고, 변경은 없습니다. 이어서 할 일이 있으면 알려 주세요.`)],
      [700, () => this._endTurn(t, turn)],
    ]);
  }

  h = {
    initialize() { return { userAgent: 'omonitor-mock/0.1.0', serverInfo: { name: 'mock', version: '0.1.0' } }; },
    'thread/list'({ archived = false, cursor, limit = 50 }) {
      const all = [...this.threads.values()].filter((t) => !t.hidden && !!t.archived === !!archived).sort((a, b) => b.updatedAt - a.updatedAt);
      const start = cursor ? Number(cursor) : 0;
      const data = all.slice(start, start + limit).map((t) => this._pub(t));
      return { data, nextCursor: start + limit < all.length ? String(start + limit) : null };
    },
    'thread/loaded/list'() { return { data: [...this.threads.values()].filter((t) => t.loaded).map((t) => t.id) }; },
    'thread/read'({ threadId, includeTurns }) { return { thread: this._pub(this._th(threadId), includeTurns) }; },
    'thread/diff'({ threadId }) {
      const items = this._th(threadId).turns.at(-1)?.items || [];
      return { files: items.filter((i) => i.type === 'fileChange' && i.status === 'completed').flatMap((i) => i.changes) };
    },
    'thread/resume'({ threadId }) {
      const t = this._th(threadId);
      this.subs.add(threadId);
      t.loaded = true;
      setTimeout(() => {
        for (const req of this.pending.values()) if (req.params.threadId === threadId) this._emitReq(req);
        if (t.tasks) this._tasks(t);
        this._usage(t);
        if (!this.started.has(threadId)) { this.started.add(threadId); if (threadId === 'th_pay') this._payScript(t); if (threadId === 'th_review') this._reviewScript(t); }
      }, 300);
      return { thread: this._pub(t, true), model: t.settings.model, reasoningEffort: t.settings.effort };
    },
    'agent/list'() {
      return { data: [...this.bots.values()].map(({ id, name, icon, model, effort, permissionMode }) => ({ id, name, icon, model, effort, permissionMode })) };
    },
    'agent/get'({ botId }) {
      const bot = this.bots.get(botId);
      if (!bot) throw new Error('봇을 찾지 못했습니다');
      return { bot: { ...bot, ...(bot.proactive && { proactive: { ...bot.proactive } }) } };
    },
    'agent/draftRole'({ brief }) {
      if (!brief?.trim() || brief.length > 2000) throw new Error('봇에게 맡길 일을 1~2,000자로 입력하세요.');
      const focus = /크립토|암호화폐|코인|crypto/i.test(brief)
        ? '체인과 컨트랙트 주소를 먼저 확인하고, 유통량·언락 일정과 온체인 활동을 공식 문서 및 탐색기에서 대조하세요.'
        : '요청의 목표와 제약을 먼저 파악하고, 필요한 자료를 모아 서로 다른 근거로 결과를 검증하세요.';
      return { role: `## 역할\n${brief.trim()} 업무를 맡는 개인 비서입니다.\n\n## 작업 기준\n${focus}\n\n## 답변 형식\n핵심 결론부터 설명하고 근거와 출처, 불확실한 점과 다음 단계를 구분하세요.` };
    },
    'agent/create'({ name, icon, role, model, effort = '', proactive, memory = '', permissionMode: mode }) {
      const id = nid('bot');
      const bot = { id, name, icon, model, effort, permissionMode: permissionMode(mode) };
      const nextProactive = parseProactive(proactive, null, this.threads);
      this.bots.set(id, { ...bot, role, memory, revision: '1', ...(nextProactive && { proactive: nextProactive }) });
      this._notify('agent/changed', { botId: id }, false);
      return { bot };
    },
    'agent/update'({ botId, name, icon, model, effort = '', role, memory, revision, proactive, permissionMode: mode }) {
      const { bot } = this.h['agent/get'].call(this, { botId });
      if (bot.revision !== revision) throw new Error('봇 설정이 변경됐습니다. 다시 열어 확인하세요.');
      const next = { id: botId, name, icon, model, effort, permissionMode: permissionMode(mode === undefined ? bot.permissionMode : mode) };
      const nextProactive = proactive === undefined ? bot.proactive : parseProactive(proactive, botId, this.threads);
      this.bots.set(botId, {
        ...next, role, memory, revision: String(Number(revision) + 1),
        ...(nextProactive && { proactive: nextProactive }),
      });
      this._notify('agent/changed', { botId }, false);
      return { bot: next };
    },
    'agent/delete'({ botId }) {
      if (botId === 'default') throw new Error('기본 봇은 삭제할 수 없습니다');
      if ([...this.threads.values()].some((t) => t.botId === botId && (t.status.type === 'active' || [...this.pending.values()].some((r) => r.params.threadId === t.id)))) throw new Error('진행 중인 작업이나 요청이 있습니다');
      this.bots.delete(botId);
      for (const t of this.threads.values()) if (t.botId === botId) {
        t.hidden = true;
        this.subs.delete(t.id);
        this._notify('thread/deleted', { threadId: t.id }, false);
      }
      this._notify('agent/changed', { botId }, false);
      return {};
    },
    'agent/open'({ botId = 'default', threadId, create }) {
      const { bot } = this.h['agent/get'].call(this, { botId });
      const chats = [...this.threads.values()].filter((t) => t.botId === botId && !t.archived);
      const t = threadId ? chats.find((x) => x.id === threadId) : !create && chats.sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (!t && threadId) throw new Error('이 봇의 대화가 아닙니다');
      if (!t) return this.h['thread/start'].call(this, { cwd: `/Users/demo/.omonitor/agents/${botId}` }, bot);
      this.subs.add(t.id);
      return { thread: this._pub(t), model: t.settings.model, reasoningEffort: t.settings.effort };
    },
    'thread/start'({ cwd, model, effort }, bot) {
      const selected = bot?.model || model || 'claude-opus-5';
      const settings = { model: selected, effort: bot?.effort || effort || this.models.find((m) => m.id === selected)?.defaultReasoningEffort };
      const t = { id: nid('th'), name: null, personal: !!bot, botId: bot?.id, preview: '', cwd, archived: false, loaded: true, hidden: false, tasks: null, settings, turns: [], status: { type: 'idle' }, createdAt: Date.now(), updatedAt: Date.now() };
      this.threads.set(t.id, t); this.subs.add(t.id);
      this._notify('thread/started', { thread: this._pub(t) }, false);
      return { thread: this._pub(t), model: t.settings.model, reasoningEffort: t.settings.effort };
    },
    'thread/unsubscribe'({ threadId }) {
      this.subs.delete(threadId);
      for (const req of [...this.pending.values()]) if (req.params.threadId === threadId && req.method.includes('requestApproval')) this._resolve(req.id, { decision: 'decline' });
      return { status: 'unsubscribed' };
    },
    'thread/name/set'({ threadId, name }) { const t = this._th(threadId); t.name = name; this._notify('thread/name/updated', { threadId, threadName: name }, false); return {}; },
    // before: a user message; the copy ends just before it.
    'thread/fork'({ threadId, before }) {
      const s = this._th(threadId);
      const src = before ? cutAt(s.turns, before)[0] : s.turns;
      const t = { ...s, id: nid('th'), name: `${s.name ?? '세션'} (복제)`, createdAt: Date.now(), updatedAt: Date.now(), status: { type: 'idle' }, loaded: true, archived: false, tasks: null, revert: null, reverted: [], turns: src.map((u) => ({ ...u, status: u.status === 'inProgress' ? 'interrupted' : u.status, items: u.items.map((i) => ({ ...i, id: nid('it'), status: i.status === 'inProgress' ? 'completed' : i.status })) })) };
      this.threads.set(t.id, t); this.subs.add(t.id);
      this._notify('thread/started', { thread: this._pub(t) }, false);
      return { thread: this._pub(t, true) };
    },
    // Takes the conversation back to just before a user message until the next message commits it; moving the boundary
    // first puts back what the last revert took. The simulator changes no files.
    'thread/revert'({ threadId, messageId }) {
      const t = this._th(threadId);
      if (this._curTurn(t)) throw { code: -32600, message: '작업 중인 세션은 되돌릴 수 없습니다' };
      const all = t.revert ? [...t.turns, ...t.reverted] : t.turns;
      const [kept, rest] = cutAt(all, messageId);
      if (!rest.length) throw { code: -32602, message: '되돌릴 메시지를 찾지 못했습니다' };
      Object.assign(t, { turns: kept, reverted: rest, revert: { messageId, files: [] } });
      this._notify('thread/revert/updated', { threadId, revert: this._revertView(t) });
      return {};
    },
    'thread/revert/clear'({ threadId }) {
      const t = this._th(threadId);
      if (!t.revert) return {};
      Object.assign(t, { turns: [...t.turns, ...t.reverted], reverted: [], revert: null });
      this._notify('thread/revert/updated', { threadId, revert: null });
      return {};
    },
    'thread/archive'({ threadId }) { const t = this._th(threadId); t.archived = true; this.subs.delete(threadId); return {}; },
    'thread/unarchive'({ threadId }) { const t = this._th(threadId); t.archived = false; this._notify('thread/unarchived', { threadId }, false); return { thread: this._pub(t) }; },
    'thread/delete'({ threadId, botId }) {
      const t = this._th(threadId);
      if (t.botId !== botId) throw new Error('삭제할 대화의 봇을 다시 확인하세요');
      if (t.status.type === 'active' || t.commands?.length || t.tasks?.some((a) => a.state === 'running')
        || [...this.pending.values()].some((r) => r.params.threadId === threadId)
        || [...this.asides.values()].some((a) => a.threadId === threadId && a.status === 'running')) {
        throw new Error('작업이나 응답 대기가 끝난 뒤 대화를 삭제하세요');
      }
      this.threads.delete(threadId);
      this.subs.delete(threadId);
      for (const a of this.asides.values()) if (a.threadId === threadId) this.asides.delete(a.id);
      this._notify('thread/deleted', { threadId, botId }, false);
      return {};
    },
    'thread/compact/start'({ threadId }) {
      const t = this._th(threadId);
      const turn = this._curTurn(t) || t.turns.at(-1); if (!turn) throw { code: -32602, message: '압축할 기록이 없습니다' };
      const it = { type: 'contextCompaction', id: nid('it') };
      this._startItem(t, turn, it); setTimeout(() => this._doneItem(t, turn, it), 1600);
      return {};
    },
    'thread/settings/update'({ threadId, model, effort }) {
      const t = this._th(threadId), from = t.settings.model;
      if (model) t.settings = { model, effort: this.models.find((m) => m.id === model)?.defaultReasoningEffort };
      if (effort) t.settings.effort = effort;
      this._notify('thread/settings/updated', { threadId, threadSettings: t.settings }, false);
      if (model && model !== from && t.turns.length) {
        const item = { type: 'modelChange', id: nid('it'), status: 'completed', from, to: model }, turn = this._curTurn(t);
        if (turn) this._item(t, turn, item, true);
        else { t.turns.at(-1).items.push(item); this._notify('thread/model/changed', { threadId, item }); }
      }
      return {};
    },
    'model/list'() { return { data: this.catalogReady ? this.models : [], nextCursor: null }; },
    'agent/message'({ threadId, parentThreadId, text }) {
      const parent = this._th(parentThreadId);
      if (!parent.tasks.some((task) => task.child_session_id === threadId)) throw new Error('이 세션의 서브에이전트가 아닙니다');
      if (typeof text !== 'string' || !text.trim()) throw new Error('보낼 메시지를 입력하세요');
      const t = this._th(threadId), turn = this._curTurn(t), input = txt(text.trim());
      return turn ? this.h['turn/steer'].call(this, { threadId, expectedTurnId: turn.id, input }) : this.h['turn/start'].call(this, { threadId, input });
    },
    'turn/start'({ threadId, input }) {
      const t = this._th(threadId);
      if (this._curTurn(t)) throw { code: -32600, message: '이미 진행 중인 턴이 있습니다' };
      this._commitRevert(t);
      if (!t.name) { t.name = input[0].text.slice(0, 24); this._notify('thread/name/updated', { threadId, threadName: t.name }, false); }
      t.preview = input[0].text;
      const turn = this._startTurn(t, input);
      this._genericScript(t, turn, input[0].text);
      return { turn: { id: turn.id, status: 'inProgress', items: [] } };
    },
    // A prompt sent while the session works waits in its inbox: steered ones until the next step, queued ones until the
    // work is done.
    'turn/steer'({ threadId, expectedTurnId, input, delivery }) {
      const t = this._th(threadId); const turn = this._curTurn(t);
      if (!turn || turn.id !== expectedTurnId) throw { code: -32600, message: '진행 중인 턴이 바뀌었습니다. 다시 시도하세요' };
      if (!this.runners.get(threadId)) {
        this._item(t, turn, { type: 'userMessage', id: nid('it'), content: input }, true);
        this._genericScript(t, turn, input[0].text);
        return { turnId: turn.id };
      }
      t.inbox = [...(t.inbox || []), { id: nid('in'), text: input[0].text, delivery: delivery === 'queue' ? 'queue' : 'steer' }];
      this._inbox(t);
      return { turnId: turn.id };
    },
    // Steering a waiting prompt wakes a session at rest.
    'thread/inbox/update'({ threadId, inboxId, delivery }) {
      const t = this._th(threadId), p = t.inbox?.find((x) => x.id === inboxId);
      if (!p) throw { code: -32600, message: '이미 전달됐거나 취소된 메시지입니다' };
      t.inbox = t.inbox.map((x) => (x === p ? { ...x, delivery } : x));
      this._inbox(t);
      if (delivery === 'steer') setTimeout(() => this._nextPrompt(t), 300);
      return {};
    },
    'thread/inbox/cancel'({ threadId, inboxId }) {
      const t = this._th(threadId), p = t.inbox?.find((x) => x.id === inboxId);
      if (p) { t.inbox = t.inbox.filter((x) => x !== p); this._inbox(t); }
      return { cancelled: !!p };
    },
    // Side questions (/btw) as the backend keeps them: "실패" in the question fails it, "길게" gets a long answer.
    'thread/aside/list'() { return { data: [...this.asides.values()].map((a) => ({ ...a })) }; },
    'thread/aside/start'({ threadId, question }) {
      const t = this._th(threadId);
      if (typeof question !== 'string' || !question.trim()) throw { code: -32602, message: '물어볼 내용을 입력하세요' };
      const a = { id: nid('as'), threadId, question: question.trim(), status: 'running', answer: '', error: '', cost: null, createdAt: Date.now(), doneAt: null };
      this.asides.set(a.id, a);
      this._notify('thread/aside/updated', { threadId, aside: { ...a } }, false);
      this._tick(2600).then(() => {
        if (this.asides.get(a.id) !== a) return;
        const long = /길게/.test(a.question) ? `\n\n${Array.from({ length: 14 }, (_, k) => `${k + 1}. \`step-${k + 1}\` 단계에서 확인한 내용을 한 줄로 정리했습니다.`).join('\n')}` : '';
        Object.assign(a, /실패/.test(a.question)
          ? { status: 'failed', error: 'opencode가 요청을 거절했습니다: 시뮬레이터가 일부러 실패시킨 질문입니다' }
          : { status: 'done', answer: `**${t.name || '이 세션'}** 기준으로 답하면, 지금까지 \`README.md\`를 읽었고 아직 파일은 바꾸지 않았습니다.\n\n- 진행 중인 작업은 그대로 계속됩니다\n- 이 답은 대화 기록에 남지 않습니다${long}`, cost: 0.0042 },
          { doneAt: Date.now() });
        this._notify('thread/aside/updated', { threadId, aside: { ...a } }, false);
      });
      return { aside: { ...a } };
    },
    'thread/aside/dismiss'({ asideId }) {
      const a = this.asides.get(asideId);
      if (a) { this.asides.delete(asideId); this._notify('thread/aside/removed', { threadId: a.threadId, asideId }, false); }
      return {};
    },
    'turn/interrupt'({ threadId, turnId }) {
      const t = this._th(threadId); const turn = t.turns.find((u) => u.id === turnId);
      const r = this.runners.get(threadId); if (r) r.cancel = true;
      for (const req of [...this.pending.values()]) if (req.params.threadId === threadId) this._resolve(req.id, { decision: 'cancel', silent: true });
      if (turn && turn.status === 'inProgress') {
        for (const it of turn.items) if (it.status === 'inProgress') this._doneItem(t, turn, { ...it, status: 'interrupted' });
        this._endTurn(t, turn, 'interrupted');
      }
      return {};
    },
  };
}
