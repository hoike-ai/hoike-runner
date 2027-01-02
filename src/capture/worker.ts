import { parentPort } from 'node:worker_threads';
import { Camera } from './camera.js';
import type { FromWorker, ToWorker } from './messages.js';

// The worker's entry: `index.ts` starts it. It holds the capture's own connection to the browser, and everything that takes time (reading, decoding, encoding) is off the runner's thread.

const port = parentPort!;
let camera: Camera | undefined;
port.on('message', (m: ToWorker) => {
  if (m.kind !== 'start') { camera?.hear(m); return; }
  camera = new Camera(m.options, m.secrets, (out: FromWorker) => port.postMessage(out));
  void camera.run().catch((err: unknown) => {
    // Not started: it has seen no page, so its words are its own, and the runner hears them (`worker.on('error')`). Later they could quote the page: then only its name is said.
    if (!camera!.filming) throw err;
    port.postMessage({ kind: 'done', recording: undefined, why: `it broke while filming: ${err instanceof Error ? err.name : 'error'}` } satisfies FromWorker);
  }).then(() => port.close());
});
