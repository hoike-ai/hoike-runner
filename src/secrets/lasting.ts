import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

// Whether what is written at a path is still there tomorrow. On a computer it is. In a container the container's own files go with it, and so do a folder in memory and a volume that belongs
// to the pod alone. The system says which one a path is on (`/proc/self/mountinfo`), so it is known before anything is written there.

/** File systems that are in memory, or are a container's own layer. */
const PASSING = new Set(['tmpfs', 'ramfs', 'overlay', 'aufs', 'fuse-overlayfs']);
/** Volumes a pod is given for its own life, or that hold a copy of something it can't change: how their folder is called on the node. */
const POD_VOLUME = /\/kubernetes\.io~(empty-dir|secret|configmap|projected|downward-api)\//;

interface Mount { root: string; at: string; type: string }

/** Each line: id, parent, device, root, mount point, options, optional fields, `-`, type, source, options. A space in a path is written `\040`. */
function mountsIn(text: string): Mount[] {
  const plain = (s: string): string => s.replace(/\\([0-7]{3})/g, (_m, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));
  return text.split('\n').flatMap((line) => {
    const [before, after] = line.split(' - ');
    const fields = before?.split(' ') ?? [];
    const type = after?.split(' ')[0];
    return fields[3] === undefined || fields[4] === undefined || type === undefined ? [] : [{ root: plain(fields[3]), at: plain(fields[4]), type }];
  });
}

/** The path with every link on it followed, as far as it exists. */
function realOf(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const up = dirname(path);
  return up === path ? path : join(realOf(up), basename(path));
}

const readMounts = (): string | undefined => { try { return readFileSync('/proc/self/mountinfo', 'utf8'); } catch { return undefined; } };

/** Why a file at `path` would not outlive this container or this start of the computer, as the end of a sentence; undefined when it would. */
export function whyNotLasting(path: string, { inContainer, mounts = readMounts }: { inContainer: boolean; mounts?: () => string | undefined }): string | undefined {
  const text = mounts();
  if (text === undefined) return inContainer ? 'this container doesn’t say where its files are kept' : undefined;
  const real = realOf(path);
  // The last one of the longest: a later mount hides an earlier one at the same place.
  const mount = mountsIn(text).filter((m) => m.at === '/' || real === m.at || real.startsWith(`${m.at}/`)).reduce<Mount | undefined>((best, m) => (best === undefined || m.at.length >= best.at.length ? m : best), undefined);
  if (mount === undefined) return inContainer ? 'this container doesn’t say where its files are kept' : undefined;
  if (mount.at === '/' && (inContainer || PASSING.has(mount.type))) return 'it is in the container’s own files, which go with the container';
  if (PASSING.has(mount.type)) return 'it is kept in memory, or in a container’s own files, which don’t last';
  if (POD_VOLUME.test(`${mount.root}/`)) return 'it is on a volume that goes with its pod';
  return undefined;
}
