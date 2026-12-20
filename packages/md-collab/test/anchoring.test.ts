import { expect, it } from 'vitest';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { renderView } from 'md-render';
import { anchorsAt } from '../src/anchors.js';
import { parseQuestionList, questionThreads } from '../src/import.js';
import { decidersOf, readSettled } from '../src/settled.js';
import { pageState, settledDecisions, type PageState } from '../src/state.js';
import { FileStore } from '../src/store.js';
import { snapshotFile, snapshotOf } from '../src/versions.js';
import { citingList, questionList, sizeDecision, spec, useCollabFixture } from './helpers.js';

const fx = useCollabFixture();
const known = () => fx.known();
const textOf = (file: string, id: string) => fx.textOf(file, id);
const imported = () => fx.imported();
const agentComment = (id: string) => fx.agentComment(id);

// Edits to the storage chapter after a comment was written on its "Identifiers may be long."
// paragraph. The anchor follows its block through a diff of the comment's snapshot against the chapter now.
it.each([
  ['a paragraph is inserted above it', (text: string) => text.replace('The write group', 'A new rule.\n\nThe write group'), { state: 'same', now: 'Identifiers may be long.', diff: null }],
  ['its words change', (text: string) => text.replace('may be long', 'may be very long'), { state: 'updated', now: 'Identifiers may be very long.', diff: [{ change: '=', text: 'Identifiers may be ' }, { change: '+', text: 'very' }, { change: '=', text: ' long.' }] }],
  // The added paragraph is in another hunk of the diff, so it is not the removed paragraph's partner.
  ['it is removed and a paragraph is added in another place', (text: string) => text.replace('The write group', 'A new rule.\n\nThe write group').replace('\nIdentifiers may be long.\n', ''), { state: 'removed', now: null, diff: null }],
])('carries a commented passage across an edit of its chapter when %s', async (name, edit, expected) => {
  const copy = path.join(fx.root, 'edit-' + name.replace(/\W+/g, '-'));
  await cp(fx.docs, copy, { recursive: true });
  await writeFile(path.join(copy, 'docs/storage.md'), edit(spec));
  const edited = (await renderView(path.join(copy, 'docs'), { mermaid: false })).view;
  const store = new FileStore(path.join(fx.root, 'store-edit-' + name.replace(/\W+/g, '-')));
  const collection = { name: 'spec', title: 'Edits', settled: [] };
  await store.createCollection(collection);
  await store.create('spec', { ...agentComment('c-on-identifiers'), anchors: anchorsAt(fx.view, 'docs/storage.md', [9, 9], 'main') }, known());
  const [anchor] = (await pageState({ store, collection, view: edited, settled: [], person: 'person:operator' })).threads[0]!.anchors;
  const now = (id: string) => edited.documents.find(document => document.path === 'docs/storage.md')!.blocks.find(block => block.id === id)!.text;
  expect({ state: anchor!.state, now: anchor!.blocks.length ? anchor!.blocks.map(now).join() : null, text: anchor!.text, diff: anchor!.diff, problem: anchor!.problem })
    .toEqual({ ...expected, text: 'Identifiers may be long.', problem: null });
});

it('shows a passage as removed, saying why, when the snapshot its anchor names cannot be read', async () => {
  const store = new FileStore(path.join(fx.root, 'store-lost-snapshot'));
  const collection = { name: 'spec', title: 'Lost', settled: [] };
  await store.createCollection(collection);
  await store.create('spec', agentComment('c-lost'), known());
  const { hash } = snapshotOf(fx.view, 'docs/storage.md');
  await rm(path.join(store.root, 'spec/versions', snapshotFile(hash)));
  const [anchor] = (await pageState({ store, collection, view: fx.view, settled: [], person: 'person:operator' })).threads[0]!.anchors;
  expect(anchor).toEqual({ role: 'main', path: 'docs/storage.md', label: expect.stringMatching(/^limits~/), state: 'removed', blocks: [], text: '', diff: null,
    problem: `The snapshot of docs/storage.md this passage was written on, versions/${hash}.json, cannot be read: it is missing` });
});

it('anchors an imported citation to each block its lines cover, the first as the main passage', () => {
  const list = '# Questions\n\n### 1\\. Is the long chapter clear?\n`FACT` It reads so ([long.md:1-7](docs/long.md)).\n\n1. Yes (recommended).\n2. No.\n';
  const [thread] = questionThreads(parseQuestionList(list, path.join(fx.docs, 'questions.md')), { view: fx.view, corpusRoot: fx.docs, actor: 'agent:test/1', at: '2026-10-24T00:00:00Z', settled: [], base: fx.docs });
  const { hash } = snapshotOf(fx.view, 'docs/long.md');
  expect(thread!.anchors.map(anchor => ({ role: anchor.role, path: anchor.path, text: textOf(anchor.path, anchor.block), snapshot: anchor.snapshot }))).toEqual([
    { role: 'main', path: 'docs/long.md', text: 'Long', snapshot: hash },
    { role: 'also', path: 'docs/long.md', text: 'First line second line third line.', snapshot: hash },
    { role: 'also', path: 'docs/long.md', text: 'Next paragraph.', snapshot: hash },
  ]);
  expect(() => anchorsAt(fx.view, 'docs/storage.md', [2, 2], 'main')).toThrow('docs/storage.md:2-2 covers no rendered text');
});

it('anchors nested citations only to the innermost blocks, including a child plus its blank separator', async () => {
  const folder = path.join(fx.root, 'nested-selection');
  await mkdir(folder);
  await writeFile(path.join(folder, 'nested.md'), '# Nested\n\n- Parent policy.\n  - Child policy.\n\n  - Sibling policy.\n\n> First quoted paragraph.\n>\n> Second quoted paragraph.\n');
  const { view: nested } = await renderView(folder, { mermaid: false });
  const passages = (lines: [number, number]) => anchorsAt(nested, 'nested.md', lines, 'main')
    .map(anchor => ({ role: anchor.role, text: nested.documents[0]!.blocks.find(block => block.id === anchor.block)!.text }));
  for (const lines of [[4, 4], [3, 4], [4, 5]] as [number, number][]) {
    expect(passages(lines), `Citation ${lines.join('-')} anchors only the child`).toEqual([{ role: 'main', text: 'Child policy.' }]);
  }
  expect(passages([3, 10])).toEqual([
    { role: 'main', text: 'Child policy.' },
    { role: 'also', text: 'Sibling policy.' },
    { role: 'also', text: 'First quoted paragraph.' },
    { role: 'also', text: 'Second quoted paragraph.' },
  ]);
});

it('reads settled decisions with their dates and deciders from the specification', async () => {
  const settled = readSettled(fx.view.documents.find(document => document.path === 'docs/decisions.md')!);
  expect(settled.map(({ id, topic, date, decidedBy }) => ({ id, topic, date, decidedBy }))).toEqual([
    { id: 'decision-fixed-group', topic: 'Storage choices', date: '2026-10-12', decidedBy: ['operator'] },
    { id: 'decision-redo', topic: 'Storage choices', date: '2026-10-14', decidedBy: ['lead'] },
  ]);
  expect(decidersOf('Q73 and final Q162 in the log, with the lead clarification of 2026-10-14.')).toEqual(['operator', 'lead']);
  expect(decidersOf('anything', 'lead')).toEqual(['lead']);
  expect(decidersOf('Benchmark measurement on the reference host, 2026-10-16.')).toEqual(['measurement']);
  expect(() => decidersOf('Agreed in review, 2026-10-16.')).toThrow('Authority names no operator, lead or measurement; add a **Decided by:** line: Agreed in review, 2026-10-16.');
});

it('reads the decisions md-render renders: none from a code fence, and one after a single-quoted anchor', async () => {
  const folder = path.join(fx.root, 'fenced-decisions');
  await mkdir(folder);
  await writeFile(path.join(folder, 'decisions.md'), "# Decisions\n\n## Format\n\nAn example:\n\n```markdown\n### Decision: Only an example\n\n**Choice:** None.\n```\n\n<a id='decision-quoted'></a>\n\n### Decision: Quoted anchor\n\n**Choice:** Single quotes.\n\n**Authority:** Lead decision, 2026-10-20.\n");
  const { view: rendered } = await renderView(folder, { mermaid: false });
  expect(readSettled(rendered.documents[0]!)).toEqual([
    { id: 'decision-quoted', title: 'Quoted anchor', topic: 'Format', path: 'decisions.md', date: '2026-10-20', decidedBy: ['lead'], choice: 'Single quotes.', reason: null },
  ]);
});

it("keeps a decision's own Authority when its fenced example shows field lines", async () => {
  const folder = path.join(fx.root, 'example-fields');
  await mkdir(folder);
  await writeFile(path.join(folder, 'decisions.md'), '# Decisions\n\n### Decision: Example fields\n\n**Choice:** The real choice.\n\n**Authority:** Lead decision, 2026-10-20.\n\nA decision is written like this:\n\n```markdown\n**Choice:** Example only\n\n**Authority:** Operator decision, 2030-01-01.\n```\n');
  const { view: rendered } = await renderView(folder, { mermaid: false });
  expect(readSettled(rendered.documents[0]!)).toEqual([
    { id: 'decision-example-fields', title: 'Example fields', topic: null, path: 'decisions.md', date: '2026-10-20', decidedBy: ['lead'], choice: 'The real choice.', reason: null },
  ]);
});

// Markdown's two hard line breaks: a backslash and two spaces at the end of the line.
it.each([['a backslash', '\\'], ['two spaces', '  ']])('reads the decider and date of an Authority with a hard line break written with %s', async (name, mark) => {
  const folder = path.join(fx.root, 'hard-break-' + name.split(' ').pop());
  await mkdir(folder);
  await writeFile(path.join(folder, 'decisions.md'), `# Decisions\n\n### Decision: Broken line\n\n**Choice:** One.\n\n**Authority:** Lead${mark}\ndecision, 2026-10-20.\n`);
  const { view: rendered } = await renderView(folder, { mermaid: false });
  expect(readSettled(rendered.documents[0]!)).toEqual([
    { id: 'decision-broken-line', title: 'Broken line', topic: null, path: 'decisions.md', date: '2026-10-20', decidedBy: ['lead'], choice: 'One.', reason: null },
  ]);
});

it('takes settled decisions from the text md-render rendered, not from the file as it is now', async () => {
  const folder = path.join(fx.root, 'rendered-decisions');
  await mkdir(folder);
  await writeFile(path.join(folder, 'decisions.md'), sizeDecision);
  const { view: rendered } = await renderView(folder, { mermaid: false });
  // The chapter changes after the render, as it may while a render runs.
  await writeFile(path.join(folder, 'decisions.md'), sizeDecision.replace('Fixed size', 'Changed size'));
  expect(settledDecisions({ name: 'spec', title: 'Rendered', settled: ['decisions.md'] }, rendered).map(decision => decision.title)).toEqual(['Fixed size']);
});

it('shows each settled decision with its title, date, decider and a link to its heading, apart from a decision of another chapter with the same anchor', async () => {
  const store = new FileStore(path.join(fx.root, 'store-settled'));
  const collection = { name: 'spec', title: 'Settled', settled: ['docs/decisions.md', 'docs/more-decisions.md'] };
  await store.createCollection(collection);
  const state = await pageState({ store, collection, view: fx.view, settled: settledDecisions(collection, fx.view), person: 'person:operator' });
  // History opens the first block of a decision's passage.
  const opened = (anchor: PageState['settled'][number]['anchors'][number]) => {
    const block = fx.view.documents.find(document => document.path === anchor.path)!.blocks.find(item => item.id === anchor.blocks[0]);
    return `${anchor.path} ${block?.tag} ${block?.text}`;
  };
  expect(state.settled.map(({ anchors, ...decision }) => ({ ...decision, opens: anchors.map(opened) }))).toEqual([
    { id: 'docs/decisions.md#decision-fixed-group', title: 'Fixed write group', topic: 'Storage choices', date: '2026-10-12', decidedBy: ['operator'], choice: 'Keep the write group at 4 MiB (limits).', reason: 'One size is simpler.', opens: ['docs/decisions.md h3 Decision: Fixed write group'] },
    { id: 'docs/decisions.md#decision-redo', title: 'Separate redo call', topic: 'Storage choices', date: '2026-10-14', decidedBy: ['lead'], choice: 'Two calls.', reason: 'Easier to test.', opens: ['docs/decisions.md h3 Decision: Separate redo call'] },
    { id: 'docs/more-decisions.md#decision-redo', title: 'Redo in one place', topic: null, date: '2026-10-15', decidedBy: ['lead'], choice: 'One place.', reason: null, opens: ['docs/more-decisions.md h3 Decision: Redo in one place'] },
  ]);
});

it('imports a House Rules question list with its cited passages as anchors', () => {
  const listed = parseQuestionList(citingList, path.join(fx.docs, 'questions.md'));
  expect(listed).toMatchObject([{ number: 1, topic: 'Limits', title: 'How long may an identifier be?', options: [{ n: 1, recommended: true }, { n: 2, recommended: false }] }]);
  const [thread] = imported();
  expect(thread!.id).toBe('q01-how-long-may-an-identifier-be');
  // Each citation names every block its lines cover; its link jumps to the first.
  expect(thread!.anchors.map(anchor => [anchor.role, anchor.path, textOf(anchor.path, anchor.block)])).toEqual([
    ['main', 'docs/storage.md', 'Identifiers may be long.'], ['also', 'docs/decisions.md', 'Choice: Keep the write group at 4 MiB (limits).'],
    ['also', 'docs/decisions.md', 'Authority: Q12 = 1 in the operator decision log, 2026-10-12.'], ['also', 'docs/storage.md', 'The write group is 4 MiB.'],
  ]);
  expect(thread!.context).toContain('([storage.md:9](#md-collab-anchor-0))');
  expect(thread!.context).toContain('([decisions.md:9-11](#md-collab-anchor-1))');
  expect(thread!.context).not.toContain('Answer like so');
  expect(thread!.options[1]!.text).toBe('No cap, as [storage.md:7](#md-collab-anchor-3) allows.');
});

it('refuses a question list whose question holds a fenced code block', () => {
  // The example's question-shaped heading and numbered lines would otherwise become another question and its options.
  const fenced = questionList.replace('Until this is answered, keys cannot be built.', 'An example:\n\n```markdown\n### 9\\. Example question\n\n1. Example option\n```');
  expect(() => parseQuestionList(fenced, path.join(fx.docs, 'questions.md'))).toThrow('Question 1: import does not read a fenced code block in a question; move the example into the documents and cite it');
});
