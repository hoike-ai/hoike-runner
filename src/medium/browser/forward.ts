import type { BrowserDriver } from '../../core/driver.js';

/**
 * Every optional BrowserDriver capability of `inner`, bound to it, and only those it has. A driver wrapper spreads this
 * and then overrides what it changes, so a new capability reaches every layer without editing each wrapper
 * (an object spread of a class instance would drop its prototype methods).
 */
export function forwardOptional(inner: BrowserDriver): Partial<BrowserDriver> {
  const out: Partial<BrowserDriver> = {};
  if (inner.typesNamedSecrets) out.typesNamedSecrets = true;
  if (inner.readsMail) out.readsMail = true;
  if (inner.refusesText) out.refusesText = (t, into) => inner.refusesText!(t, into);
  if (inner.screenshot) out.screenshot = () => inner.screenshot!();
  if (inner.hrefOf) out.hrefOf = (ref) => inner.hrefOf!(ref);
  if (inner.elementBoxes) out.elementBoxes = () => inner.elementBoxes!();
  if (inner.viewport) out.viewport = () => inner.viewport!();
  if (inner.takeCommandLog) out.takeCommandLog = () => inner.takeCommandLog!();
  if (inner.layoutFacts) out.layoutFacts = (t) => inner.layoutFacts!(t);
  if (inner.look) out.look = () => inner.look!();
  if (inner.beginObservation) out.beginObservation = () => inner.beginObservation!();
  if (inner.endObservation) out.endObservation = () => inner.endObservation!();
  if (inner.setDevice) out.setDevice = (d) => inner.setDevice!(d);
  if (inner.setDateField) out.setDateField = (f, v) => inner.setDateField!(f, v);
  if (inner.blockRoutes) out.blockRoutes = (g) => inner.blockRoutes!(g);
  if (inner.guardRequests) out.guardRequests = (s) => inner.guardRequests!(s);
  if (inner.limitSignIn) out.limitSignIn = (most) => inner.limitSignIn!(most);
  if (inner.setDeniedAllowed) out.setDeniedAllowed = (a) => inner.setDeniedAllowed!(a);
  if (inner.evalScript) out.evalScript = (js) => inner.evalScript!(js);
  if (inner.raw) out.raw = (argv) => inner.raw!(argv);
  if (inner.inspect) out.inspect = (q) => inner.inspect!(q);
  if (inner.readNetwork) out.readNetwork = (o) => inner.readNetwork!(o);
  if (inner.readConsole) out.readConsole = (o) => inner.readConsole!(o);
  if (inner.readStorage) out.readStorage = () => inner.readStorage!();
  if (inner.setEmulation) out.setEmulation = (s) => inner.setEmulation!(s);
  if (inner.tabs) out.tabs = () => inner.tabs!();
  if (inner.closeTab) out.closeTab = (id) => inner.closeTab!(id);
  if (inner.setDialogPolicy) out.setDialogPolicy = (a) => inner.setDialogPolicy!(a);
  if (inner.verifyInitScript) out.verifyInitScript = () => inner.verifyInitScript!();
  if (inner.forceClose) out.forceClose = (r) => inner.forceClose!(r);
  if (inner.closedReason) out.closedReason = () => inner.closedReason!();
  if (inner.detectBotCheck) out.detectBotCheck = () => inner.detectBotCheck!();
  if (inner.reviewBatch) out.reviewBatch = (c, o) => inner.reviewBatch!(c, o);
  return out;
}
