import { parentPort } from 'node:worker_threads';
import { Camera } from './camera.js';
import type { FromWorker, ToWorker } from './messages.js';

// The worker's entry: `index.ts` starts it. It holds the capture's own connection to the browser, and everything that takes time (reading, decoding, encoding) is off the runner's thread.

const port = parentPort!;
let camera: Camera | undefined;
port.on('message', (m: ToWorker) => {
  if (m.kind !== 'start') { camera?.hear(m); return; }
  camera = new Camera(m.options, m.secrets, (out: FromWorker) => port.postMessage(out));
  // An error ends the worker without its words: they could quote the page.
  camera.run().then(() => port.close(), () => process.exit(1));
});
