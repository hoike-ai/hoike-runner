# Hoʻike runner

`@hoike/runner` is the browser engine behind [Hoʻike](https://hoike.ai), a QA tool for web apps. It opens your app in a real browser (Chromium, driven through [agent-browser](https://www.npmjs.com/package/agent-browser)), runs recorded **journeys** step by step, crawls pages, measures them (accessibility with axe-core, layout, web vitals), and scrubs what it saw before anything is written or sent.

It has no database and no storage. It can run:

- **On your laptop, with no account.** Claude (or any MCP client) starts `hoike-runner mcp` and tests your app; journeys and reports are plain files.
- **Next to your app, for Hoʻike.** `hoike-runner setup` is one command: it signs in through your browser, starts the runner in the background to test the app running on your computer, and adds Hoʻike to Claude Code. See below.
- **As a worker.** `hoike-runner serve` asks a Hoʻike server for work over outbound HTTPS and reports results. Neither mode opens a listening port.

License: Apache-2.0 (see `LICENSE`). Third-party notices: `NOTICE`. Security reports: `SECURITY.md`.

## Set up Hoʻike in your project

You need Node 22 or newer, git, and Google Chrome (or Chromium); Claude Code too, for the agent part. Hoʻike's Welcome page gives you this command with your product filled in. Run it in a terminal on macOS or Linux, in your project's folder:

```sh
npx -y -p agent-browser@0.27.0 -p https://codeload.github.com/hoike-ai/hoike-runner/tar.gz/main \
  hoike-runner setup \
  --hoike 'https://app.hoike.ai' \
  --product 'your-product'
```

`setup`:

1. Signs this computer in through your browser: it shows a short code and opens Hoʻike, where you approve it for that product. Nothing secret is pasted or typed.
2. If your app runs on this computer or your network, keeps the runner key Hoʻike gives it in `~/.config/hoike-runner/keys/` (or under `$XDG_CONFIG_HOME`), readable by you only. It is never printed, and it is never in your project.
3. Starts the runner in the background, in its own process group, so it keeps going after the terminal closes. `hoike-runner status` shows it, `hoike-runner stop` stops it; its log is in `~/.config/hoike-runner/logs/`.
4. Adds Hoʻike's MCP server to Claude Code for this folder only (`claude mcp add --transport http --scope local hoike https://app.hoike.ai/mcp`), with no token in it: Claude Code asks you to sign in to Hoʻike the first time it uses it. Without Claude Code, it prints that line for later.
5. Starts Claude Code in the folder with a first prompt. With `--no-launch` it doesn't; restart Claude Code in this folder, then say: continue Hoʻike setup.

Running it again is safe: it keeps the key it has (unless the key file can be read by others, or Hoʻike no longer takes it; then it signs in again), leaves a running runner alone, and doesn't add the server twice. After a restart of the computer, run it again to start the runner.

To run `hoike-runner stop` or `status` outside that `npx` line, put `npx -y -p https://codeload.github.com/hoike-ai/hoike-runner/tar.gz/main` before it.

## Start the runner yourself, with a key

You need Node 22 or newer, git, Google Chrome (or Chromium), and your app running. Hoʻike's Settings, Runners page gives you this command with your key and addresses filled in. Paste it into a terminal on macOS or Linux:

```sh
HOIKE_RUNNER_KEY='hoike_rnk_your_key' \
npx -y -p agent-browser@0.27.0 -p https://codeload.github.com/hoike-ai/hoike-runner/tar.gz/main \
  hoike-runner start \
  --hoike 'https://your-hoike-address' \
  --app 'http://localhost:3000'
```

That installs the runner from this repository with the agent-browser version it is verified against, and starts it. It uses the Chrome you already have (set `CHROME_PATH` if it is somewhere unusual), says what is missing if anything is, and takes no work until your app answers at `--app`. Leave the window open while you want tests to run; Ctrl+C stops it, and the same command starts it again.

The key is read from `HOIKE_RUNNER_KEY`, or from a file named by `HOIKE_RUNNER_KEY_FILE` if you would rather not have it in your shell history. It is never printed. The connection is outbound only; nothing on your computer is opened to the internet.

## Install from source

For `mcp`, `serve` or development. Requires Node 22 or newer and a Chromium or Chrome install.

```sh
pnpm install          # pnpm 12.29.0, minimumReleaseAge 1440 (set in pnpm-workspace.yaml)
pnpm bundle           # bin/: the program a customer installs, in a few plain JavaScript files (`pnpm build` writes dist/ for type output)
npm install -g agent-browser@0.27.0     # the browser layer; the parser is verified against this version
export CHROME_PATH=/path/to/chromium AGENT_BROWSER_EXECUTABLE_PATH=/path/to/chromium
node bin/hoike-runner.mjs --help
```

Or use the container image, which bundles Chromium and agent-browser and runs as a non-root user:

```sh
docker build -t hoike/runner .
```

arm64 is built and run. amd64 builds from the same file but has not been verified on a real x86 machine.

## `hoike-runner mcp`

Claude starts it and talks to it over standard input and output (add it to your MCP client's configuration as a stdio server running `node bin/hoike-runner.mjs mcp`). There is no token and no listening address, so a page under test cannot call it.

```sh
hoike-runner mcp [--dir <folder>]      # default folder: .hoike (or HOIKE_DIR)
```

Tools: `open`, `look`, `act`, `check`, `inspect`, `run_script`, `raw_command`, `undo`, `save_journey`, `replay`, `list_journeys`, `close`.

Files, all in the folder you chose:

- `journeys/<name>.json`: saved journeys. Meant to be committed.
- `runs/<time>/`: `result.json`, pictures and a readable `report.html`. These can hold private pictures, so the runner writes a `.gitignore` for `runs/`.

In a container, `localhost:<port>` on your computer is passed on for the ports in `HOIKE_HOST_PORTS` (default `3000`), and nothing else of the computer is reachable. On Linux, start the container with `--add-host=host.docker.internal:host-gateway`. An app that listens only on IPv6 `localhost` must be started with `--host 127.0.0.1` (or `0.0.0.0`).

## `hoike-runner serve`

Runs continuously, claims jobs from a Hoʻike server and reports events. Outbound HTTPS only.

| Variable | Meaning |
| --- | --- |
| `HOIKE_URL` | Address of the Hoʻike server. Required. |
| `HOIKE_RUNNER_KEY_FILE` or `HOIKE_RUNNER_KEY` | The runner key (starts with `hoike_rnk_`). Prefer a mounted file. Never printed. |
| `HOIKE_RUNNER_TYPE` | `hosted` makes the runner stricter: it refuses to start without `HOIKE_EGRESS_PROXY`. |
| `HOIKE_EGRESS_PROXY` | Proxy all browser traffic goes through. |
| `HOIKE_RUNNER_CONCURRENCY` | Jobs at once. |
| `HOIKE_SECRETS_FILE`, `HOIKE_SECRET_<NAME>` | Test passwords by name (see below). |
| `HOIKE_RUNNER_SETTINGS` | Path of the settings file (see below). |
| `HOIKE_HOST_PORTS` | Ports of `localhost` passed on to the host, inside a container. |

A hosted runner (`HOIKE_RUNNER_TYPE=hosted`) also refuses to start if its key file is missing, unreadable, or readable by every user (use mode 0400).

Exit codes: `78` bad or missing settings, `77` the key was refused.

## Safety rules

These hold in both modes. A page, a script or a raw command cannot get around them.

- **Where it goes.** Only `localhost` opens by itself. Any other address is asked about once, as **test site** or **live site**, and remembered in the settings file. Until it is answered, the site is not opened.
- **Live sites are look-only.** Click and type to look around; scripts and raw commands are refused and nothing is saved.
- **No writes by default.** A POST, PUT, PATCH or DELETE from the page is refused and reported. Looking, following links, typing and filling forms work.
- **`open` writes.** Writes go through only when the site is marked a test site, you pass `writes: "open"`, **and** `allowOpenWrites` is true in the runner's own settings. Writes are listed in the result and never cleaned up.
- **Unattended writes from a server.** A job from a server may write only when you allow it per site: the site is marked `test` and has `"unattendedWrites": true`, no host of the job is marked `live`, the runner is your own (a hosted runner never writes), and the job is a journey. Otherwise the job is refused with the setting and site named. Absent means no.
- **One site.** The browser stays on the origins you opened. Production hosts you list are never opened.
- **Private addresses.** A hosted runner refuses private and internal addresses (an address check plus the egress proxy). Only a customer's own runner may reach them.
- **Secrets are typed by name.** Steps say `{{secret.owner_password}}`; the runner looks the value up at the keystroke and removes it from logs, results and text data. A secret is never read back or written to a file. Passwords never come from the model or from a job.
- **Scrubbing.** Cookies, storage values, request and response bodies and raw network recordings never leave the runner. Pictures and page text do; scrubbing does not blur pictures.

### Settings file

Kept on your computer and never sent anywhere. Default path: `$XDG_CONFIG_HOME/hoike-runner/settings.json` (or `~/.config/hoike-runner/settings.json`); override with `HOIKE_RUNNER_SETTINGS`.

```json
{
  "sites": [
    { "origin": "https://staging.example.com", "marking": "test", "unattendedWrites": false },
    { "origin": "https://www.example.com", "marking": "live" }
  ],
  "allowOpenWrites": false,
  "productionHosts": ["www.example.com"]
}
```

- `sites`: the answer for each site, `"test"` or `"live"`.
- `allowOpenWrites`: permission for `open` writes on sites marked `test`. Default `false`. It never allows a job from a server.
- `unattendedWrites` (on a site): journeys sent by a server may change data on this test site with nobody watching. Default `false`; a file from before this setting reads as `false`.
- `productionHosts`: hosts that stay refused whatever a site is marked.

A settings file that exists but cannot be read is a problem to fix, never "no settings": every address but localhost is refused until it is.

### Named secrets

```json
{ "owner_email": "owner@example.com",
  "owner_password": { "value": "…", "origins": ["https://staging.example.com"] } }
```

Mount that as `HOIKE_SECRETS_FILE`, or set `HOIKE_SECRET_OWNER_PASSWORD=…`. Names are lower-case letters, digits and `_`. A value shorter than the minimum length is refused, because it could not be kept out of results. Logs carry names only. Nothing secret belongs in an image.

## Development

```sh
pnpm typecheck
pnpm test          # unit tests; real-browser tests are opt-in
HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/medium/browser/layout.integration.test.ts
```

`src/boundary.test.ts` checks that the package imports only what its `package.json` names. Test fixtures under `test/fixtures` are made-up pages, and the keys, passwords and addresses in tests are fake.

The image check scripts in `scripts/` (`check-image.sh`, `check-forwarder.mjs`) verify a built image: non-root, no secret inside, and the `localhost` forwarder reaches only the ports you listed.
