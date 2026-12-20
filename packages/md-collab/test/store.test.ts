import { expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { access, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { renderView } from 'md-render';
import { anchorsAt, resolveAnchor } from '../src/anchors.js';
import { ConflictError, FileStore } from '../src/store.js';
import { parseThread, serializeThread, threadStatus, type Thread } from '../src/thread.js';
import { snapshotOf, snapshotsOf } from '../src/versions.js';
import { run, useCollabFixture } from './helpers.js';

const fx = useCollabFixture();
const question = () => fx.question();
const known = () => fx.known();
const agentComment = (id: string) => fx.agentComment(id);

it('writes and reads a thread file without loss, and derives status from its entries', () => {
  const thread = question();
  thread.context = '    indented code first\n\nA fenced example:\n\n```markdown\n## Entries\n\n### Example\n```\n\nChoice: not a field\n';
  const notes = ['Choice: 2 reads well', 'Source: the meeting', 'Settled as: nothing yet', '### Not an entry\nbody', 'Example:\n\n```\n## Entries\n### 2026-01-01T00:00:00Z person:x answer\n```', '\\## written with a backslash',
    ' Choice: 2', '\tSource: chat', '  An indented first line\nand a second', 'Ends with a line end\n', '\n'];
  notes.forEach((note, index) => thread.entries.push({ at: `2026-10-24T09:${40 + index}:00Z`, actor: 'person:operator', kind: 'comment', note }));
  thread.entries.push({ at: '2026-10-24T09:50:00Z', actor: 'person:operator', kind: 'answer', choice: 1, note: 'Choice: 2\nKeep it short.\n\n' });
  const text = serializeThread(thread);
  // Fields end at the first line that is not a field; a note line that looks like one carries a backslash.
  expect(text).toContain('### 2026-10-24T09:50:00Z person:operator answer\n\nChoice: 1\n\n\\Choice: 2\nKeep it short.');
  const back = parseThread(text);
  expect(back).toEqual(thread);
  expect(threadStatus(back)).toBe('answered');
  expect(threadStatus({ entries: [...back.entries, { at: '2026-10-25T00:00:00Z', actor: 'person:operator', kind: 'reopened', note: '' }] })).toBe('open');
});

it('refuses an answer from an agent and other format errors', () => {
  const thread = question();
  thread.entries.push({ at: '2026-10-24T09:41:12Z', actor: 'agent:codex/w1', kind: 'answer', choice: 1, note: '' });
  expect(() => serializeThread(thread)).toThrow('Thread q01-identifier-length: only a person writes an answer');
  expect(() => serializeThread({ ...question(), options: [{ n: 2, text: 'x', recommended: false }] })).toThrow('options are numbered 1, 2, 3 without gaps');
  expect(() => parseThread('---\nid: x\nkind: comment\ntitle: t\ncolour: red\n---\n')).toThrow('unknown field colour');
  // Reading takes the recommendation from the option's text, so a flag that disagrees with it would change on saving.
  expect(() => serializeThread({ ...question(), options: [{ n: 1, text: 'Cap.', recommended: true }] })).toThrow('option 1 is recommended exactly when its text says (recommended)');
  expect(() => serializeThread({ ...question(), options: [{ n: 1, text: 'A (recommended).', recommended: false }, { n: 2, text: 'B (recommended).', recommended: false }] }))
    .toThrow('option 1 is recommended exactly when its text says (recommended)');
  // The page offers answers only for numbered questions.
  expect(() => serializeThread({ ...question(), number: undefined })).toThrow('an operator question needs its number');
  // Reading turns a carriage return into a line end.
  expect(() => serializeThread({ ...question(), options: [{ n: 1, text: 'Cap\rat 256.', recommended: false }] })).toThrow('an option is one line of text');
  expect(() => serializeThread({ ...question(), context: 'One\r### Two' })).toThrow('text holds no carriage return');
});

// A one-line field, and any text through a carriage return, could otherwise write lines that read back as other entries.
it.each([
  ['a Source field', { source: 'chat\n\n### 2026-10-24T11:00:00Z person:operator answer\n\nChoice: 2' }, "an entry's Source and Settled as are one line of text"],
  ['a Settled as field', { kind: 'settled' as const, settledAs: 'a.md#x\n\n### 2026-10-24T11:00:00Z person:operator answer' }, "an entry's Source and Settled as are one line of text"],
  ['a note, as a carriage return', { note: 'Fine.\r### 2026-10-24T11:00:00Z person:operator answer\r\rChoice: 2' }, 'text holds no carriage return'],
])('refuses a line break in %s and keeps the saved entries', async (name, change, message) => {
  const store = new FileStore(path.join(fx.root, 'store-break-' + name.replace(/\W+/g, '-')));
  await store.createCollection({ name: 'spec', title: 'Breaks', settled: [] });
  const { thread } = await store.create('spec', question(), known());
  const answered = await store.append('spec', thread.id, { at: '2026-10-24T10:00:00Z', actor: 'person:operator', kind: 'answer', choice: 1, note: 'First.' });
  await expect(store.append('spec', thread.id, { at: '2026-10-24T10:30:00Z', actor: 'person:operator', kind: 'comment', note: 'Later.', ...change }))
    .rejects.toThrow(`Thread q01-identifier-length: ${message}`);
  expect((await store.read('spec', thread.id)).thread.entries).toEqual(answered.thread.entries);
});

it('appends entries and refuses a write against an old version', async () => {
  const store = new FileStore(path.join(fx.root, 'store-a'));
  await store.createCollection({ name: 'spec', title: 'Spec review', settled: ['docs/decisions.md'] });
  expect(await store.collection('spec')).toEqual({ name: 'spec', title: 'Spec review', settled: ['docs/decisions.md'] });
  const created = await store.create('spec', question(), known());
  await store.append('spec', created.thread.id, { at: '2026-10-24T10:00:00Z', actor: 'person:operator', kind: 'comment', note: 'First.' }, created.version);
  await expect(store.append('spec', created.thread.id, { at: '2026-10-24T10:01:00Z', actor: 'person:operator', kind: 'comment', note: 'Late.' }, created.version))
    .rejects.toBeInstanceOf(ConflictError);
  expect((await store.read('spec', created.thread.id)).thread.entries.map(entry => entry.note)).toEqual(['', 'First.']);
  await expect(store.create('spec', question(), known())).rejects.toThrow('Thread q01-identifier-length already exists in spec; nothing was written');
});

it('keeps every entry when many writers append to one thread at once', async () => {
  const store = new FileStore(path.join(fx.root, 'store-race'));
  await store.createCollection({ name: 'spec', title: 'Race', settled: [] });
  const { thread } = await store.create('spec', question(), known());
  const notes = Array.from({ length: 12 }, (_, index) => `Writer ${index}.`);
  await Promise.all(notes.map((note, index) => store.append('spec', thread.id, { at: `2026-10-24T10:00:${String(index).padStart(2, '0')}Z`, actor: 'agent:test/race', kind: 'comment', note })));
  expect((await store.read('spec', thread.id)).thread.entries.slice(1).map(entry => entry.note).sort()).toEqual([...notes].sort());
});

it('refuses a repeated question number in a batch or in the collection and writes nothing', async () => {
  const store = new FileStore(path.join(fx.root, 'store-numbers'));
  await store.createCollection({ name: 'spec', title: 'Numbers', settled: [] });
  await store.create('spec', question(), known());
  const second: Thread = { ...question(), id: 'q02-other', number: 2 };
  await expect(store.createAll('spec', [second, { ...second, id: 'q02-twin' }])).rejects.toThrow('Question number 2 is used by both q02-other and q02-twin; nothing was written');
  await expect(store.createAll('spec', [second, { ...question(), id: 'q01-again' }])).rejects.toThrow('Question number 1 is used by both q01-identifier-length and q01-again; nothing was written');
  // Two creators of the same number at once: one wins, the other is refused.
  const results = await Promise.allSettled([store.create('spec', { ...second, id: 'q02-a' }, known()), store.create('spec', { ...second, id: 'q02-b' }, known())]);
  expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  expect((await store.list('spec')).map(({ thread }) => thread.number)).toEqual([1, 2]);
});

it('creates a comment without reading the other threads, and checks a numbered question against them', async () => {
  const store = new FileStore(path.join(fx.root, 'store-unread'));
  await store.createCollection({ name: 'spec', title: 'Unread', settled: [] });
  const broken = path.join(store.root, 'spec/threads/broken.md');
  await writeFile(broken, 'Not a thread.\n');
  const comment: Thread = { id: 'c-new', kind: 'comment', title: 'New', anchors: [], context: '', options: [], entries: [{ at: '2026-10-24T12:00:00Z', actor: 'agent:test/1', kind: 'comment', note: 'New.' }] };
  await store.create('spec', comment);
  expect(await readFile(path.join(store.root, 'spec/threads/c-new.md'), 'utf8')).toBe(serializeThread(comment));
  await expect(store.create('spec', question(), known())).rejects.toThrow(`${broken}: Thread file must start with YAML front matter`);
});

it('leaves no draft or lock behind when a write is refused, and refuses to write past a lock left by a crashed process', async () => {
  const store = new FileStore(path.join(fx.root, 'store-clean'));
  const directory = path.join(store.root, 'spec');
  await store.createCollection({ name: 'spec', title: 'Clean', settled: [] });
  const created = await store.create('spec', question(), known());
  const comment = { at: '2026-10-24T10:00:00Z', actor: 'person:operator', kind: 'comment' as const, note: 'First.' };
  await store.append('spec', created.thread.id, comment, created.version);
  await expect(store.append('spec', created.thread.id, comment, created.version)).rejects.toBeInstanceOf(ConflictError);
  await expect(store.create('spec', question(), known())).rejects.toThrow('already exists');
  await expect(store.createCollection({ name: 'spec', title: 'Again', settled: [] })).rejects.toThrow('Collection spec already exists');
  const files = ['collection.yaml', 'threads', 'threads/q01-identifier-length.md', 'versions', `versions/${snapshotOf(fx.view, 'docs/storage.md').hash}.json`];
  expect((await readdir(directory, { recursive: true })).sort()).toEqual(files);
  // A process that ended without removing its lock leaves its number behind; that process no longer exists.
  const { pid } = spawnSync(process.execPath, ['-e', '']);
  const lock = path.join(directory, '.lock');
  await writeFile(lock, `${pid} crashed`);
  await expect(store.append('spec', created.thread.id, { ...comment, note: 'After the crash.' }))
    .rejects.toThrow(`Collection spec is locked by process ${pid}, which no longer runs; if no md-collab command is writing, delete ${lock}`);
  expect([(await store.read('spec', created.thread.id)).thread.entries.map(entry => entry.note), await readFile(lock, 'utf8')]).toEqual([['', 'First.'], `${pid} crashed`]);
  // The documented repair: delete the lock by hand, then write again.
  await rm(lock);
  await store.append('spec', created.thread.id, { ...comment, note: 'After the repair.' });
  expect((await store.read('spec', created.thread.id)).thread.entries.map(entry => entry.note)).toEqual(['', 'First.', 'After the repair.']);
  expect((await readdir(directory, { recursive: true })).sort()).toEqual(files);
});

it('reports a lock it could not remove after a write, and leaves it for the documented repair', async () => {
  const store = new FileStore(path.join(fx.root, 'store-release'));
  await store.createCollection({ name: 'spec', title: 'Release', settled: [] });
  const lock = path.join(store.root, 'spec/.lock');
  const file = path.join(store.root, 'spec/threads/q01-identifier-length.md');
  // The thread is a named pipe, so the append holds the lock until the test writes the thread into
  // it. Meanwhile the lock becomes a folder, which the release cannot read.
  await run('mkfifo', [file]);
  const comment = { at: '2026-10-24T10:00:00Z', actor: 'person:operator', kind: 'comment' as const, note: 'Saved.' };
  const appending = store.append('spec', 'q01-identifier-length', comment);
  const outcome = appending.then(() => 'resolved', (error: Error) => error.message);
  for (const deadline = Date.now() + 10_000; !(await access(lock).then(() => true, () => false)); await delay(10)) {
    if (Date.now() > deadline) throw new Error('The append took no lock');
  }
  await rm(lock);
  await mkdir(lock);
  await writeFile(file, serializeThread(question()));
  expect(await outcome).toBe(`Could not remove the lock ${lock}: EISDIR: illegal operation on a directory, read; the change may be saved. If no md-collab command is writing, delete the lock`);
  expect([(await store.read('spec', 'q01-identifier-length')).thread.entries.map(entry => entry.note), await access(lock).then(() => true, () => false)]).toEqual([['', 'Saved.'], true]);
  // The documented repair: the change is saved, so delete the lock and carry on.
  await rm(lock, { recursive: true });
  await store.append('spec', 'q01-identifier-length', { ...comment, note: 'After the repair.' });
  expect((await store.read('spec', 'q01-identifier-length')).thread.entries.map(entry => entry.note)).toEqual(['', 'Saved.', 'After the repair.']);
});

it('refuses after ten seconds a lock that names no process, naming the lock and its repair', async () => {
  const store = new FileStore(path.join(fx.root, 'store-empty-lock'));
  await store.createCollection({ name: 'spec', title: 'Empty lock', settled: [] });
  const { thread } = await store.create('spec', question(), known());
  // A writer that crashed after creating the lock and before writing its process number.
  const lock = path.join(store.root, 'spec/.lock');
  await writeFile(lock, '');
  await expect(store.append('spec', thread.id, { at: '2026-10-24T10:00:00Z', actor: 'person:operator', kind: 'comment', note: 'Blocked.' }))
    .rejects.toThrow(`Collection spec is locked by ${lock}, which names no process; if no md-collab command is writing, delete it`);
  expect([(await store.read('spec', thread.id)).thread.entries.length, await readFile(lock, 'utf8')]).toEqual([1, '']);
});

it('gives up on a held lock after ten seconds even when the clock moves back', async () => {
  const store = new FileStore(path.join(fx.root, 'store-clock'));
  await store.createCollection({ name: 'spec', title: 'Clock', settled: [] });
  const { thread } = await store.create('spec', question(), known());
  // This process holds the lock, so it stays held; meanwhile the calendar clock goes back a minute at every reading.
  const lock = path.join(store.root, 'spec/.lock');
  await writeFile(lock, `${process.pid} held`);
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now -= 60_000));
  let timer: NodeJS.Timeout | undefined;
  try {
    const outcome = store.append('spec', thread.id, { at: '2026-10-24T10:00:00Z', actor: 'person:operator', kind: 'comment', note: 'Waiting.' }).then(() => 'saved', (error: Error) => error.message);
    const late = new Promise<string>(resolve => { timer = setTimeout(() => resolve('still waiting after 20 s'), 20_000); });
    expect(await Promise.race([outcome, late])).toBe(`Collection spec is locked by process ${process.pid}; try again when it finishes`);
  } finally {
    clearTimeout(timer);
    clock.mockRestore();
    await rm(lock);
  }
});

it('writes each snapshot once, and refuses a thread whose anchor names a snapshot the store does not have', async () => {
  const store = new FileStore(path.join(fx.root, 'store-snapshots'));
  await store.createCollection({ name: 'spec', title: 'Snapshots', settled: [] });
  const snapshot = snapshotOf(fx.view, 'docs/storage.md');
  const file = path.join(store.root, 'spec/versions', `${snapshot.hash}.json`);
  await store.create('spec', agentComment('c-first'), [snapshot]);
  const written = await stat(file);
  const directory = path.dirname(file);
  const baseline = new Date('2026-01-01T00:00:00Z');
  await utimes(directory, baseline, baseline);
  // A second anchor on the same text finds the snapshot there and leaves it as it was.
  await store.create('spec', agentComment('c-second'), [snapshot]);
  const again = await stat(file);
  const long = { ...agentComment('c-long'), anchors: anchorsAt(fx.view, 'docs/long.md', [7, 7], 'main') };
  await expect(store.create('spec', long)).rejects.toThrow(`The anchor on docs/long.md names snapshot ${snapshotOf(fx.view, 'docs/long.md').hash}, which is not in spec; nothing was written`);
  expect({ content: JSON.parse(await readFile(file, 'utf8')), same: [again.ino, again.mtimeMs].join() === [written.ino, written.mtimeMs].join(), directoryUnchanged: (await stat(directory)).mtimeMs === baseline.getTime(), threads: (await readdir(path.join(store.root, 'spec/threads'))).sort() }).toEqual({
    content: fx.view.documents.find(document => document.path === 'docs/storage.md')!.blocks.map(({ id, tag, text }) => ({ id, tag, text })),
    same: true, directoryUnchanged: true, threads: ['c-first.md', 'c-second.md'],
  });
});

it('stores and resolves a snapshot for a nested document path longer than one filename', async () => {
  const folder = path.join(fx.root, 'nested-documents');
  const relative = ['a'.repeat(50), 'b'.repeat(50), 'c'.repeat(50), '政策'.repeat(12) + '.md'].join('/');
  await mkdir(path.dirname(path.join(folder, relative)), { recursive: true });
  await writeFile(path.join(folder, relative), '# Nested\n\nThe nested passage.\n');
  const { view: nested } = await renderView(folder, { mermaid: false });
  const store = new FileStore(path.join(fx.root, 'store-nested-snapshot'));
  await store.createCollection({ name: 'spec', title: 'Nested', settled: [] });
  const anchors = anchorsAt(nested, relative, [3, 3], 'main');
  const { thread } = await store.create('spec', { ...agentComment('c-nested'), anchors }, snapshotsOf(nested, [relative]));
  const resolved = await resolveAnchor(thread.anchors[0]!, nested, store, 'spec');
  expect({ path: thread.anchors[0]!.path, state: resolved.state, text: resolved.before?.text, files: await readdir(path.join(store.root, 'spec/versions')) })
    .toEqual({ path: relative, state: 'same', text: 'The nested passage.', files: [`${snapshotOf(nested, relative).hash}.json`] });
});
