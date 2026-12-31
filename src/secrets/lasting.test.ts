import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { whyNotLasting } from './lasting.js';

// Where a value would not outlive a container. The lines are as Linux writes them in /proc/self/mountinfo.

const ROOT = '600 500 0:300 / / rw,relatime master:1 - overlay overlay rw,lowerdir=/a,upperdir=/b';
const mount = (at: string, type: string, root = '/'): string => `601 600 0:301 ${root} ${at} rw,relatime - ${type} source rw`;
const why = (path: string, lines: string[], inContainer = true): string | undefined => whyNotLasting(path, { inContainer, mounts: () => [ROOT, ...lines].join('\n') });

describe('whether a file will last', () => {
  it('on a computer it does; in a container only on a volume that outlives it', () => {
    expect(whyNotLasting('/Users/x/.config/hoike-runner/secrets.json', { inContainer: false, mounts: () => undefined })).toBeUndefined();
    expect(whyNotLasting('/home/x/s.json', { inContainer: false, mounts: () => '30 1 8:1 / / rw - ext4 /dev/sda1 rw' })).toBeUndefined();
    expect(why('/home/runner/.config/hoike-runner/secrets.json', [])).toMatch(/go with the container/);
    expect(why('/home/runner/s.json', [], false)).toMatch(/go with the container/); // one that doesn't say it is a container
    expect(why('/data/s.json', [mount('/data', 'ext4')])).toBeUndefined();
    expect(why('/data/s.json', [mount('/data', 'nfs4')])).toBeUndefined();
    expect(why('/database/s.json', [mount('/data', 'ext4')])).toMatch(/go with the container/); // a name that only begins the same
    expect(whyNotLasting('/data/s.json', { inContainer: true, mounts: () => undefined })).toMatch(/doesn’t say/);
  });

  it('not in memory, nor on a volume of the pod alone or one that holds a mounted secret', () => {
    expect(why('/run/s.json', [mount('/run', 'tmpfs')])).toMatch(/in memory/);
    for (const v of ['empty-dir', 'secret', 'configmap', 'projected']) {
      expect(why('/data/s.json', [mount('/data', 'ext4', `/var/lib/kubelet/pods/1/volumes/kubernetes.io~${v}/data`)]), v).toMatch(/goes with its pod/);
    }
    expect(why('/data/s.json', [mount('/data', 'ext4', '/var/lib/kubelet/pods/1/volumes/kubernetes.io~csi/pvc-1/mount')])).toBeUndefined();
  });

  it('goes by the nearest mount, the last one at a place, and where a link leads', () => {
    expect(why('/data/tmp/s.json', [mount('/data', 'ext4'), mount('/data/tmp', 'tmpfs')])).toMatch(/in memory/);
    expect(why('/data/s.json', [mount('/data', 'tmpfs'), mount('/data', 'ext4')])).toBeUndefined();
    expect(why('/my data/s.json', [mount('/my\\040data', 'ext4')])).toBeUndefined();
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hoike-last-')));
    try {
      mkdirSync(join(dir, 'memory'));
      symlinkSync(join(dir, 'memory'), join(dir, 'link'));
      expect(why(join(dir, 'link', 'x', 's.json'), [mount(dir, 'ext4'), mount(join(dir, 'memory'), 'tmpfs')])).toMatch(/in memory/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
