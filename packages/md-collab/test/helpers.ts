import { afterAll, beforeAll, expect } from 'vitest';
import { useBrowser } from '../../../test/browser-fixture.js';
import type { BrowserSession } from '../../../src/browser.js';
import { execFile } from 'node:child_process';
import { cp, mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { renderView, type SiteView } from 'md-render';
import { anchorsAt } from '../src/anchors.js';
import { parseQuestionList, questionThreads } from '../src/import.js';
import { serve, type Session } from '../src/server.js';
import { FileStore } from '../src/store.js';
import type { Thread } from '../src/thread.js';
import { snapshotsOf } from '../src/versions.js';

export const run = promisify(execFile);
export const collabCli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

export const spec = `# Storage

<a id="limits"></a>

## Limits

The write group is 4 MiB.

Identifiers may be long.
`;
export const decisions = `# Decisions

## Storage choices

<a id="decision-fixed-group"></a>

### Decision: Fixed write group

**Choice:** Keep the write group at 4 MiB ([limits](storage.md#limits)).

**Authority:** Q12 = 1 in the operator decision log, 2026-10-12.

**Reason:** One size is simpler.

**Rejected alternatives:** A setting.

<a id="decision-redo"></a>

### Decision: Separate redo call

**Choice:** Two calls.

**Authority:** Lead decision, 2026-10-14. The operator delegated Q152: "decide for me".

**Reason:** Easier to test.

**Rejected alternatives:** One call.
`;
export const moreDecisions = `# More decisions

<a id="decision-redo"></a>

### Decision: Redo in one place

**Choice:** One place.

**Authority:** Lead decision, 2026-10-15.
`;
export const long = '# Long\n\nFirst line\nsecond line\nthird line.\n\nNext paragraph.\n';
export const questionList = `# Questions

## Limits

### 1\\. How long may an identifier be?
\`FACT\` The spec says identifiers may be long ([storage.md:9](docs/storage.md)). \`FACT\` The settled group size is 4 MiB ([decisions.md:9-11](docs/decisions.md)).\\
Until this is answered, keys cannot be built.

1. **Cap at 256 bytes (recommended).**
2. No cap.

**Answer like so:**
\`\`\`text
 1. 1
\`\`\`
`;

export const sizeDecision = `# Decisions

<a id="decision-size"></a>

### Decision: Fixed size

**Choice:** Keep the size.

**Authority:** Lead decision, 2026-10-12.
`;

// The question list with a citation inside an option, as the import and the page see it.
export const citingList = questionList.replace('2. No cap.', '2. No cap, as [storage.md:7](docs/storage.md) allows.');

export interface CollabFixture {
  root: string;
  docs: string;
  view: SiteView;
  question: () => Thread;
  known: () => ReturnType<typeof snapshotsOf>;
  textOf: (file: string, id: string) => string | undefined;
  imported: () => Thread[];
  agentComment: (id: string) => Thread;
  groupBlock: () => string;
}

export function useCollabFixture(): CollabFixture {
  const ctx = {} as CollabFixture;
  beforeAll(async () => {
    ctx.root = await realpath(await mkdtemp(path.join(tmpdir(), 'md-collab-')));
    ctx.docs = path.join(ctx.root, 'repo');
    await mkdir(path.join(ctx.docs, 'docs'), { recursive: true });
    await writeFile(path.join(ctx.docs, 'docs/storage.md'), spec);
    await writeFile(path.join(ctx.docs, 'docs/decisions.md'), decisions);
    await writeFile(path.join(ctx.docs, 'docs/more-decisions.md'), moreDecisions);
    await writeFile(path.join(ctx.docs, 'docs/long.md'), long);
    for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'docs']]) {
      await run('git', ['-C', ctx.docs, ...args]);
    }
    ctx.view = (await renderView(path.join(ctx.docs, 'docs'), { mermaid: false })).view;
  });
  afterAll(async () => { if (ctx.root) await rm(ctx.root, { recursive: true, force: true }); });
  ctx.question = (): Thread => ({
    id: 'q01-identifier-length', kind: 'question', title: 'How long may an identifier be?', decides: 'operator', number: 1, topic: 'Limits',
    anchors: anchorsAt(ctx.view, 'docs/storage.md', [9, 9], 'main'),
    context: '`FACT` The spec says identifiers may be long.',
    options: [{ n: 1, text: '**Cap at 256 bytes (recommended).**', recommended: true }, { n: 2, text: 'No cap.', recommended: false }],
    entries: [{ at: '2026-10-22T13:09:00Z', actor: 'agent:claude-code/memory', kind: 'raised', note: '' }],
  });
  ctx.known = () => snapshotsOf(ctx.view, ctx.view.documents.map(document => document.path));
  ctx.textOf = (file: string, id: string) => ctx.view.documents.find(document => document.path === file)!.blocks.find(block => block.id === id)?.text;
  ctx.imported = () => questionThreads(parseQuestionList(citingList, path.join(ctx.docs, 'questions.md')), { view: ctx.view, corpusRoot: ctx.docs, actor: 'agent:test/1', at: '2026-10-24T00:00:00Z', settled: ['docs/decisions.md'], base: ctx.docs });
  ctx.agentComment = (id: string): Thread => ({
    id, kind: 'comment', title: 'Agent note', anchors: anchorsAt(ctx.view, 'docs/storage.md', [7, 7], 'main'), context: '', options: [],
    entries: [{ at: '2026-10-24T12:00:00Z', actor: 'agent:test/1', kind: 'comment', note: 'Agent note' }],
  });
  ctx.groupBlock = () => ctx.view.documents.find(document => document.path === 'docs/storage.md')!.blocks.find(block => block.text === 'The write group is 4 MiB.')!.id;
  return ctx;
}

export function assertTestBrowser(): void {
  // Registered before the browser fixture so it runs first. These tests start only a test-only
  // Chrome, never a desktop browser; the repository-wide fix is #31.
  beforeAll(() => {
    const browser = process.env.MD_RENDER_BROWSER ?? '';
    if (path.basename(browser) !== 'chrome-headless-shell') {
      throw new Error(`These tests do not start a desktop browser (${browser || 'the default Chrome or Brave'}): set MD_RENDER_BROWSER to a test-only Chrome such as chrome-headless-shell (#31)`);
    }
  });
}

export function useCollabBrowser() {
  assertTestBrowser();
  return useBrowser();
}

/** Reads a server-sent event stream until `text` arrives; fails when the stream ends first or after `ms`. */
export async function heard(reader: ReadableStreamDefaultReader<Uint8Array>, text: string, ms = 10_000): Promise<string> {
  let received = '';
  const decoder = new TextDecoder();
  const deadline = Date.now() + ms;
  while (!received.includes(text)) {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out waiting for ${text}; heard ${JSON.stringify(received)}`)), Math.max(0, deadline - Date.now())); });
    try {
      const { done, value } = await Promise.race([reader.read(), timeout]);
      if (done) throw new Error(`The event stream ended before ${text}; heard ${JSON.stringify(received)}`);
      received += decoder.decode(value, { stream: true });
    } finally { clearTimeout(timer); }
  }
  return received;
}

// Records script errors, unhandled rejections and posts on the page, and keeps the sidebar's event stream reachable.
export const pageScript = `window.pageErrors = [];
addEventListener('error', event => pageErrors.push(String(event.message)));
addEventListener('unhandledrejection', event => pageErrors.push('Unhandled rejection: ' + String(event.reason)));
window.posts = [];
const pageFetch = window.fetch;
// A test can hold posts back: set window.postGate to a promise, and posts wait for it.
window.fetch = async (url, init) => { if (init?.method === 'POST') { posts.push(String(url)); await window.postGate; } return pageFetch(url, init); };
const PageEvents = window.EventSource;
window.EventSource = class extends PageEvents { constructor(...args) { super(...args); window.sidebarEvents = this; } };`;

export const until = (page: BrowserSession, expression: string) => page.evaluate(`new Promise((resolve, reject) => { const start = performance.now(); (function check() { const value = ${expression}; if (value) resolve(value); else if (performance.now() - start > 5000) reject(new Error('Timed out: ' + ${JSON.stringify(expression)})); else setTimeout(check, 50); })(); })`);

/** Serves a copy of the documents, with a store holding one question, and connects a page to its events. */
export async function connected(ctx: CollabFixture, name: string, work: (copy: string, store: FileStore, reader: ReadableStreamDefaultReader<Uint8Array>, session: Session) => Promise<void>, prepare?: (copy: string) => Promise<void>): Promise<void> {
  const copy = path.join(ctx.root, 'repo-' + name);
  await cp(ctx.docs, copy, { recursive: true });
  await prepare?.(copy);
  const store = new FileStore(path.join(ctx.root, 'store-' + name));
  await store.createCollection({ name: 'spec', title: 'Changes', settled: [] });
  await store.create('spec', ctx.question(), ctx.known());
  const session = await serve({ documents: path.join(copy, 'docs'), store: store.root, collection: 'spec', person: 'person:operator', mermaid: false });
  try {
    const reader = (await fetch(session.url + 'api/events')).body!.getReader();
    await heard(reader, ': connected');
    await work(copy, store, reader, session);
    await reader.cancel();
  } finally { await session.close(); }
}

/** Serves a store holding the imported question and opens the page in the test browser. */
export async function sidebar(
  ctx: CollabFixture,
  withBrowser: ReturnType<typeof useBrowser>,
  name: string,
  work: (page: BrowserSession, store: FileStore, session: Session) => Promise<void>,
  documents = path.join(ctx.docs, 'docs'),
): Promise<void> {
  const storeRoot = path.join(ctx.root, name);
  const store = new FileStore(storeRoot);
  await store.createCollection({ name: 'spec', title: 'Spec review', settled: ['docs/decisions.md'] });
  await store.createAll('spec', ctx.imported(), ctx.known());
  const session = await serve({ documents, store: storeRoot, collection: 'spec', person: 'person:operator', mermaid: false });
  try {
    await withBrowser(async page => {
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: pageScript });
      // A desktop window, where the sidebar stays open beside the documents.
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await page.navigate(session.url);
      await until(page, `document.getElementById('ov-v-hn')?.textContent === '3'`);
      await work(page, store, session);
      expect(await page.evaluate(`window.pageErrors`)).toEqual([]);
    });
  } finally { await session.close(); }
}
