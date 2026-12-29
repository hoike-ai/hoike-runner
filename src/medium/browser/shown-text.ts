import { connectCdp } from './cdp.js';

// What a picture of the page shows as text, read from the browser's own layout and not by a script in the page. The layout holds the letters as they are drawn: after
// `text-transform`, with what CSS writes (`content`), in closed shadow roots, and in frames of other sites. A field's text is not in it, so that is read from the field: what is
// in it, or its placeholder, unless it shows dots.
// Not read: letters that are drawn and not written (a canvas, an image).

/** Run in the page the browser is on: tells it from the other tabs. */
export const WHICH_PAGE = `(function () { return performance.timeOrigin + ' ' + location.href; })()`;

interface Rare { index?: number[]; value?: number[] }
interface SnapshotDocument {
  nodes: { nodeName: number[]; nodeValue: number[]; parentIndex: number[]; attributes: number[][]; inputValue?: Rare; textValue?: Rare };
  layout: { nodeIndex: number[]; styles: number[][]; text: number[] };
}
export interface LayoutSnapshot { documents: SnapshotDocument[]; strings: string[] }

const STYLES = ['visibility', '-webkit-text-security'];
/** Fields that show no text of theirs. */
const NO_TEXT: ReadonlySet<string> = new Set(['checkbox', 'radio', 'range', 'color', 'hidden', 'image', 'file']);

/** The texts of a snapshot in the order of the document, each piece apart: a page that draws a value one letter at a time gives one-letter pieces. */
export function shownTexts({ documents, strings }: LayoutSnapshot): string[] {
  const out: string[] = [];
  const word = (i: number | undefined): string => (i === undefined || i < 0 ? '' : strings[i] ?? '');
  const add = (text: string): void => { if (text.trim() !== '') out.push(text); };
  for (const { nodes, layout } of documents) {
    const rare = (r: Rare | undefined): Map<number, string> => new Map((r?.index ?? []).map((node, k) => [node, word(r?.value?.[k])]));
    const [inputs, areas] = [rare(nodes.inputValue), rare(nodes.textValue)];
    const drawn = new Map<number, Array<{ text: string; visible: boolean; dots: boolean }>>();
    layout.nodeIndex.forEach((node, k) => {
      const [visibility, security] = (layout.styles[k] ?? []).map(word);
      const list = drawn.get(node) ?? [];
      list.push({ text: word(layout.text[k]), visible: visibility === undefined || visibility === '' || visibility === 'visible', dots: security !== undefined && security !== '' && security !== 'none' });
      drawn.set(node, list);
    });
    const attribute = (node: number, name: string): string => {
      const a = nodes.attributes[node] ?? [];
      for (let k = 0; k < a.length; k += 2) if (word(a[k]).toLowerCase() === name) return word(a[k + 1]);
      return '';
    };
    nodes.nodeName.forEach((n, node) => {
      const name = word(n).toUpperCase();
      const boxes = (drawn.get(node) ?? []).filter((b) => b.visible);
      // What a list offers is in no layout.
      if (name === 'OPTION' || name === 'OPTGROUP') add(attribute(node, 'label'));
      if (name === '#TEXT' && word(nodes.nodeName[nodes.parentIndex[node] ?? -1]).toUpperCase() === 'OPTION') add(word(nodes.nodeValue[node]));
      if (boxes.length === 0) return;
      for (const b of boxes) add(b.text);
      if (name === 'IMG') add(attribute(node, 'alt')); // drawn when the picture does not load
      if ((name === 'INPUT' && !NO_TEXT.has(attribute(node, 'type').toLowerCase())) || name === 'TEXTAREA') {
        const value = (name === 'INPUT' ? inputs : areas).get(node) ?? '';
        if (value === '') add(attribute(node, 'placeholder'));
        else if (!boxes[0]!.dots) add(value);
      }
    });
  }
  return out;
}

/** The texts of the one tab where `WHICH_PAGE` answers `page`, its frames on other sites included. Throws when that can't be read. */
export async function readShownText(cdpUrl: string, page: string): Promise<string[]> {
  const frames: Array<{ parent: string | undefined; session: string }> = [];
  const cdp = await connectCdp(cdpUrl, {
    event: (m) => {
      if (m.method === 'Target.attachedToTarget' && (m.params!['targetInfo'] as { type: string }).type === 'iframe') frames.push({ parent: m.sessionId, session: String(m.params!['sessionId']) });
    },
  });
  try {
    const targets = (await cdp.send('Target.getTargets')).result!['targetInfos'] as Array<{ type: string; targetId: string }>;
    const tabs = await Promise.all(targets.filter((t) => t.type === 'page').map(async ({ targetId }) => {
      try {
        const session = String((await cdp.send('Target.attachToTarget', { targetId, flatten: true })).result!['sessionId']);
        const answer = (await cdp.send('Runtime.evaluate', { expression: WHICH_PAGE, returnByValue: true }, session)).result!['result'] as { value?: unknown };
        return answer.value === page ? session : undefined;
      } catch { return undefined; } // a tab that closed meanwhile
    }));
    const here = tabs.filter((t) => t !== undefined);
    if (here.length === 0) throw new Error('the page could not be found');
    const read = async (session: string): Promise<string[]> => {
      // The frames there are already are told of before this is answered.
      await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, session);
      const texts = shownTexts((await cdp.send('DOMSnapshot.captureSnapshot', { computedStyles: STYLES }, session)).result as unknown as LayoutSnapshot);
      const inner = await Promise.all(frames.filter((f) => f.parent === session).map((f) => read(f.session)));
      return [...texts, ...inner.flat()];
    };
    return (await Promise.all(here.map(read))).flat();
  } finally {
    cdp.end();
  }
}
