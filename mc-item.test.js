import { expect, test } from 'bun:test';
import markdownit from 'markdown-it/browser';

// Load the same component script as support.js without booting the dashboard.
const source = await Bun.file(new URL('./McItem.dc.html', import.meta.url)).text();
const [, script] = source.match(/<script [^>]*data-dc-script[^>]*>([\s\S]*?)<\/script>/);
const render = new Function('DCLogic', 'markdownit', `${script}\nreturn mdToHtml;`)(class {}, markdownit);

function links(markdown, local = true) {
  const anchors = [];
  let text = '';
  new HTMLRewriter()
    .on('a', { element(el) { anchors.push([el.getAttribute('href'), el.getAttribute('data-open')]); } })
    .on('p', { text(chunk) { text += chunk.text; } })
    .transform(render(markdown, local));
  return { anchors, text };
}

test('explicit link destinations win over filenames in their labels', () => {
  const url = 'https://example.com/guide_(abc)';
  const file = 'src/app/(main)/[id].tsx#L44-L47';
  const md = `[\`server.ts\`](${url}) [**소스**](${file}) [코드](src/main/Directive.kt#L44)`;
  const text = 'server.ts 소스 코드';
  expect(links(md)).toEqual({ anchors: [[url, url], [null, file], [null, 'src/main/Directive.kt#L44']], text });
  expect(links(md, false)).toEqual({ anchors: [[url, null]], text });
  expect(links('[`server.ts`](src/server.ts:42)').anchors).toEqual([[null, 'src/server.ts:42']]);
  expect(links('1. **[Directive.kt:44-47](src/Directive.kt#L44)**').anchors).toEqual([[null, 'src/Directive.kt#L44']]);
});

test('automatic links leave Korean particles and sentence punctuation in the prose', () => {
  const md = '/Users/demo/테스트.ts를 확인하고 /tmp/demo.kt#L42에서 읽기. https://example.com/abc_(def).';
  const url = 'https://example.com/abc_(def)';
  expect(links(md)).toEqual({ text: md, anchors: [[null, '/Users/demo/테스트.ts'], [null, '/tmp/demo.kt#L42'], [url, url]] });
  expect(links('`server.ts#L2` `console.log` [문서](<src/새 파일.md>)').anchors)
    .toEqual([[null, 'server.ts#L2'], [null, 'src/새 파일.md']]);
  expect(links('/Users/demo/project에서 `/Users/demo/project에서`').anchors)
    .toEqual([[null, '/Users/demo/project'], [null, '/Users/demo/project에서']]);
});

test('formatted labels, nested emphasis, headings, tables and quotes retain their structure', () => {
  const md = ['## C#', '[**문서**](https://example.com) **중요한 *부분*입니다**', '',
    '1. 표', '   |키|값|', '   |--|--|', '   |a|b|', '2. 설명', '   > 인용'].join('\n');
  const fields = {};
  const rewriter = new HTMLRewriter();
  for (const selector of ['h2', 'a strong', 'strong em', 'li table td', 'li blockquote']) {
    rewriter.on(selector, { text(chunk) { fields[selector] = (fields[selector] || '') + chunk.text.trim(); } });
  }
  rewriter.transform(render(md, true));
  expect(fields).toEqual({ h2: 'C#', 'a strong': '문서', 'strong em': '부분', 'li table td': 'ab', 'li blockquote': '인용' });
});

test('untrusted markup is text and file URLs never become browser navigation', () => {
  const html = render('<script>bad()</script> [bad](javascript:alert(1)) ![x](data:text/html,abc)', true);
  expect(html).not.toMatch(/<(?:script|img|a)\b/);
  expect(links('[파일](file:///tmp/test.ts#L3)').anchors).toEqual([[null, 'file:///tmp/test.ts#L3']]);
  expect(links('[파일](file:///tmp/test.ts#L3)', false)).toEqual({ text: '파일', anchors: [] });
});

function blocks(markdown) {
  const code = [];
  let buttons = 0;
  let after = '';
  new HTMLRewriter()
    .on('button', { element() { buttons++; } })
    .on('pre code', {
      element() { code.push(''); },
      text(chunk) { code[code.length - 1] += chunk.text; },
    })
    .on('strong', { text(chunk) { after += chunk.text; } })
    .transform(render(markdown, true));
  return { buttons, code, after };
}

test('each fenced block has a copy action and keeps only its source in the code body', () => {
  const md = ['`inline`', '```ts title="demo.ts"', '', '\tconst x = 1;  ', '', '```',
    '```', 'echo hello', '```', '**done**'].join('\n');
  expect(blocks(md)).toEqual({ buttons: 2, code: ['\n\tconst x = 1;  \n', 'echo hello'], after: 'done' });
});

test('list and quote fences keep relative indentation and embedded markdown literal', () => {
  const md = ['1. example', '   ````md', '   ```js', '     run();', '   ```', '   ````',
    '2. ~~~sh', '   - not a list', '   ~~~', '', '> ```', '> ok', '> ```', '**next**'].join('\n');
  expect(blocks(md)).toEqual({ buttons: 3, code: ['```js\n  run();\n```', '- not a list', 'ok'], after: 'next' });
});
