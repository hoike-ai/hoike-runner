import type { Cdp, CdpMessage, CdpParams } from '../medium/browser/cdp.js';
import { shownTexts, type LayoutSnapshot } from '../medium/browser/shown-text.js';
import { textsShow } from '../secrets/pictures.js';
import { ASK_DRAWN, ASK_OBSERVER, ASK_SEEN, OBSERVER_SCRIPT, WATCH_FIELDS, WORLD } from './observer-script.js';
import type { Box, HoldReason, Read } from './rule.js';
import { SECRET_AUTOCOMPLETE, SECRET_CARD } from './secret-says.js';

// Reads one tab for the capture, over the capture's own connection: what it shows as text, where its secret fields are, and what changed since the last read, in the page and in every
// frame of it, those of other sites included (each has a session of its own). It never stops a page (`waitForDebuggerOnStart`) and never touches its requests.

/** How long one read may take. A page that is busy for longer is held, and the run goes on. */
export const READ_MS = 2_000;

/** `-webkit-text-security` is what makes a field show dots: the browser's own on a password field, and Hoʻike's on any field it types a secret into (`secrets/pictures.ts`). */
const STYLES = ['visibility', '-webkit-text-security', 'opacity', 'overlay', 'display', 'pointer-events'];

type Snapshot = Omit<LayoutSnapshot, 'documents'> & {
  documents: Array<LayoutSnapshot['documents'][number] & { frameId: number; nodes: { backendNodeId: number[]; contentDocumentIndex?: { index: number[]; value: number[] } }; layout: { bounds: number[][] } }>;
};

interface FrameSession {
  id: string;
  parent: FrameSession | undefined;
  /** The frame this session is of. Undefined: the tab itself. */
  frameId: string | undefined;
  /** The observer's worlds that are there now, by their execution context, with the frame each is in. */
  worlds: Map<number, string>;
  ready: boolean;
  /** Which elements the observer watches in each of its worlds. */
  watches: Map<number, string>;
}

interface Looked { session: FrameSession; snapshot: Snapshot; shows: boolean; unseen: boolean; moved: boolean; drawing: boolean; fields: SecretField[] }

/**
 * `seen`: false for one that is wholly see-through, itself or by what it is in, and that can't be clicked. It gets no black if the observer finds it empty too, and with no
 * animation (`PageReader.seen`), but it is watched: it may show at any time. One that can be clicked keeps its black: a code input is often a see-through field over digits the page draws.
 */
export interface SecretField { node: number; seen: boolean }

class Unclean extends Error { constructor(readonly why: HoldReason) { super(why); } }

/** The elements of a snapshot that are drawn and hold, or hide, a secret. One inside another is not named, unless the outer one is not seen. */
export function secretFields({ documents, strings }: Snapshot): SecretField[] {
  const word = (i: number | undefined): string => (i === undefined || i < 0 ? '' : strings[i] ?? '');
  return documents.flatMap(({ nodes, layout }) => {
    const found = new Set<number>();
    const styles = new Map(layout.nodeIndex.map((node, k) => [node, (layout.styles[k] ?? []).map(word)]));
    // As `unseen` in the observer, but for its value and animations, which only the observer is asked for. What is in the top layer (`overlay`: an open dialog) is drawn over the page, and not as a part of what it stands in.
    const seen = (node: number): boolean => {
      if (styles.get(node)?.[5] !== 'none') return true;
      for (let up = node; up >= 0; up = nodes.parentIndex[up] ?? -1) {
        const [, , opacity, overlay, display] = styles.get(up) ?? [];
        if (opacity === '0' && display !== 'contents') return false;
        if (overlay === 'auto') return true;
      }
      return true;
    };
    layout.nodeIndex.forEach((node, k) => {
      const name = word(nodes.nodeName[node]).toUpperCase();
      const [, , width = 0, height = 0] = layout.bounds[k] ?? [];
      const [visibility, security] = (layout.styles[k] ?? []).map(word);
      if (name.startsWith('#') || name.startsWith('::') || width <= 0 || height <= 0 || visibility === 'hidden' || visibility === 'collapse') return;
      const a = nodes.attributes[node] ?? [];
      const attribute = (want: string): string => { for (let i = 0; i < a.length; i += 2) if (word(a[i]).toLowerCase() === want) return word(a[i + 1]); return ''; };
      const isField = name === 'INPUT' || name === 'TEXTAREA';
      const says = isField ? attribute('autocomplete') : '';
      if ((security !== undefined && security !== '' && security !== 'none') || (isField && (attribute('type').toLowerCase() === 'password' || SECRET_AUTOCOMPLETE.test(says) || SECRET_CARD.test(says)))) found.add(node);
    });
    const inAnother = (node: number): boolean => { for (let up = nodes.parentIndex[node] ?? -1; up >= 0; up = nodes.parentIndex[up] ?? -1) if (found.has(up) && seen(up)) return true; return false; };
    return [...found].filter((n) => !inAnother(n)).map((n) => ({ node: nodes.backendNodeId[n]!, seen: seen(n) }));
  });
}

/** The elements to watch in each document, by its place in the snapshot: these, and every frame that one of them is in. */
function withFrames({ documents }: Snapshot, wanted: ReadonlySet<number>): number[][] {
  const watch = documents.map(({ nodes }) => new Set(nodes.backendNodeId.filter((n) => wanted.has(n))));
  const up = (inside: number): void => {
    documents.forEach(({ nodes }, d) => {
      const k = nodes.contentDocumentIndex?.value.indexOf(inside) ?? -1;
      const owner = k < 0 ? undefined : nodes.backendNodeId[nodes.contentDocumentIndex!.index[k]!];
      if (owner === undefined || watch[d]!.has(owner)) return;
      watch[d]!.add(owner);
      up(d);
    });
  };
  watch.forEach((w, d) => { if (w.size > 0) up(d); });
  return watch.map((w) => [...w]);
}

function around(quad: readonly number[]): Box {
  if (quad.length !== 8 || !quad.every(Number.isFinite)) throw new Unclean('read_failed');
  const [xs, ys] = [quad.filter((_, i) => i % 2 === 0), quad.filter((_, i) => i % 2 === 1)];
  const [x, y] = [Math.min(...xs), Math.min(...ys)];
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

export class PageReader {
  private readonly sessions = new Map<string, FrameSession>();
  private main: FrameSession | undefined;
  /** A document went with text nobody had asked it for yet. */
  private missed = false;
  private values: readonly string[];
  /** The read on its way. One that is late stays: the page's answer to it takes what the observer kept, so the next read has to be that same one. */
  private looking: { from: number; boxes: Promise<Box[]> } | undefined;

  constructor(private readonly cdp: Cdp, values: readonly string[], private readonly readMs = READ_MS) { this.values = values; }

  /** The session of the tab itself. Undefined: not attached, or the tab is gone. */
  get session(): string | undefined { return this.main?.id; }

  setValues(values: readonly string[]): void { this.values = values; }

  /** Throws when the tab is not there, or is the browser's own page (its new-tab page is a tab like any other to DevTools). */
  async attach(targetId: string): Promise<string> {
    const info = (await this.cdp.send('Target.getTargetInfo', { targetId })).result?.['targetInfo'] as { type?: string; url?: string } | undefined;
    if (info?.type !== 'page' || /^(?:chrome|chrome-untrusted|devtools|chrome-extension):/i.test(info.url ?? '')) throw new Unclean('unknown_target');
    const id = String((await this.cdp.send('Target.attachToTarget', { targetId, flatten: true })).result?.['sessionId']);
    this.main = { id, parent: undefined, frameId: undefined, worlds: new Map(), ready: false, watches: new Map() };
    this.sessions.set(id, this.main);
    await this.setUp(this.main);
    return id;
  }

  async detach(): Promise<void> {
    const id = this.main?.id;
    this.main = undefined;
    this.sessions.clear();
    if (id !== undefined && !this.cdp.over) await this.cdp.send('Target.detachFromTarget', { sessionId: id }).catch(() => undefined);
  }

  /** Every message of the connection goes through here. */
  heard(m: CdpMessage): void {
    const p = m.params ?? {};
    const session = m.sessionId === undefined ? undefined : this.sessions.get(m.sessionId);
    switch (m.method) {
      case 'Target.detachedFromTarget': {
        const id = String(p['sessionId']);
        if (this.sessions.delete(id)) this.missed = true;
        if (id === this.main?.id) this.main = undefined;
        return;
      }
      case 'Target.attachedToTarget': {
        const { type, targetId } = p['targetInfo'] as { type: string; targetId: string };
        if (session === undefined || type !== 'iframe') return;
        const child: FrameSession = { id: String(p['sessionId']), parent: session, frameId: targetId, worlds: new Map(), ready: false, watches: new Map() };
        this.sessions.set(child.id, child);
        this.missed = true; // it may have shown something before the observer was in it
        void this.setUp(child).catch(() => undefined); // never ready, so every read holds until it is gone
        return;
      }
      case 'Runtime.executionContextCreated': {
        const c = p['context'] as { id: number; name?: string; auxData?: { frameId?: string } };
        if (c.name === WORLD && c.auxData?.frameId !== undefined) session?.worlds.set(c.id, c.auxData.frameId);
        return;
      }
      case 'Runtime.executionContextDestroyed':
        session?.watches.delete(Number(p['executionContextId']));
        if (session?.worlds.delete(Number(p['executionContextId'])) === true) this.missed = true;
        return;
      case 'Runtime.executionContextsCleared':
        if (session !== undefined && session.worlds.size > 0) { session.worlds.clear(); session.watches.clear(); this.missed = true; }
        return;
      default:
    }
  }

  private async setUp(s: FrameSession): Promise<void> {
    const send = (method: string, params?: CdpParams): Promise<CdpMessage> => this.cdp.send(method, params, s.id);
    await send('Runtime.enable');
    await send('DOM.enable');
    await send('Page.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', { source: OBSERVER_SCRIPT, worldName: WORLD, runImmediately: true });
    await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    s.ready = true;
  }

  /** Never rejects: a read that can't be made is one that holds. */
  async read(): Promise<Read> {
    this.looking ??= this.startLook();
    const { from, boxes: looked } = this.looking;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Unclean('read_timed_out')), this.readMs); });
    try {
      const boxes = await Promise.race([looked, late]);
      return { from, to: Date.now(), clean: true, boxes };
    } catch (err) {
      return { from, to: Date.now(), clean: false, why: err instanceof Unclean ? err.why : 'read_failed' };
    } finally {
      clearTimeout(timer);
    }
  }

  private startLook(): { from: number; boxes: Promise<Box[]> } {
    const look = { from: Date.now(), boxes: this.look().finally(() => { if (this.looking === look) this.looking = undefined; }) };
    look.boxes.catch(() => undefined); // when it is late, nobody may be waiting for it
    return look;
  }

  private async look(): Promise<Box[]> {
    const { main } = this;
    if (main === undefined) throw new Unclean('unknown_target');
    const sessions = [...this.sessions.values()];
    // All of them are waited for, so that no observer's answer is lost to another's failure.
    const parts = await Promise.allSettled(sessions.map((s) => this.lookAt(s)));
    const missed = this.missed || this.sessions.size !== sessions.length || sessions.some((s) => !s.ready);
    this.missed = false;
    const found = parts.map((p) => { if (p.status === 'rejected') throw p.reason; return p.value; });
    if (found.some((f) => f.shows)) throw new Unclean('secret_shown');
    if (missed || found.some((f) => f.unseen)) throw new Unclean('observer_lost');
    if (found.some((f) => f.drawing)) throw new Unclean('not_drawn');
    await this.watch(found);
    const covered = (await Promise.all(found.map(async (f) => (await this.seen(f)).map((node) => ({ session: f.session, node }))))).flat();
    const boxes = (await Promise.all(covered.map(({ session, node }) => this.onScreen(session, node)))).filter((b) => b.width > 0 && b.height > 0);
    if (found.some((f) => f.moved)) throw new Unclean('boxes_moved');
    // Only from here on does a frame show the page as it was just read.
    if (!(await Promise.all(found.map((f) => this.drawn(f)))).every(Boolean)) throw new Unclean('not_drawn');
    return boxes.sort((a, b) => a.y - b.y || a.x - b.x);
  }

  /** Has the observer look at where the secret fields are between this read and the next. */
  private async watch(found: readonly Looked[]): Promise<void> {
    const wanted = new Map(found.map((f) => [f.session, new Set(f.fields.map((x) => x.node))]));
    for (const { session, fields } of found) {
      if (fields.length === 0) continue;
      for (let s = session; s.parent !== undefined; s = s.parent) wanted.get(s.parent)?.add(await this.owner(s, s.parent));
    }
    await Promise.all(found.flatMap(({ session, snapshot }) => withFrames(snapshot, wanted.get(session)!).map(async (nodes, d) => {
      const frameId = snapshot.strings[snapshot.documents[d]!.frameId] ?? '';
      const contextId = [...session.worlds].find(([, f]) => f === frameId)?.[0];
      const key = nodes.join();
      if (contextId === undefined) throw new Unclean('observer_lost');
      if ((session.watches.get(contextId) ?? '') === key) return;
      const send = (method: string, params: CdpParams): Promise<CdpMessage> => this.cdp.send(method, params, session.id);
      const objectGroup = `${WORLD}-${String(contextId)}`;
      const elements = await Promise.all(nodes.map(async (backendNodeId) => ({ objectId: ((await send('DOM.resolveNode', { backendNodeId, executionContextId: contextId, objectGroup })).result?.['object'] as { objectId?: string } | undefined)?.objectId })));
      const answer = await send('Runtime.callFunctionOn', { functionDeclaration: WATCH_FIELDS, executionContextId: contextId, arguments: elements });
      if (answer.result?.['exceptionDetails'] !== undefined) throw new Unclean('observer_lost');
      session.watches.set(contextId, key);
      await send('Runtime.releaseObjectGroup', { objectGroup });
    })));
  }

  /** The fields that get black: all that the snapshot sees, and of the others those the observer, which knows of values and animations too, does not call unseen. */
  private async seen({ session, fields }: Looked): Promise<number[]> {
    const unseen = new Set(fields.filter((f) => !f.seen).map((f) => f.node));
    const safe = new Set<number>();
    await Promise.all([...session.watches].map(async ([contextId, key]) => {
      const nodes = key === '' ? [] : key.split(',').map(Number);
      if (!nodes.some((n) => unseen.has(n))) return;
      const answer = (await this.cdp.send('Runtime.evaluate', { expression: ASK_SEEN, contextId, returnByValue: true }, session.id)).result?.['result'] as { value?: unknown } | undefined;
      const seen = answer?.value;
      if (!Array.isArray(seen) || seen.length !== nodes.length) throw new Unclean('observer_lost');
      nodes.forEach((n, i) => { if (seen[i] === false) safe.add(n); });
    }));
    return fields.map((f) => f.node).filter((n) => !unseen.has(n) || !safe.has(n));
  }

  /** Whether the page as it is now has gone to the screen. It waits until it has. */
  private async drawn({ session, snapshot }: Looked): Promise<boolean> {
    const top = snapshot.strings[snapshot.documents[0]!.frameId] ?? '';
    const contextId = [...session.worlds].find(([, f]) => f === top)?.[0];
    if (contextId === undefined) throw new Unclean('observer_lost');
    const answer = await this.cdp.send('Runtime.evaluate', { expression: ASK_DRAWN(session.parent === undefined), contextId, awaitPromise: true, returnByValue: true }, session.id);
    return (answer.result?.['result'] as { value?: unknown } | undefined)?.value === true;
  }

  private async lookAt(session: FrameSession): Promise<Looked> {
    const asked = [...session.worlds].map(async ([contextId, frameId]) => {
      const answer = (await this.cdp.send('Runtime.evaluate', { expression: ASK_OBSERVER, contextId, returnByValue: true }, session.id)).result?.['result'] as { value?: { texts?: unknown; over?: unknown; moved?: unknown; drawing?: unknown } | null } | undefined;
      const value = answer?.value;
      if (value === null || value === undefined || !Array.isArray(value.texts)) return undefined;
      return { frameId, texts: value.texts.map(String), over: value.over === true, moved: value.moved === true, drawing: value.drawing === true };
    });
    const [layout, ...changed] = await Promise.all([
      this.cdp.send('DOMSnapshot.captureSnapshot', { computedStyles: STYLES }, session.id),
      ...asked.map((a) => a.catch(() => undefined)),
    ]);
    const snapshot = layout.result as unknown as Snapshot;
    if (!Array.isArray(snapshot.documents) || snapshot.documents.length === 0) throw new Unclean('read_failed');
    const answered = new Set(changed.map((c) => c?.frameId));
    const without = snapshot.documents.map((d) => snapshot.strings[d.frameId] ?? '').filter((f) => !answered.has(f));
    await Promise.all(without.map((frameId) => this.observe(session, frameId)));
    const shows = this.values.length > 0 && (textsShow(shownTexts(snapshot), this.values) || changed.some((c) => c !== undefined && textsShow(c.texts, this.values)));
    return {
      session, snapshot, shows, unseen: without.length > 0 || changed.some((c) => c === undefined || c.over),
      moved: changed.some((c) => c?.moved), drawing: changed.some((c) => c?.drawing), fields: secretFields(snapshot),
    };
  }

  /** A document the browser made without running the observer in it (an empty frame): it is put there now, and counts from the next read on. */
  private async observe(session: FrameSession, frameId: string): Promise<void> {
    try {
      const contextId = (await this.cdp.send('Page.createIsolatedWorld', { frameId, worldName: WORLD }, session.id)).result?.['executionContextId'];
      await this.cdp.send('Runtime.evaluate', { expression: OBSERVER_SCRIPT, contextId }, session.id);
      session.worlds.set(Number(contextId), frameId);
    } catch { /* gone meanwhile; the next read tries again */ }
  }

  /** The element in the page around it that a frame of another site is in. */
  private async owner(s: FrameSession, parent: FrameSession): Promise<number> {
    return Number((await this.cdp.send('DOM.getFrameOwner', { frameId: s.frameId }, parent.id)).result?.['backendNodeId']);
  }

  private async model(session: FrameSession, backendNodeId: number): Promise<{ border: number[]; content: number[]; width: number }> {
    return (await this.cdp.send('DOM.getBoxModel', { backendNodeId }, session.id)).result?.['model'] as { border: number[]; content: number[]; width: number };
  }

  /** Where an element is on the screen: the browser counts from the corner of the session's own frame, so a frame of another site is added to where its element is in the page around it. */
  private async onScreen(session: FrameSession, node: number): Promise<Box> {
    let box = around((await this.model(session, node)).border);
    for (let s = session; s.parent !== undefined; s = s.parent) {
      const frame = await this.model(s.parent, await this.owner(s, s.parent));
      const [inner, outer] = [around(frame.content), around(frame.border)];
      const scale = frame.width > 0 ? outer.width / frame.width : 1;
      box = { x: inner.x + box.x * scale, y: inner.y + box.y * scale, width: box.width * scale, height: box.height * scale };
    }
    const view = (await this.cdp.send('Page.getLayoutMetrics', {}, this.main?.id)).result?.['cssVisualViewport'] as { offsetX: number; offsetY: number; scale: number } | undefined;
    if (view === undefined) throw new Unclean('read_failed');
    return { x: (box.x - view.offsetX) * view.scale, y: (box.y - view.offsetY) * view.scale, width: box.width * view.scale, height: box.height * view.scale };
  }
}
