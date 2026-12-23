// The block a person copies from Hoʻike into their terminal. No imports: whatever shows it (a server answering a dashboard, a test, a README check) can use this file as it is.

/** The one agent-browser this runner is verified against (the snapshot parser reads its output). */
export const AGENT_BROWSER_VERSION = '0.27.0';
// Pinned to one reviewed commit of the public runner: a later push there can't reach customers until this changes.
export const RUNNER_PACKAGE = 'https://codeload.github.com/hoike-ai/hoike-runner/tar.gz/486d36f72523da2c800191786d4dd7e2aeed15fc';
// The source commit that release was exported from (its package.json says so, in `hoikeRunner.source`). Changed with RUNNER_PACKAGE, always together: a runner whose own source
// differs is offered RUNNER_PACKAGE, and refuses it unless what it installs says this.
export const RUNNER_SOURCE = 'f6178217d10b5f781475528684fa9af187793770';
// The release number that release was stamped with (`hoikeRunner.release`), changed with the two above. 0: exported before releases were numbered. A runner numbered higher is
// newer than this Hoʻike knows, and is offered nothing.
export const RUNNER_RELEASE = 20261223080442;

export interface StartCommandInput {
  /** The runner key (`hoike_rnk_…`). */
  key: string;
  /** Where Hoʻike is, such as `https://hoike.example.com`. */
  hoikeUrl: string;
  /** Where the person's app is, such as `http://localhost:3000`. */
  appUrl: string;
}

function address(value: string, what: string): string {
  // Checked before it is parsed: the URL parser drops line breaks silently, and in a terminal a line break is Enter.
  const codes = [...value.trim()].map((c) => c.codePointAt(0)!);
  if (codes.some((c) => c < 32 || (c >= 127 && c <= 159) || c === 8232 || c === 8233)) throw new Error(`The ${what} has a character in it that can’t go into a command.`);
  let u: URL;
  try { u = new URL(value.trim()); } catch { throw new Error(`The ${what} is not a web address.`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`The ${what} must start with http:// or https://.`);
  if (u.username !== '' || u.password !== '') throw new Error(`The ${what} must not have a user name or password in it.`);
  return u.pathname === '/' && u.search === '' && u.hash === '' ? u.origin : u.href;
}

/** One argument for sh, bash or zsh: inside single quotes nothing is special but the single quote itself. */
const quoted = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * The command block that installs the runner from its public repository and starts it, for macOS and Linux terminals. It holds the key, so it is shown once and only to the
 * person the key was made for. The key is in the environment, not an argument, so it is not in the process list.
 */
export function runnerStartCommand({ key, hoikeUrl, appUrl }: StartCommandInput): string {
  if (!/^hoike_rnk_[A-Za-z0-9_-]{10,}$/.test(key)) throw new Error('That is not a Hoʻike runner key.');
  return [
    `HOIKE_RUNNER_KEY=${quoted(key)} \\`,
    `npx -y -p agent-browser@${AGENT_BROWSER_VERSION} -p ${RUNNER_PACKAGE} \\`,
    '  hoike-runner start \\',
    `  --hoike ${quoted(address(hoikeUrl, 'Hoʻike address'))} \\`,
    `  --app ${quoted(address(appUrl, 'app address'))}`,
  ].join('\n');
}

export interface SetupCommandInput {
  /** Where Hoʻike is, such as `https://hoike.example.com`. */
  hoikeUrl: string;
  /** The product's key: the sign-in in the browser approves this product only. */
  product: string;
}

/**
 * The one command Welcome shows: it installs the runner and runs `hoike-runner setup`, which signs the computer in through the browser (no key in the command, so nothing secret
 * lands in shell history), starts the runner in the background for an app on this computer, adds Hoʻike to Claude Code and starts it. Safe to show more than once, and to run
 * again. macOS and Linux shells.
 */
export function runnerSetupCommand({ hoikeUrl, product }: SetupCommandInput): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(product)) throw new Error('That is not a product key.');
  return [
    `npx -y -p agent-browser@${AGENT_BROWSER_VERSION} -p ${RUNNER_PACKAGE} \\`,
    '  hoike-runner setup \\',
    `  --hoike ${quoted(address(hoikeUrl, 'Hoʻike address'))} \\`,
    `  --product ${quoted(product)}`,
  ].join('\n');
}

/**
 * The one line that updates a runner setup installed: it fetches Hoʻike's current release, installs it and starts the runner again. For a runner that knows the command (one that
 * reports its source); an older one is updated by running the setup command again.
 */
export function runnerUpdateCommand({ product }: { product: string }): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(product)) throw new Error('That is not a product key.');
  return `hoike-runner update --product ${quoted(product)}`;
}
