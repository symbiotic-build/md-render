import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { chmod, cp, mkdir, readdir, readFile, rename, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseQuestionList, questionThreads } from '../src/import.js';
import { serve } from '../src/server.js';
import { FileStore } from '../src/store.js';
import { assertTestBrowser, collabCli, connected, heard, questionList, sizeDecision, spec, useCollabFixture } from './helpers.js';

assertTestBrowser();
const fx = useCollabFixture();
const known = () => fx.known();
const agentComment = (id: string) => fx.agentComment(id);
const groupBlock = () => fx.groupBlock();

it('serves the page only under its own host and accepts writes only from its own origin', async () => {
  const storeRoot = path.join(fx.root, 'store-b');
  const store = new FileStore(storeRoot);
  await store.createCollection({ name: 'spec', title: 'Spec review', settled: ['docs/decisions.md'] });
  const [thread] = questionThreads(parseQuestionList(questionList, path.join(fx.docs, 'questions.md')), { view: fx.view, corpusRoot: fx.docs, actor: 'agent:test/1', at: '2026-10-24T00:00:00Z', settled: ['docs/decisions.md'], base: fx.docs });
  const created = await store.create('spec', thread!, known());
  const session = await serve({ documents: path.join(fx.docs, 'docs'), store: storeRoot, collection: 'spec', person: 'person:operator', mermaid: false });
  try {
    const origin = new URL(session.url).origin;
    const rebound = await new Promise<number>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: new URL(origin).port, path: '/', headers: { host: 'evil.example' } }, response => { response.resume(); resolve(response.statusCode!); }).on('error', reject);
    });
    expect(rebound).toBe(403);
    expect((await fetch(`http://localhost:${new URL(origin).port}/`)).status).toBe(200);
    const page = await fetch(session.url);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("connect-src 'self'");
    const headers = { 'content-type': 'application/json' };
    const state = await (await fetch(origin + '/api/state', { headers })).json();
    expect(state.threads[0]).toMatchObject({ id: created.thread.id, status: 'open', number: 1, anchors: [{ role: 'main', state: 'same' }, { role: 'also', state: 'same' }, { role: 'also', state: 'same' }] });
    expect(state.settled.map((decision: { id: string; decidedBy: string[] }) => [decision.id, decision.decidedBy])).toEqual([['docs/decisions.md#decision-fixed-group', ['operator']], ['docs/decisions.md#decision-redo', ['lead']]]);
    const answer = JSON.stringify({ kind: 'answer', choice: 1, note: 'Yes.', version: created.version });
    expect((await fetch(origin + `/api/threads/${created.thread.id}/entries`, { method: 'POST', headers: { ...headers, origin: 'https://evil.example' }, body: answer })).status).toBe(403);
    const saved = await fetch(origin + `/api/threads/${created.thread.id}/entries`, { method: 'POST', headers: { ...headers, origin }, body: answer });
    expect(saved.status).toBe(200);
    expect((await fetch(origin + `/api/threads/${created.thread.id}/entries`, { method: 'POST', headers: { ...headers, origin }, body: answer })).status).toBe(409);
    const file = await readFile(path.join(storeRoot, 'spec/threads', `${created.thread.id}.md`), 'utf8');
    expect(file).toMatch(/### \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ person:operator answer\n\nChoice: 1\n\nYes\./);
    // An open page hears about a change an agent writes straight to the store.
    const events = await fetch(origin + '/api/events');
    const reader = events.body!.getReader();
    await heard(reader, ': connected');
    await store.append('spec', created.thread.id, { at: '2026-10-24T12:00:00Z', actor: 'agent:test/1', kind: 'comment', note: 'Seen?' });
    await heard(reader, 'event: changed');
    await reader.cancel();
    const comment = await fetch(origin + '/api/comments', { method: 'POST', headers: { ...headers, origin }, body: JSON.stringify({ generation: state.generation, note: 'Is 4 MiB measured?', path: 'docs/storage.md', blocks: [groupBlock()] }) });
    expect(comment.status).toBe(200);
    const after = await (await fetch(origin + '/api/state', { headers })).json();
    expect(after.threads.map((item: { kind: string; status: string }) => [item.kind, item.status])).toEqual([['comment', 'open'], ['question', 'answered']]);
  } finally { await session.close(); }
});

it('refuses a store inside the documents\' working tree', async () => {
  const inside = path.join(fx.docs, 'annotations');
  await new FileStore(inside).createCollection({ name: 'spec', title: 'Inside', settled: [] });
  await expect(serve({ documents: path.join(fx.docs, 'docs'), store: inside, collection: 'spec', person: 'person:operator', mermaid: false }))
    .rejects.toThrow(`The store ${inside} is inside the documents' working tree ${fx.docs}; keep annotations in a separate folder`);
});

// One change while a page is connected; the page hears of it within a few seconds, and the page or
// the state it then loads shows the change.
it.each([
  ['an edit to a document', 'reload', 'Identifiers are short.', (copy: string) => writeFile(path.join(copy, 'docs/storage.md'), spec.replace('Identifiers may be long.', 'Identifiers are short.'))],
  ['a new document', 'reload', 'A new chapter.', (copy: string) => writeFile(path.join(copy, 'docs/new.md'), '# New\n\nA new chapter.\n')],
  ["an agent's append to a thread", 'changed', 'Seen by the agent.', (_copy: string, store: FileStore) => store.append('spec', 'q01-identifier-length', { at: '2026-10-24T12:00:00Z', actor: 'agent:test/1', kind: 'comment', note: 'Seen by the agent.' })],
  ['a new thread file', 'changed', 'Agent note', (_copy: string, store: FileStore) => store.create('spec', agentComment('c-agent-note'), known())],
])('tells an open page about %s within a few seconds', async (name, event, text, change) => {
  await connected(fx, 'change-' + name.replace(/\W+/g, '-'), async (copy, store, reader, session) => {
    await change(copy, store);
    await heard(reader, `event: ${event}`, 5000);
    const shown = event === 'reload' ? await (await fetch(session.url)).text() : JSON.stringify(await (await fetch(session.url + 'api/state')).json());
    expect(shown.includes(text)).toBe(true);
  });
});

it('re-renders each time a document is replaced by rename, also when the replacement keeps the modification time and size', async () => {
  // Whole seconds, so a replacement can carry exactly the time of the file it replaces.
  const kept = new Date('2026-10-24T12:00:00Z'), later = new Date('2026-10-24T13:00:00Z');
  await connected(fx, 'rename', async (copy, _store, reader, session) => {
    const file = path.join(copy, 'docs/storage.md');
    // Every replacement has the original's size; the first and third keep the time of the file they replace.
    for (const [n, time] of [[1, kept], [2, later], [3, later]] as const) {
      await writeFile(file + '.new', spec.replace('Identifiers may be long.', `Identifiers are short ${n}.`));
      await utimes(file + '.new', time, time);
      await rename(file + '.new', file);
      await heard(reader, 'event: reload', 5000);
      expect((await (await fetch(session.url)).text()).includes(`Identifiers are short ${n}.`)).toBe(true);
    }
  }, copy => utimes(path.join(copy, 'docs/storage.md'), kept, kept));
});

it('refreshes a manifest chapter outside the selected non-Git fx.docs folder', async () => {
  const copy = path.join(fx.root, 'non-git-corpus');
  await cp(fileURLToPath(new URL('../../../test/fixtures/corpus', import.meta.url)), copy, { recursive: true });
  const store = new FileStore(path.join(fx.root, 'store-non-git-corpus'));
  await store.createCollection({ name: 'spec', title: 'Manifest', settled: [] });
  const session = await serve({ documents: path.join(copy, 'docs'), store: store.root, collection: 'spec', person: 'person:operator', mermaid: false });
  try {
    const reader = (await fetch(session.url + 'api/events')).body!.getReader();
    try {
      await heard(reader, ': connected');
      await writeFile(path.join(copy, 'chapters/start.md'), await readFile(path.join(copy, 'chapters/start.md'), 'utf8') + '\nThe sibling chapter changed.\n');
      await heard(reader, 'event: reload', 5000);
      expect(await (await fetch(session.url)).text()).toContain('The sibling chapter changed.');
    } finally { await reader.cancel(); }
  } finally { await session.close(); }
});

it('refuses a comment or a kept-open choice from a page of an older render, and saves a comment from the current page', async () => {
  await connected(fx, 'stale-comment', async (copy, store, reader, session) => {
    const state = async () => (await fetch(session.url + 'api/state')).json() as Promise<{ generation: string }>;
    const comment = (generation: string) => fetch(session.url + 'api/comments', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: new URL(session.url).origin },
      body: JSON.stringify({ generation, note: 'Is 4 MiB measured?', path: 'docs/storage.md', blocks: [groupBlock()] }),
    });
    const old = (await state()).generation;
    await writeFile(path.join(copy, 'docs/storage.md'), spec.replace('Identifiers may be long.', 'Identifiers are short.'));
    await heard(reader, 'event: reload', 5000);
    const keptOpen = await fetch(session.url + 'api/threads/q01-identifier-length/entries', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: new URL(session.url).origin }, body: JSON.stringify({ generation: old, kind: 'kept-open', note: '' }),
    });
    const stale = await comment(old);
    const refused = { error: 'The documents changed since this page was loaded; reload the page and try again' };
    expect([keptOpen.status, await keptOpen.json(), stale.status, await stale.json()]).toEqual([409, refused, 409, refused]);
    expect((await comment((await state()).generation)).status).toBe(200);
    expect((await store.list('spec')).map(({ thread }) => thread.kind)).toEqual(['comment', 'question']);
  });
});

it('serves the documents and shows an edit beside a folder it cannot read', async () => {
  let locked = '';
  try {
    await connected(fx, 'unreadable', async (copy, _store, reader, session) => {
      await writeFile(path.join(copy, 'docs/storage.md'), spec.replace('Identifiers may be long.', 'Identifiers are short.'));
      await heard(reader, 'event: reload', 5000);
      expect((await (await fetch(session.url)).text()).includes('Identifiers are short.')).toBe(true);
    }, async copy => {
      locked = path.join(copy, 'private');
      await mkdir(locked);
      await writeFile(path.join(locked, 'notes.md'), '# Private\n');
      await chmod(locked, 0);
    });
  } finally { if (locked) await chmod(locked, 0o755); }
});

// The command ends after a failed start and after Ctrl+C; a change check left running would keep it alive.
it.each([
  ['a failed start', true],
  ['Ctrl+C', false],
])('md-collab serve ends after %s', async (name, busy) => {
  const storeRoot = path.join(fx.root, 'store-end-' + name.split(' ').pop()!.toLowerCase().replace(/\W/g, ''));
  await new FileStore(storeRoot).createCollection({ name: 'spec', title: 'End', settled: [] });
  const blocker = http.createServer();
  await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve));
  const port = busy ? ['--port', String((blocker.address() as { port: number }).port)] : [];
  const child = spawn(process.execPath, [collabCli, 'serve', path.join(fx.docs, 'docs'), '--store', storeRoot, '--collection', 'spec', '--person', 'person:operator', '--no-mermaid', ...port], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { const before = output; output += chunk; if (!before.includes('md-collab: open') && output.includes('md-collab: open')) child.kill('SIGINT'); });
  child.stderr.on('data', chunk => { output += chunk; });
  try {
    const ended = await new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`md-collab serve did not end within 10 s; printed ${JSON.stringify(output)}`)), 10_000);
      child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
    });
    expect({ ...ended, output }).toEqual({ code: busy ? 1 : 0, signal: null, output: busy ? expect.stringContaining('EADDRINUSE') : expect.stringMatching(/^md-collab: open http:\/\/127\.0\.0\.1:\d+\/\nPress Ctrl\+C to stop\.\n$/) });
  } finally {
    child.kill('SIGKILL');
    await new Promise(resolve => blocker.close(resolve));
  }
});

it('md-collab serve stopped during its first render removes the render\'s browser profile and ends without printing an address', async () => {
  const documents = path.join(fx.root, 'stop-docs');
  await mkdir(documents);
  await writeFile(path.join(documents, 'a.md'), '# A\n\n```mermaid\ngraph TD; A-->B\n```\n');
  const storeRoot = path.join(fx.root, 'store-stop');
  await new FileStore(storeRoot).createCollection({ name: 'spec', title: 'Stop', settled: [] });
  // The diagram render starts a browser that keeps its profile in the temporary folder until the render ends.
  const profiles = path.join(fx.root, 'stop-profiles');
  await mkdir(profiles);
  const child = spawn(process.execPath, [collabCli, 'serve', documents, '--store', storeRoot, '--collection', 'spec', '--person', 'person:operator'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: profiles } });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const exit = new Promise<{ code: number | null; signal: string | null }>(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    for (const deadline = Date.now() + 10_000; !(await readdir(profiles)).length; await delay(10)) {
      if (Date.now() > deadline) throw new Error(`The first render started no browser; printed ${JSON.stringify(output)}`);
    }
    child.kill('SIGTERM');
    let timer: NodeJS.Timeout | undefined;
    const ended = await Promise.race([exit, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`md-collab serve did not end within 20 s; printed ${JSON.stringify(output)}`)), 20_000); })]);
    clearTimeout(timer);
    expect({ ...ended, output, profiles: await readdir(profiles) }).toEqual({ code: 0, signal: null, output: '', profiles: [] });
  } finally { child.kill('SIGKILL'); }
});

it('keeps the last good page and its decisions when a re-render fails, and tells the open page', async () => {
  const documents = path.join(fx.root, 'render-docs');
  await mkdir(documents, { recursive: true });
  await writeFile(path.join(documents, 'a.md'), '# A\n\nFirst text.\n');
  await writeFile(path.join(documents, 'decisions.md'), sizeDecision);
  const storeRoot = path.join(fx.root, 'store-render');
  await new FileStore(storeRoot).createCollection({ name: 'spec', title: 'Render', settled: ['decisions.md'] });
  const session = await serve({ documents, store: storeRoot, collection: 'spec', person: 'person:operator', mermaid: false });
  try {
    // What the page shows: the other chapter's text and the decision heading, and the History's decisions.
    const shown = async () => {
      const [page, state] = await Promise.all([(await fetch(session.url)).text(), (await fetch(session.url + 'api/state')).json()]);
      return { first: page.includes('First text.'), heading: /Decision: (\w+ size)/.exec(page)?.[1] ?? null, decisions: state.settled.map((decision: { title: string }) => decision.title) };
    };
    const reader = (await fetch(session.url + 'api/events')).body!.getReader();
    await heard(reader, ': connected');
    // One edit renames the decision and breaks the render; the current render stays.
    await writeFile(path.join(documents, 'decisions.md'), '---\ntitle: [1]\n---\n' + sizeDecision.replace('Fixed size', 'Changed size'));
    expect(await heard(reader, 'event: failed', 5000)).toContain('data: {"error":"');
    expect(await shown()).toEqual({ first: true, heading: 'Fixed size', decisions: ['Fixed size'] });
    await writeFile(path.join(documents, 'decisions.md'), sizeDecision.replace('Fixed size', 'Changed size'));
    await heard(reader, 'event: reload', 5000);
    expect(await shown()).toEqual({ first: true, heading: 'Changed size', decisions: ['Changed size'] });
    await reader.cancel();
  } finally { await session.close(); }
});

it('finishes a running re-render before the session closes', async () => {
  const documents = path.join(fx.root, 'close-docs');
  await mkdir(documents, { recursive: true });
  await writeFile(path.join(documents, 'a.md'), '# A\n\nText.\n');
  const storeRoot = path.join(fx.root, 'store-close');
  await new FileStore(storeRoot).createCollection({ name: 'spec', title: 'Close', settled: [] });
  // A diagram render starts a browser that keeps its profile in the temporary folder until the render ends.
  const profiles = path.join(fx.root, 'close-profiles');
  await mkdir(profiles);
  const temporary = process.env.TMPDIR;
  process.env.TMPDIR = profiles;
  try {
    const session = await serve({ documents, store: storeRoot, collection: 'spec', person: 'person:operator', mermaid: true });
    // One edit adds a diagram; the next check starts its render.
    await writeFile(path.join(documents, 'a.md'), '# A\n\n```mermaid\ngraph TD; A-->B\n```\n');
    for (const deadline = Date.now() + 10_000; !(await readdir(profiles)).length; await delay(10)) {
      if (Date.now() > deadline) { await session.close(); throw new Error('The re-render started no browser'); }
    }
    await session.close();
    expect(await readdir(profiles)).toEqual([]);
  } finally {
    if (temporary === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = temporary;
  }
});
