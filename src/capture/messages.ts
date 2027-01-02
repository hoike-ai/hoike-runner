import type { Recording } from './recording.js';

/** The tab the browser is on, and the address its DevTools connection is at. A browser that started again has another address. */
export interface FrontTab { cdpUrl: string; targetId: string }

export type CaptureState = 'shown' | 'held' | 'sign_in';

/** A scrubbed picture of the page: a whole JPEG. `seq` goes up by one or more; `at` is when it was drawn, in ms since 1970. One is sent only when the picture changed. */
export interface CapturedFrame { seq: number; at: number; width: number; height: number; jpeg: Uint8Array }

export interface CameraOptions {
  /** The most frames a second. */
  fps: number;
  /** Where the recording goes, and the most it may hold. */
  path: string;
  maxBytes: number;
  /** A larger picture is made again at a lower quality. Absent: any size will do. */
  frameBytes?: number;
  /** True: a sign-in is going on. Nothing is taken until `signIn` says it is over. */
  signingIn: boolean;
  /** Test only: every frame goes as it was drawn. What shows that the leak test can fail. */
  unscrubbed?: boolean;
}

/** From the runner to the worker. The secrets' values go this way alone, and are written nowhere. */
export type ToWorker =
  | { kind: 'start'; options: CameraOptions; secrets: readonly string[] }
  | { kind: 'front'; tab: FrontTab | undefined }
  | { kind: 'secrets'; values: readonly string[] }
  | { kind: 'sign_in'; on: boolean; at: number }
  /** The runner draws something of its own over the page from now (`on`), or what it drew is gone. */
  | { kind: 'drawing'; on: boolean; at: number }
  | { kind: 'live'; on: boolean }
  | { kind: 'newest'; ask: number }
  | { kind: 'mark'; step: number; at: number }
  | { kind: 'stop'; at: number };

export type FromWorker =
  | { kind: 'ready' }
  | { kind: 'frame'; frame: CapturedFrame }
  | { kind: 'state'; state: CaptureState }
  | { kind: 'newest'; ask: number; frame: CapturedFrame | undefined }
  /** A tab came or went: which one is the browser on now? agent-browser goes to one that a page opens by itself, with no command to tell of it. */
  | { kind: 'tabs_changed' }
  /** The connection to the browser ended. */
  | { kind: 'lost' }
  /** `why`: what broke, when something did, in words of our own or from before any page was seen. */
  | { kind: 'done'; recording: Recording | undefined; why?: string };
