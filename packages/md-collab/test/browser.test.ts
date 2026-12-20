import { expect, it } from 'vitest';
import type { BrowserSession } from '../../../src/browser.js';
import { cp, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { renderView } from 'md-render';
import { anchorsAt, resolveAnchor } from '../src/anchors.js';
import { FileStore } from '../src/store.js';
import { serializeThread, threadStatus } from '../src/thread.js';
import { snapshotFile, snapshotOf } from '../src/versions.js';
import { serve } from '../src/server.js';
import { long, sidebar, spec, until, useCollabBrowser, useCollabFixture } from './helpers.js';

const withBrowser = useCollabBrowser();
const fx = useCollabFixture();
const known = () => fx.known();
const textOf = (file: string, id: string) => fx.textOf(file, id);
const imported = () => fx.imported();
const agentComment = (id: string) => fx.agentComment(id);

it('omits a withdrawn numbered question from Questions for you and offers no answer button in its History row', async () => {
  await sidebar(fx, withBrowser, 'store-withdrawn-question', async (page, store) => {
    await store.create('spec', {
      ...imported()[0]!, id: 'q02-withdrawn', title: 'Withdrawn question', number: 2,
      entries: [
        { at: '2026-10-24T12:00:00Z', actor: 'agent:test/1', kind: 'raised', note: '' },
        { at: '2026-10-24T13:00:00Z', actor: 'agent:test/1', kind: 'withdrawn', note: 'No longer needed.' },
      ],
    }, known());
    await until(page, `document.getElementById('ov-v-hn').textContent === '4'`);
    expect(await page.evaluate(`({ count: document.getElementById('ov-count').textContent,
      withdrawn: document.getElementById('ov-card-2')?.checkVisibility() ?? false,
      open: document.getElementById('ov-card-1')?.checkVisibility() ?? false })`))
      .toEqual({ count: '0 / 1 answered', withdrawn: false, open: true });
    await clickControl(page, '#ov-v-h');
    await clickControl(page, '#ov-h-q02-withdrawn .ov-hh');
    expect(await page.evaluate(`(() => {
      const row = document.getElementById('ov-h-q02-withdrawn');
      return { visible: row.checkVisibility(), status: row.querySelector('[aria-label="withdrawn"]')?.getAttribute('aria-label'),
        answers: [...row.querySelectorAll('button')].filter(button => ['Answer this question', 'Change answer'].includes(button.innerText.trim())).map(button => button.innerText.trim()) };
    })()`)).toEqual({ visible: true, status: 'withdrawn', answers: [] });
  });
});

it("shows the sidebar in a real browser and adds an agent's new thread without a reload", async () => {
  await sidebar(fx, withBrowser, 'store-c', async (page, store) => {
    // The question's tag sits on its main passage, in the storage chapter.
    expect(await page.evaluate(`mdRender.show({ path: 'docs/storage.md' }).then(() => {
      // Seen means rendered, not hidden or transparent by CSS, and with an area inside the window.
      const seen = element => { const box = element.getBoundingClientRect();
        return element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && box.width > 0 && box.height > 0 && box.right > 0 && box.bottom > 0 && box.left < innerWidth && box.top < innerHeight; };
      const panel = document.getElementById('ov-panel'), title = document.querySelector('#ov-card-1 .ov-title');
      return { panel: seen(panel) && panel.getBoundingClientRect().width > 200, title: seen(title) ? title.firstChild.textContent : null,
        count: document.getElementById('ov-count').textContent, tags: [...document.querySelectorAll('.ov-tag')].filter(seen).map(tag => tag.textContent) };
    })`)).toEqual({ panel: true, title: 'How long may an identifier be?', count: '0 / 1 answered', tags: ['Q1'] });
    // The page stays the same document while the agent's thread arrives.
    await page.evaluate(`window.sameDocument = true`);
    await store.create('spec', agentComment('c-agent-note'), known());
    expect(await until(page, `document.getElementById('ov-v-hn').textContent === '4'`)).toBe(true);
    expect(await page.evaluate(`window.sameDocument`)).toBe(true);
  });
});

it('shows the decision on a settled question and opens its heading', async () => {
  await sidebar(fx, withBrowser, 'store-question-decision', async (page, store) => {
    await store.append('spec', imported()[0]!.id, { at: '2026-10-24T12:00:00Z', actor: 'agent:test/1', kind: 'settled', settledAs: 'docs/decisions.md#decision-fixed-group', note: '' });
    await until(page, `document.querySelector('#ov-card-1 .ov-sum')?.textContent === 'Settled'`);
    expect(await page.evaluate(`document.querySelector('#ov-card-1 .ov-decision')`)).toBe(null);
    await clickControl(page, '#ov-card-1 .ov-qh');
    expect(await page.evaluate(`(() => {
      const card = document.getElementById('ov-card-1'), decision = card.querySelector('.ov-decision');
      return { visible: decision.checkVisibility({ visibilityProperty: true, opacityProperty: true }), decision: decision.innerText,
        options: [...card.querySelectorAll('.ov-opt')].map(button => button.innerText.replace(/\\s+/g, ' ').trim()),
        note: card.querySelector('.ov-note-l').innerText };
    })()`)).toEqual({
      visible: true,
      decision: expect.stringMatching(/Decided by operator on .+: Fixed write group.*Choice: Keep the write group at 4 MiB \(limits\)\..*Reason: One size is simpler\./s),
      options: ['1 Cap at 256 bytes. recommended', '2 No cap, as storage.md:7 allows.'], note: 'Comment or overrule',
    });
    await clickControl(page, '#ov-card-1 .ov-decision', 'Open the decision');
    const heading = fx.view.documents.find(document => document.path === 'docs/decisions.md')!.blocks.find(block => block.tag === 'h3' && block.heading === 'decision-fixed-group')!.id;
    expect(await until(page, `(() => {
      const heading = mdRender.block('docs/decisions.md', ${JSON.stringify(heading)}), rect = heading.getBoundingClientRect();
      return mdRender.currentDocument() === 'docs/decisions.md' && heading.checkVisibility() && rect.top >= 0 && rect.bottom <= innerHeight && heading.innerText;
    })()`)).toBe('Decision: Fixed write group');
  });
});

it('omits the decision box when Mark done settles a question without a decision reference', async () => {
  const copy = path.join(fx.root, 'repo-question-mark-done');
  await cp(fx.docs, copy, { recursive: true });
  await writeFile(path.join(copy, 'docs/storage.md'), spec.replace('Identifiers may be long.', 'Identifiers may be very long.'));
  await sidebar(fx, withBrowser, 'store-question-mark-done', async page => {
    await clickControl(page, '#ov-card-1 .ov-qh');
    await clickControl(page, '#ov-card-1 .ov-change', 'Mark done');
    await until(page, `document.querySelector('#ov-card-1 .ov-sum')?.textContent === 'Settled'`);
    await clickControl(page, '#ov-card-1 .ov-qh');
    await clickControl(page, '#ov-card-1 .ov-qh');
    expect(await page.evaluate(`(() => {
      const card = document.getElementById('ov-card-1'), note = card.querySelector('.ov-note-l');
      return { decision: card.querySelector('.ov-decision')?.innerText ?? null, note: note.innerText,
        visible: note.checkVisibility({ visibilityProperty: true, opacityProperty: true }) };
    })()`)).toEqual({ decision: null, note: 'Comment or overrule', visible: true });
  }, path.join(copy, 'docs'));
});

it('shows the documents rendered while the event stream was closed once it opens again', async () => {
  const copy = path.join(fx.root, 'repo-reconnect');
  await cp(fx.docs, copy, { recursive: true });
  await sidebar(fx, withBrowser, 'store-reconnect-render', async (page, _store, session) => {
    await page.evaluate(`window.sameDocument = true; window.sidebarEvents.close()`);
    await writeFile(path.join(copy, 'docs/long.md'), long.replace('Next paragraph.', 'Changed paragraph.'));
    for (const deadline = Date.now() + 10_000; !(await (await fetch(session.url)).text()).includes('Changed paragraph.'); await delay(50)) {
      if (Date.now() > deadline) throw new Error('The server did not render the changed document');
    }
    await page.waitForNavigation(() => page.evaluate(`window.sidebarEvents.dispatchEvent(new Event('open'))`));
    expect(await page.evaluate(`({ same: window.sameDocument ?? false, changed: document.body.textContent.includes('Changed paragraph.') })`)).toEqual({ same: false, changed: true });
  }, path.join(copy, 'docs'));
});

it('shows a citation inside an option without answering the question', async () => {
  await sidebar(fx, withBrowser, 'store-option', async page => {
    await page.evaluate(`document.querySelector('#ov-card-1 .ov-qh').click()`);
    expect(await page.evaluate(`(() => {
      document.querySelector('#ov-card-1 .ov-opt a[href="#md-collab-anchor-3"]').click();
      return { posts: window.posts, path: location.pathname, shown: mdRender.currentDocument() };
    })()`)).toEqual({ posts: [], path: '/', shown: 'docs/storage.md' });
  });
});

it('loads the threads again when the event stream opens again', async () => {
  await sidebar(fx, withBrowser, 'store-reconnect', async (page, store) => {
    // Writes made while the page is disconnected send it no event.
    await page.evaluate(`window.sidebarEvents.close()`);
    await store.create('spec', agentComment('c-while-away'), known());
    await page.evaluate(`window.sidebarEvents.dispatchEvent(new Event('open'))`);
    expect(await until(page, `document.getElementById('ov-v-hn').textContent === '4'`)).toBe(true);
  });
});

// The focus leaves the sidebar straight from the note, or first moves to a button in the sidebar.
it.each([
  ['from the note', `document.getElementById('ov-note-1').blur()`],
  ['through the Clear answer button', `document.querySelector('#ov-card-1 .ov-clear').focus(); document.querySelector('#ov-card-1 .ov-clear').blur()`],
])('shows a question that arrived while the reader typed once the focus leaves the sidebar %s, keeping the draft', async (name, leave) => {
  await sidebar(fx, withBrowser, 'store-typing-' + name.split(' ').pop()!.toLowerCase(), async (page, store) => {
    await page.evaluate(`(() => {
      document.querySelector('#ov-card-1 .ov-qh').click();
      const note = document.getElementById('ov-note-1');
      note.focus(); note.value = 'Draft answer'; note.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await store.create('spec', { ...imported()[0]!, id: 'q02-second-question', title: 'Second question', number: 2 }, known());
    await until(page, `document.getElementById('ov-count').textContent === '0 / 2 answered'`);
    expect(await page.evaluate(`!!document.getElementById('ov-card-2')`)).toBe(false);
    expect(await page.evaluate(`(() => { ${leave}; return { card: !!document.getElementById('ov-card-2'), draft: document.getElementById('ov-note-1').value }; })()`))
      .toEqual({ card: true, draft: 'Draft answer' });
  });
});

it('keeps what the reader typed while a save was running', async () => {
  await sidebar(fx, withBrowser, 'store-save-typing', async page => {
    await page.evaluate(`(() => {
      document.querySelector('#ov-card-1 .ov-qh').click();
      const type = text => { const note = document.getElementById('ov-note-1'); note.value = text; note.dispatchEvent(new Event('input', { bubbles: true })); };
      type('First note');
      window.postGate = new Promise(resolve => { window.releasePosts = resolve; });
      document.querySelector('#ov-card-1 .ov-save').click();
      type('First note, then more');
      window.releasePosts();
    })()`);
    await until(page, `document.querySelector('#ov-card-1 .ov-saved')?.textContent.startsWith('Saved')`);
    expect(await page.evaluate(`document.getElementById('ov-note-1').value`)).toBe('First note, then more');
  });
});

it("opens the comment box even when an annotation carries the box's ID", async () => {
  await sidebar(fx, withBrowser, 'store-control-id', async (page, store) => {
    await store.create('spec', { ...imported()[0]!, id: 'q02-control-id', title: 'Control ID', number: 2, context: 'An anchor <a id="ov-composer"></a>in the context.' }, known());
    await until(page, `document.getElementById('ov-count').textContent === '0 / 2 answered'`);
    await page.evaluate(`(() => {
      document.querySelector('#ov-card-2 .ov-qh').click();
      const paragraph = [...document.querySelectorAll('[data-source-path="docs/storage.md"] p')].find(p => p.textContent.includes('4 MiB'));
      const range = document.createRange(); range.selectNodeContents(paragraph);
      getSelection().removeAllRanges(); getSelection().addRange(range);
    })()`);
    await until(page, `getComputedStyle(document.getElementById('ov-sel')).display === 'block'`);
    expect(await page.evaluate(`(() => { document.getElementById('ov-selbtn').click(); return document.querySelector('div.ov-composer').checkVisibility(); })()`)).toBe(true);
  });
});

it('shows the documents of a server restarted on the same port once the page connects again', async () => {
  const copy = path.join(fx.root, 'repo-restart');
  await cp(fx.docs, copy, { recursive: true });
  await sidebar(fx, withBrowser, 'store-restart', async (page, _store, session) => {
    await page.evaluate(`window.sameDocument = true; window.sidebarEvents.close()`);
    await session.close();
    await writeFile(path.join(copy, 'docs/long.md'), long.replace('Next paragraph.', 'Changed paragraph.'));
    const restarted = await serve({ documents: path.join(copy, 'docs'), store: path.join(fx.root, 'store-restart'), collection: 'spec', person: 'person:operator', mermaid: false, port: Number(new URL(session.url).port) });
    try {
      await page.waitForNavigation(() => page.evaluate(`window.sidebarEvents.dispatchEvent(new Event('open'))`));
      expect(await page.evaluate(`({ same: window.sameDocument ?? false, changed: document.body.textContent.includes('Changed paragraph.') })`)).toEqual({ same: false, changed: true });
    } finally { await restarted.close(); }
  }, path.join(copy, 'docs'));
});

/** Selects the storage chapter's 4 MiB paragraph and opens the comment box on it. */
async function openComposer(page: BrowserSession): Promise<void> {
  await page.evaluate(`(() => {
    const paragraph = [...document.querySelectorAll('[data-source-path="docs/storage.md"] p')].find(p => p.textContent.includes('4 MiB'));
    const range = document.createRange(); range.selectNodeContents(paragraph);
    getSelection().removeAllRanges(); getSelection().addRange(range);
  })()`);
  await until(page, `getComputedStyle(document.getElementById('ov-sel')).display === 'block'`);
  await page.evaluate(`document.getElementById('ov-selbtn').click()`);
}

it('shows a question that arrives while the reader writes a comment on selected text, keeping the comment', async () => {
  await sidebar(fx, withBrowser, 'store-typing-comment', async (page, store) => {
    await openComposer(page);
    await page.evaluate(`(() => { const box = document.getElementById('ov-comment'); box.value = 'Draft comment'; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await store.create('spec', { ...imported()[0]!, id: 'q02-second-question', title: 'Second question', number: 2 }, known());
    await until(page, `document.getElementById('ov-count').textContent === '0 / 2 answered'`);
    expect(await page.evaluate(`({ card: !!document.getElementById('ov-card-2'), typing: document.activeElement === document.getElementById('ov-comment'), comment: document.getElementById('ov-comment').value })`))
      .toEqual({ card: true, typing: true, comment: 'Draft comment' });
  });
});

it('keeps what the reader typed in the comment box while its save was running', async () => {
  await sidebar(fx, withBrowser, 'store-comment-typing', async page => {
    await openComposer(page);
    await page.evaluate(`(() => {
      const box = document.getElementById('ov-comment');
      box.value = 'First comment';
      window.postGate = new Promise(resolve => { window.releasePosts = resolve; });
      document.getElementById('ov-comment-save').click();
      box.value = 'First comment, then more';
      window.releasePosts();
    })()`);
    await until(page, `document.getElementById('ov-toast').textContent === 'Comment saved.'`);
    expect(await page.evaluate(`({ open: !document.getElementById('ov-composer').hidden, comment: document.getElementById('ov-comment').value })`))
      .toEqual({ open: true, comment: 'First comment, then more' });
  });
});

it("names a question's note box by its label even when an annotation carries the box's ID", async () => {
  await sidebar(fx, withBrowser, 'store-label-id', async (page, store) => {
    await store.create('spec', { ...imported()[0]!, id: 'q02-label-id', title: 'Label ID', number: 2, context: 'An anchor <a id="ov-note-2"></a>in the context.' }, known());
    await until(page, `document.getElementById('ov-count').textContent === '0 / 2 answered'`);
    expect(await page.evaluate(`[...document.querySelector('#ov-card-2 textarea').labels].map(label => label.textContent)`)).toEqual(['Your note']);
  });
});

/** Clicks a visible, named button through browser input, checking that it receives the pointer. */
async function clickControl(page: BrowserSession, selector: string, name?: string): Promise<void> {
  const control = await page.evaluate<{ x: number; y: number; visible: boolean; enabled: boolean; hit: boolean; name: string }>(`(() => {
    const root = document.querySelector(${JSON.stringify(selector)});
    const button = ${name === undefined ? "root" : `[...root.querySelectorAll('button')].find(button => (button.getAttribute('aria-label') || button.innerText).trim() === ${JSON.stringify(name)})`};
    if (!button) return null;
    button.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const rect = button.getBoundingClientRect(), x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    return { x, y, visible: button.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && rect.width > 0 && rect.height > 0,
      enabled: !button.disabled, hit: button.contains(document.elementFromPoint(x, y)), name: (button.getAttribute('aria-label') || button.innerText).trim() };
  })()`);
  expect(control, `Visible and operable control: ${name ?? selector}`).toMatchObject({ visible: true, enabled: true, hit: true, name: name ?? expect.any(String) });
  expect(control.name.length).toBeGreaterThan(0);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: control.x, y: control.y });
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: control.x, y: control.y, button: 'left', clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: control.x, y: control.y, button: 'left', clickCount: 1 });
}

/** Opens a thread's row in History and returns what its changed-passage box shows: the deleted and inserted words, or the old text. */
async function changeBox(page: BrowserSession, id: string): Promise<{ text: string; deleted: string[]; inserted: string[]; actions: string[] }> {
  await clickControl(page, '#ov-v-h');
  await clickControl(page, '#ov-h-' + id + ' .ov-hh');
  expect(await page.evaluate(`(() => { const box = document.querySelector('#ov-h-${id} .ov-change');
    return box?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && [...box.querySelectorAll('.ov-was, button, textarea')].every(element => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) && [...box.querySelectorAll('button')].every(button => !button.disabled && button.innerText.trim()) && [...box.querySelectorAll('textarea')].every(textarea => [...textarea.labels].some(label => label.innerText.trim())); })()`), 'Changed passages and accessible controls are visible').toBe(true);
  return page.evaluate(`(() => { const box = [...document.getElementById('ov-list').children].find(row => row.id === 'ov-h-${id}').querySelector('.ov-change');
    return box ? { text: box.querySelector('.ov-was').innerText, deleted: [...box.querySelectorAll('del')].map(e => e.innerText), inserted: [...box.querySelectorAll('ins')].map(e => e.innerText), actions: [...box.querySelectorAll('button')].map(b => b.innerText) } : null; })()`);
}

it('anchors browser selections of child words or parent and child words only to the child', async () => {
  const copy = path.join(fx.root, 'repo-nested-browser-selection');
  await cp(fx.docs, copy, { recursive: true });
  await writeFile(path.join(copy, 'docs/nested.md'), '# Nested\n\n- Parent policy.\n  - Child policy.\n');
  const { view: nested } = await renderView(path.join(copy, 'docs'), { mermaid: false });
  const blocks = nested.documents.find(document => document.path === 'docs/nested.md')!.blocks;
  await sidebar(fx, withBrowser, 'store-nested-browser-selection', async (page, store) => {
    await page.evaluate(`mdRender.show({ path: 'docs/nested.md' })`);
    for (const [includeParent, texts] of [
      [false, ['Child policy.']],
      [true, ['Child policy.']],
    ] as const) {
      await page.evaluate(`(() => {
        const chapter = document.querySelector('[data-source-path="docs/nested.md"]');
        const nodes = document.createTreeWalker(chapter, NodeFilter.SHOW_TEXT);
        let parent, child;
        while (nodes.nextNode()) {
          if (nodes.currentNode.textContent.includes('Parent policy.')) parent = nodes.currentNode;
          if (nodes.currentNode.textContent.includes('Child policy.')) child = nodes.currentNode;
        }
        const range = document.createRange();
        range.setStart(${includeParent} ? parent : child, 0); range.setEnd(child, child.textContent.length);
        getSelection().removeAllRanges(); getSelection().addRange(range);
      })()`);
      await until(page, `getComputedStyle(document.getElementById('ov-sel')).display === 'block'`);
      await clickControl(page, '#ov-selbtn');
      const note = includeParent ? 'Both policies.' : 'Child policy only.';
      await page.evaluate(`document.getElementById('ov-comment').value = ${JSON.stringify(note)}`);
      await clickControl(page, '#ov-comment-save');
      await until(page, `document.getElementById('ov-v-hn').textContent === '${includeParent ? 5 : 4}'`);
      const comment = (await store.list('spec')).find(({ thread }) => thread.title === note)!.thread;
      expect(comment.anchors.map(anchor => ({ role: anchor.role, path: anchor.path, text: blocks.find(block => block.id === anchor.block)!.text })))
        .toEqual(texts.map((text, index) => ({ role: index ? 'also' : 'main', path: 'docs/nested.md', text })));
    }
  }, path.join(copy, 'docs'));
});

it('anchors a Mermaid caption-through-source selection only to the source block when diagrams are disabled', async () => {
  const copy = path.join(fx.root, 'repo-mermaid-selection');
  await cp(fx.docs, copy, { recursive: true });
  await writeFile(path.join(copy, 'docs/diagram.md'), '# Diagram\n\n```mermaid\ngraph TD\n  A --> B\n```\n');
  const { view: diagram } = await renderView(path.join(copy, 'docs'), { mermaid: false });
  const blocks = diagram.documents.find(document => document.path === 'docs/diagram.md')!.blocks;
  await sidebar(fx, withBrowser, 'store-mermaid-selection', async (page, store) => {
    await page.evaluate(`mdRender.show({ path: 'docs/diagram.md' })`);
    await page.evaluate(`(() => {
      const figure = document.querySelector('[data-source-path="docs/diagram.md"] figure');
      const caption = figure.querySelector('figcaption'), code = figure.querySelector('code');
      const range = document.createRange(); range.setStart(caption.firstChild, 0); range.setEnd(code.firstChild, code.firstChild.textContent.length);
      getSelection().removeAllRanges(); getSelection().addRange(range);
    })()`);
    await until(page, `getComputedStyle(document.getElementById('ov-sel')).display === 'block'`);
    await clickControl(page, '#ov-selbtn');
    await page.evaluate(`document.getElementById('ov-comment').value = 'Diagram source only.'`);
    await clickControl(page, '#ov-comment-save');
    await until(page, `document.getElementById('ov-v-hn').textContent === '4'`);
    const comment = (await store.list('spec')).find(({ thread }) => thread.title === 'Diagram source only.')!.thread;
    expect(comment.anchors.map(anchor => ({ role: anchor.role, path: anchor.path, tag: blocks.find(block => block.id === anchor.block)!.tag, text: blocks.find(block => block.id === anchor.block)!.text })))
      .toEqual([{ role: 'main', path: 'docs/diagram.md', tag: 'pre', text: 'graph TD A --> B' }]);
  }, path.join(copy, 'docs'));
});

it('anchors a comment on a selection over two paragraphs to both, the first as the main passage, and shows the words that changed in it', async () => {
  const copy = path.join(fx.root, 'repo-selection');
  await cp(fx.docs, copy, { recursive: true });
  await sidebar(fx, withBrowser, 'store-selection', async (page, store) => {
    // From inside the first paragraph of the Long chapter into the next one.
    await page.evaluate(`(() => {
      const [first, second] = [...document.querySelectorAll('[data-source-path="docs/long.md"] p')];
      const range = document.createRange(); range.setStart(first.firstChild, 11); range.setEnd(second.firstChild, 4);
      getSelection().removeAllRanges(); getSelection().addRange(range);
    })()`);
    await until(page, `getComputedStyle(document.getElementById('ov-sel')).display === 'block'`);
    await page.evaluate(`(() => { document.getElementById('ov-selbtn').click(); document.getElementById('ov-comment').value = 'Two lines are enough.'; document.getElementById('ov-comment-save').click(); })()`);
    await until(page, `document.getElementById('ov-toast').textContent === 'Comment saved.'`);
    const [comment] = (await store.list('spec')).filter(({ thread }) => thread.kind === 'comment');
    expect(comment!.thread.anchors.map(anchor => ({ role: anchor.role, file: anchor.path, text: textOf(anchor.path, anchor.block) }))).toEqual([
      { role: 'main', file: 'docs/long.md', text: 'First line second line third line.' }, { role: 'also', file: 'docs/long.md', text: 'Next paragraph.' },
    ]);
    await page.waitForNavigation(() => writeFile(path.join(copy, 'docs/long.md'), long.replace('second line', 'second row')));
    await until(page, `document.getElementById('ov-v-hn').textContent === '4'`);
    expect(await changeBox(page, comment!.thread.id)).toEqual({ text: 'Updated since this was written: First line second line row third line.', deleted: ['line'], inserted: ['row'], actions: ['Mark done', 'Keep open', 'Send to a fix run'] });
  }, path.join(copy, 'docs'));
});

// The reader's three choices on a passage whose words changed, and what each records for agents.
// Keep open moves the anchor into a new snapshot of the chapter as it reads now, so its flag clears;
// the old snapshot stays.
it.each([
  ['Mark done', 'settled', 'settled', 'updated', 'old'],
  ['Keep open', 'kept-open', 'open', 'same', 'new'],
  ['Send to a fix run', 'fix-requested', 'open', 'updated', 'old'],
])('records "%s" on a commented passage whose words changed', async (label, kind, status, state, snapshot) => {
  const copy = path.join(fx.root, 'repo-choice-' + kind);
  await cp(fx.docs, copy, { recursive: true });
  await writeFile(path.join(copy, 'docs/long.md'), long.replace('Next paragraph.', 'Next short paragraph.'));
  const edited = (await renderView(path.join(copy, 'docs'), { mermaid: false })).view;
  await sidebar(fx, withBrowser, 'store-choice-' + kind, async (page, store) => {
    await store.create('spec', { ...agentComment('c-next'), anchors: anchorsAt(fx.view, 'docs/long.md', [7, 7], 'main') }, known());
    await until(page, `document.getElementById('ov-v-hn').textContent === '4'`);
    expect((await changeBox(page, 'c-next'))?.inserted).toEqual(['short']);
    await clickControl(page, '#ov-h-c-next .ov-change', label);
    for (const deadline = Date.now() + 5000; (await store.read('spec', 'c-next')).thread.entries.length < 2; await delay(50)) {
      if (Date.now() > deadline) throw new Error(`${label} wrote no entry`);
    }
    const { thread } = await store.read('spec', 'c-next');
    const before = snapshotOf(fx.view, 'docs/long.md').hash, after = snapshotOf(edited, 'docs/long.md').hash;
    const names = (await readdir(path.join(store.root, 'spec/versions'))).filter(name => [`${before}.json`, `${after}.json`].includes(name)).sort();
    expect({ kind: thread.entries.at(-1)!.kind, status: threadStatus(thread), state: (await resolveAnchor(thread.anchors[0]!, edited, store, 'spec')).state, snapshot: { [before]: 'old', [after]: 'new' }[thread.anchors[0]!.snapshot], names })
      .toEqual({ kind, status, state, snapshot, names: [...new Set([before, snapshot === 'new' ? after : before])].map(hash => `${hash}.json`).sort() });
  }, path.join(copy, 'docs'));
});

it('shows a commented passage that was removed with its old text, and records a note for an agent and closing', async () => {
  const copy = path.join(fx.root, 'repo-removed');
  await cp(fx.docs, copy, { recursive: true });
  await writeFile(path.join(copy, 'docs/long.md'), long.replace('\nNext paragraph.\n', ''));
  await sidebar(fx, withBrowser, 'store-removed-passage', async (page, store) => {
    await store.create('spec', { ...agentComment('c-next'), anchors: anchorsAt(fx.view, 'docs/long.md', [7, 7], 'main') }, known());
    await until(page, `document.getElementById('ov-v-hn').textContent === '4'`);
    expect(await changeBox(page, 'c-next')).toEqual({ text: 'Removed. It read: Next paragraph.', deleted: [], inserted: [], actions: ['Close', 'Save note'] });
    await page.evaluate(`document.querySelector('#ov-h-c-next .ov-change textarea').value = 'Say where this went.'`);
    await clickControl(page, '#ov-h-c-next .ov-change', 'Save note');
    for (const deadline = Date.now() + 5000; (await store.read('spec', 'c-next')).thread.entries.length < 2; await delay(50)) {
      if (Date.now() > deadline) throw new Error('Save note wrote no entry');
    }
    await until(page, `[...document.querySelectorAll('#ov-h-c-next .ov-change button')].some(b => b.textContent === 'Close')`);
    await clickControl(page, '#ov-h-c-next .ov-change', 'Close');
    for (const deadline = Date.now() + 5000; (await store.read('spec', 'c-next')).thread.entries.length < 3; await delay(50)) {
      if (Date.now() > deadline) throw new Error('Close wrote no entry');
    }
    const { thread } = await store.read('spec', 'c-next');
    expect({ entries: thread.entries.slice(1).map(({ actor, kind, note }) => ({ actor, kind, note })), status: threadStatus(thread) }).toEqual({
      entries: [{ actor: 'person:operator', kind: 'comment', note: 'Say where this went.' }, { actor: 'person:operator', kind: 'withdrawn', note: 'Closed: the passage was removed.' }], status: 'withdrawn',
    });
  }, path.join(copy, 'docs'));
});

it.each([['Mark done', 'settled'], ['Close', 'withdrawn']])('offers both mixed-passage action groups and applies "%s" to the whole thread', async (label, status) => {
  const copy = path.join(fx.root, 'repo-mixed-' + status);
  await cp(fx.docs, copy, { recursive: true });
  await writeFile(path.join(copy, 'docs/long.md'), long.replace('second line', 'second row').replace('\nNext paragraph.\n', ''));
  await sidebar(fx, withBrowser, 'store-mixed-' + status, async (page, store) => {
    await store.create('spec', { ...agentComment('c-mixed'), anchors: anchorsAt(fx.view, 'docs/long.md', [3, 7], 'main') }, known());
    await until(page, `document.getElementById('ov-v-hn').textContent === '4'`);
    await changeBox(page, 'c-mixed');
    expect(await page.evaluate(`(() => { const box = document.querySelector('#ov-h-c-mixed .ov-change');
      return { notice: box.querySelector('p').innerText, passages: [...box.querySelectorAll('.ov-was')].map(part => part.innerText), groups: [...box.querySelectorAll('[role="group"]')].map(group => ({ name: group.getAttribute('aria-label'), actions: [...group.querySelectorAll('button')].map(button => button.innerText) })) }; })()`))
      .toEqual({ notice: 'Settling or withdrawing applies to the whole thread.', passages: ['Updated since this was written: First line second line row third line.', 'Removed. It read: Next paragraph.'], groups: [
        { name: 'Updated passage actions', actions: ['Mark done', 'Keep open', 'Send to a fix run'] },
        { name: 'Removed passage actions', actions: ['Close', 'Save note'] },
      ] });
    await clickControl(page, '#ov-h-c-mixed .ov-change', label!);
    await until(page, `!document.querySelector('#ov-h-c-mixed .ov-change')`);
    const { thread } = await store.read('spec', 'c-mixed');
    expect({ status: threadStatus(thread), kind: thread.entries.at(-1)?.kind, anchors: thread.anchors.length }).toEqual({ status, kind: status, anchors: 2 });
  }, path.join(copy, 'docs'));
});

it('saves the answer note separately from the agent note when a question passage was removed', async () => {
  const copy = path.join(fx.root, 'repo-answer-removed');
  await cp(fx.docs, copy, { recursive: true });
  await writeFile(path.join(copy, 'docs/storage.md'), spec.replace('Identifiers may be long.\n', ''));
  await sidebar(fx, withBrowser, 'store-answer-removed', async (page, store) => {
    await page.evaluate(`(() => {
      document.querySelector('#ov-card-1 .ov-qh').click();
      document.querySelector('#ov-card-1 .ov-change textarea').value = 'For the agent only.';
      document.querySelector('#ov-card-1 textarea[id="ov-note-1"]').value = 'My answer note.';
      document.querySelector('#ov-card-1 .ov-opt').click();
    })()`);
    await until(page, `document.querySelector('#ov-card-1 .ov-saved')?.textContent.startsWith('Saved')`);
    expect((await store.read('spec', 'q01-how-long-may-an-identifier-be')).thread.entries.at(-1))
      .toEqual({ at: expect.any(String), actor: 'person:operator', kind: 'answer', choice: 1, note: 'My answer note.' });
    await page.evaluate(`(() => {
      document.querySelector('#ov-card-1 textarea[id="ov-note-1"]').value = 'My revised answer note.';
      document.querySelector('#ov-card-1 .ov-save').click();
    })()`);
    await until(page, `document.querySelector('#ov-card-1 textarea[id="ov-note-1"]').value === 'My revised answer note.' && document.querySelector('#ov-card-1 .ov-sum').textContent.includes('note')`);
    for (const deadline = Date.now() + 5000; (await store.read('spec', 'q01-how-long-may-an-identifier-be')).thread.entries.length < 3; await delay(50)) {
      if (Date.now() > deadline) throw new Error('Save note wrote no answer');
    }
    expect((await store.read('spec', 'q01-how-long-may-an-identifier-be')).thread.entries.at(-1)?.note).toBe('My revised answer note.');
  }, path.join(copy, 'docs'));
});

it('redraws the list without a question removed while the reader typed when the reader opens its card', async () => {
  await sidebar(fx, withBrowser, 'store-removed-question', async (page, store) => {
    await store.create('spec', { ...imported()[0]!, id: 'q02-second-question', title: 'Second question', number: 2 }, known());
    await until(page, `document.getElementById('ov-count').textContent === '0 / 2 answered'`);
    // The reader types a note, so the list is not redrawn when the question goes.
    await page.evaluate(`(() => {
      document.querySelector('#ov-card-1 .ov-qh').click();
      const note = document.getElementById('ov-note-1');
      note.focus(); note.value = 'Draft answer'; note.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await rm(path.join(store.root, 'spec/threads/q02-second-question.md'));
    await until(page, `document.getElementById('ov-count').textContent === '0 / 1 answered'`);
    expect(await page.evaluate(`(() => { document.querySelector('#ov-card-2 .ov-qh').click(); return { card: !!document.getElementById('ov-card-2'), first: !!document.getElementById('ov-card-1') }; })()`))
      .toEqual({ card: false, first: true });
  });
});

it('moves the highlight of an open question with the passage an agent moved it to', async () => {
  await sidebar(fx, withBrowser, 'store-moved', async (page, store) => {
    // Without transitions, a computed background is the one the reader sees.
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await page.evaluate(`document.querySelector('#ov-card-1 .ov-qh').click()`);
    const lit = (text: string) => `getComputedStyle([...document.querySelectorAll('[data-block]')].find(element => element.localName === 'p' && element.textContent.includes(${JSON.stringify(text)}))).backgroundColor !== 'rgba(0, 0, 0, 0)'`;
    expect(await page.evaluate(lit('Identifiers may be long.'))).toBe(true);
    const { thread } = await store.read('spec', 'q01-how-long-may-an-identifier-be');
    // The agent writes the chapter's snapshot and the thread by hand.
    const moved = { ...thread, anchors: [...anchorsAt(fx.view, 'docs/long.md', [7, 7], 'main'), ...thread.anchors.slice(1)] };
    const snapshot = snapshotOf(fx.view, 'docs/long.md');
    await writeFile(path.join(store.root, 'spec/versions', snapshotFile(snapshot.hash)), snapshot.content);
    await writeFile(path.join(store.root, 'spec/threads', thread.id + '.md'), serializeThread(moved));
    await until(page, lit('Next paragraph.'));
    expect(await page.evaluate(`({ old: ${lit('Identifiers may be long.')}, now: ${lit('Next paragraph.')} })`)).toEqual({ old: false, now: true });
  });
});

it("moves between a thread's cited passages with its previous and next buttons, and shows none for a single passage", async () => {
  await sidebar(fx, withBrowser, 'store-passage-nav', async (page, store) => {
    // Main passage in the storage chapter, then one in the decisions chapter, then another in the storage chapter.
    const anchors = [...anchorsAt(fx.view, 'docs/storage.md', [9, 9], 'main'), ...anchorsAt(fx.view, 'docs/decisions.md', [9, 9], 'also'), ...anchorsAt(fx.view, 'docs/storage.md', [7, 7], 'also')];
    await store.create('spec', { ...agentComment('c-three'), anchors }, known());
    await store.create('spec', agentComment('c-one'), known());
    await until(page, `document.getElementById('ov-v-hn').textContent === '5'`);
    await page.evaluate(`document.getElementById('ov-v-h').click()`);
    const open = (id: string) => clickControl(page, '#ov-h-' + id + ' .ov-hh');
    // What the reader of a row finds: the count, the named buttons, and the chapter shown.
    const seen = (id: string) => page.evaluate(`(() => { const row = [...document.getElementById('ov-list').children].find(row => row.id === 'ov-h-${id}');
      const named = name => row.querySelector('button[aria-label="' + name + '"]');
      const visible = element => !!element?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      return { count: row.querySelector('[aria-live]')?.innerText ?? null, group: visible(row.querySelector('[role="group"][aria-label="Cited passages"]')), previous: visible(named('Previous passage')), next: visible(named('Next passage')), shown: mdRender.currentDocument() }; })()`);
    const press = (id: string, name: string) => clickControl(page, '#ov-h-' + id + ' [aria-label="Cited passages"]', name);
    await open('c-three');
    const steps = [await seen('c-three')];
    await press('c-three', 'Next passage');
    await until(page, `mdRender.currentDocument() === 'docs/decisions.md'`);
    steps.push(await seen('c-three'));
    await press('c-three', 'Previous passage');
    await until(page, `mdRender.currentDocument() === 'docs/storage.md'`);
    steps.push(await seen('c-three'));
    await open('c-one');
    steps.push(await seen('c-one'));
    expect(steps).toEqual([
      { count: '1 of 3', group: true, previous: true, next: true, shown: 'docs/storage.md' },
      { count: '2 of 3', group: true, previous: true, next: true, shown: 'docs/decisions.md' },
      { count: '1 of 3', group: true, previous: true, next: true, shown: 'docs/storage.md' },
      { count: null, group: false, previous: false, next: false, shown: 'docs/storage.md' },
    ]);
  });
});

it("underlines a question's other cited passages without a fill, and fills only its main passage, also while the question is open", async () => {
  await sidebar(fx, withBrowser, 'store-also-underline', async page => {
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    // How each cited paragraph of the storage chapter looks: filled, and underlined with dots.
    const looks = () => page.evaluate(`Object.fromEntries(['Identifiers may be long.', 'The write group is 4 MiB.'].map(text => {
      const style = getComputedStyle([...document.querySelectorAll('[data-block]')].find(element => element.localName === 'p' && element.textContent.includes(text)));
      return [text, { filled: style.backgroundColor !== 'rgba(0, 0, 0, 0)', dotted: style.textDecorationLine.includes('underline') && style.textDecorationStyle === 'dotted' }];
    }))`);
    const closed = await looks();
    await page.evaluate(`document.querySelector('#ov-card-1 .ov-qh').click()`);
    expect({ closed, open: await looks() }).toEqual({
      closed: { 'Identifiers may be long.': { filled: true, dotted: false }, 'The write group is 4 MiB.': { filled: false, dotted: true } },
      open: { 'Identifiers may be long.': { filled: true, dotted: false }, 'The write group is 4 MiB.': { filled: false, dotted: true } },
    });
  });
});

it('keeps warning about a failed re-render after the threads change, until a render succeeds', async () => {
  const copy = path.join(fx.root, 'repo-failed');
  await cp(fx.docs, copy, { recursive: true });
  await sidebar(fx, withBrowser, 'store-failed', async (page, store) => {
    const warned = `document.getElementById('ov-status').textContent.includes('rendering them failed')`;
    await writeFile(path.join(copy, 'docs/long.md'), '---\ntitle: [1]\n---\n' + long);
    await until(page, warned);
    // An agent's thread arrives after the failure; the page loads the threads again.
    await store.create('spec', agentComment('c-after-failure'), known());
    await until(page, `document.getElementById('ov-v-hn').textContent === '4'`);
    expect(await page.evaluate(warned)).toBe(true);
    await page.evaluate(`window.sidebarEvents.dispatchEvent(new Event('error'))`);
    expect(await page.evaluate(`({ render: ${warned}, disconnected: document.getElementById('ov-status').textContent.includes('Live updates from md-collab are disconnected') })`))
      .toEqual({ render: true, disconnected: true });
    await page.evaluate(`(() => { window.sidebarEvents.dispatchEvent(new Event('open')); })()`);
    await page.waitForNavigation(() => writeFile(path.join(copy, 'docs/long.md'), long));
    await until(page, `document.getElementById('ov-status').textContent.startsWith('Answers are saved')`);
  }, path.join(copy, 'docs'));
});

it('says live updates are disconnected when the event stream fails, and saves an answer meanwhile', async () => {
  await sidebar(fx, withBrowser, 'store-stream-lost', async (page, store) => {
    await page.evaluate(`(() => { window.sidebarEvents.close(); window.sidebarEvents.dispatchEvent(new Event('error')); })()`);
    expect(await page.evaluate(`document.getElementById('ov-status').textContent`)).toBe('Live updates from md-collab are disconnected; this page tries to reconnect. If md-collab stopped, restart it and reload.');
    await page.evaluate(`(() => { document.querySelector('#ov-card-1 .ov-qh').click(); document.querySelector('#ov-card-1 .ov-opt').click(); })()`);
    await until(page, `document.querySelector('#ov-card-1 .ov-saved')?.textContent.startsWith('Saved')`);
    expect((await store.read('spec', 'q01-how-long-may-an-identifier-be')).thread.entries.map(entry => [entry.kind, entry.choice])).toEqual([['raised', undefined], ['answer', 1]]);
  });
});

it('counts each item once in the History filters for its topic and for each chapter it cites', async () => {
  await sidebar(fx, withBrowser, 'store-filters', async page => {
    // The question cites the storage chapter twice and the decisions chapter twice; the two settled decisions sit in the decisions chapter.
    expect(await page.evaluate(`({ topics: [...document.getElementById('ov-f-topic').options].map(o => o.text), chapters: [...document.getElementById('ov-f-chapter').options].map(o => o.text) })`))
      .toEqual({ topics: ['All topics', 'Limits (1)', 'Storage choices (2)'], chapters: ['All chapters', 'Decisions (3)', 'Storage (1)'] });
  });
});
