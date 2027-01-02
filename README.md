# Hoʻike runner

`@hoike/runner` is the browser engine behind [Hoʻike](https://hoike.ai), a QA tool for web apps. It opens your app in a real browser (Chromium, driven through [agent-browser](https://www.npmjs.com/package/agent-browser)), runs recorded **journeys** step by step, crawls pages, measures them (accessibility with axe-core, layout, web vitals), and scrubs what it saw before anything is written or sent.

It has no database and no storage. It can run:

- **On your laptop, with no account.** Claude (or any MCP client) starts `hoike-runner mcp` and tests your app; journeys and reports are plain files.
- **Next to your app, for Hoʻike.** `hoike-runner setup` is one command: it signs in through your browser, sets the runner up to run in the background and test the app running on your computer, and adds Hoʻike to Claude Code. See below.
- **As a worker.** `hoike-runner serve` asks a Hoʻike server for work over outbound HTTPS and reports results. Neither mode opens a listening port (`hoike-runner start --watch`, off by default, opens one on this computer only).

License: Apache-2.0 (see `LICENSE`). Third-party notices: `NOTICE`. Security reports: `SECURITY.md`.

## Set up Hoʻike in your project

You need Node 22 or newer, git, and Google Chrome (or Chromium); Claude Code too, for the agent part. Hoʻike's Welcome page gives you this command with your product filled in. Run it in a terminal on macOS or Linux, in your project's folder:

```sh
npx -y -p agent-browser@0.45.1 -p https://codeload.github.com/hoike-ai/hoike-runner/tar.gz/main \
  hoike-runner setup \
  --hoike 'https://app.hoike.ai' \
  --product 'your-product'
```

`setup`:

1. Signs this computer in: it shows a short code and the address where you enter it (`https://app.hoike.ai/device`), and opens it in this computer's browser if there is one. Approve it in Hoʻike for that product, from any computer or phone: this one needs no browser, so it works over SSH too. Nothing secret is pasted or typed. The same approval covers the runner and Claude Code.
2. If your app runs on this computer or your network, keeps the runner key Hoʻike gives it in `~/.config/hoike-runner/keys/` (or under `$XDG_CONFIG_HOME`), readable by you only. It is never printed, and it is never in your project.
3. Adds Hoʻike's MCP server to Claude Code for this folder only (local scope, in your own Claude Code settings, never in the project), with an access token for that one product as its `Authorization` header. Claude Code then never runs a sign-in of its own, and its tools work on that product. The token is handed to `claude mcp add-json` on its standard input, so it is never printed and never in a process list. It acts as the person who approved, lasts 90 days, and is listed in Hoʻike under Settings › Connections as "Claude Code on <this computer's name>", where you can revoke it. When it runs out or is revoked, run setup again. It also writes the current Hoʻike skill to `~/.claude/skills/hoike/SKILL.md` (or under `$CLAUDE_CONFIG_DIR`), over the one that is there. Without Claude Code, setup asks for no token and says to run it with `--agent-only` where Claude Code is.
4. Adds the product to this computer's one runner and starts it, so it keeps going after the terminal closes and comes back after a restart, when you log in. One runner serves every product set up on the computer, from any Hoʻike (a local one too): each product keeps its own key and app address, its own connection to its Hoʻike, and its own secrets, and they share one limit on jobs at once (`HOIKE_RUNNER_CONCURRENCY`, default 1). Setup for a second product adds it to the runner's config (`~/.config/hoike-runner/runner.json`) and starts the runner again once; it never makes a second runner. On macOS the runner is a LaunchAgent (`~/Library/LaunchAgents/ai.hoike.runner.plist`); on Linux a systemd user unit (`~/.config/systemd/user/hoike-runner.service`). The service runs `hoike-runner start` and names no key: the runner reads each product's key from its file. Where `systemctl --user` isn't available (or no service can be registered), setup says so and runs it as a background process, which a restart ends. `hoike-runner status` lists every product it serves, with its Hoʻike, app address and when it last asked for work, and says whether it runs, whether it is registered and whether auto-update is on. `hoike-runner stop` stops it and unregisters it; `hoike-runner stop --product <key>` stops serving that product alone (setup for it again serves it again). Its log is `~/.config/hoike-runner/logs/runner.log`, each line starting with the product it is about. On Linux, to have it start at boot without anyone logging in: `loginctl enable-linger`.

   A computer set up when each product had a runner of its own (`ai.hoike.runner.<name>.plist`, `hoike-runner-<name>.service`) is moved to the one runner the next time setup or `hoike-runner update` runs, or when an old runner starts as this release: the products and their keys go into the one config (no key is lost or changed), the one runner starts, and only then are the old services taken away.
5. Shows that it works. The runner opens your app and setup says how long that took, or why it couldn't, with one thing to try: your app isn't answering, there is no working browser, or something else. Then it offers a first visitor journey, which opens your public pages as somebody who isn't signed in and changes nothing, gives you the link to watch it, and says how it ended.

It ends by asking you to restart your coding agent in this folder, once: an agent reads its connections only when it starts.

**Without a terminal** (an agent or a script runs it), setup asks nothing: it runs the visitor journey, and writes the outcome to standard output as one line of JSON. `reach` says whether the address opened, `visitorJourney` how the journey ended (with `asked: false` and `changesData: false`), and `next` what to do now. Everything else it says goes to standard error. It exits with 0 when all of it worked, and 1 when there is something to fix.

**Claude Code on one computer, your app on another.** Run the same command on each, with one flag:

- `--agent-only` on the computer with Claude Code: steps 1 and 3 (no runner, no runner key).
- `--runner-only` on the computer next to your app: steps 1, 2, 4 and 5 (Claude Code is left alone).

The product's name and your app's address come from your Hoʻike account. Setup takes them from there each time it runs, and the runner asks again every half minute while it runs: change the address in Hoʻike, and it says "The address is now http://localhost:5300 (was :5299)." and tests that one, with no new sign-in.

Running it again is safe: it keeps the key it has (unless the key file can be read by others, or Hoʻike no longer takes it; then it signs in again), leaves a running runner alone, replaces the service if the command it runs has changed, and never adds a second one. Claude Code's token is kept while Claude Code still connects with it for the same product; otherwise setup signs in again for a new one. A new sign-in revokes no token: one you no longer use can be revoked in Hoʻike, Settings › Connections.

In another folder, `setup` without `--product` asks you to approve the computer again, and if you pick a product it already has a working key for, it keeps that key: no new one is made. To say which keys it has, it sends Hoʻike their SHA-256 hashes, never the keys.

The service gets `PATH` and the Chrome, settings, certificate and `HOIKE_SECRETS_FILE` paths from the terminal setup ran in, but not `HOIKE_SECRET_<NAME>` values: put test passwords in a secrets file (see below). On the computer that runs a runner, setup also keeps its own copy of the runner and of agent-browser in `~/.config/hoike-runner/app`, which the service runs, and puts a `hoike-runner` command in `~/.local/bin` (or npm's global bin folder). So `hoike-runner status`, `stop`, `secrets` and `uninstall` need no `npx` line. If that folder is not on your `PATH`, setup says the line to add. Running setup again with a newer version replaces the copy.

**Updates:** the runner keeps itself up to date. When Hoʻike's current runner release differs from the one installed, the runner installs it between jobs, the way setup does, and starts again as the new version. It installs only this repository's tarball of a full commit (`https://codeload.github.com/hoike-ai/hoike-runner/tar.gz/<40 hex characters>`), only after GitHub's public API says that this repository's branch `release/<number>` is at that commit (a fork has none here), and only when the downloaded package's `hoikeRunner` names the source and the number Hoʻike named; it never takes an address or an agent-browser version from anything else. It never installs a release older than the one it runs (each release is numbered by when it was made: one numbered lower is refused, whichever Hoʻike offers it). It updates only when no product has a job running, after a moment's random wait, and only one update runs on a computer at a time. If an update doesn't install, or GitHub can't be reached or says it asked too often, the runner says why in its log and in Hoʻike (Runners: "Needs an update", with the reason), and tries again, waiting longer each time, up to an hour. It does so even once Hoʻike no longer accepts its version: it gets no work then, but it doesn't stop. The release it replaced is kept: if the new one stops twice before it ever asks Hoʻike for work, the runner goes back to the one before, says so in its log, and doesn't install that release again. Auto-update is the computer's setting, for every product: `hoike-runner setup --product <key> --no-auto-update` turns it off (`--auto-update` turns it on again; `hoike-runner status` shows which). With it off, the runner keeps working while Hoʻike still accepts its version and says "update available" in its log; `hoike-runner update` then does the whole update in one step, whether auto-update is on or not.

## Uninstall

**Move the runner elsewhere:** `hoike-runner uninstall`. It stops and removes the runner's services, revokes its keys, and deletes its settings, saved sessions, secrets file and secure-store passwords. Claude Code is left as it is, and Hoʻike keeps your product, environments, journeys and results. It ends with the command to run on the other computer.

**Start over, for testing:** `hoike-runner uninstall --everything`, in your project's folder. The same, and it also removes Claude Code's `hoike` entry for that folder, revokes the token setup gave it, and deletes `./.hoike/` (including journeys saved there). Nothing is deleted on Hoʻike's side.

**One product only:** `hoike-runner uninstall --product <key>`. The runner stops serving that product, and its key is revoked and deleted; the runner goes on for the other products (with none left, it is stopped and its service taken away). Secrets, saved sessions and the installed runner stay, for the others.

All of them list what they will remove and ask first; `--yes` skips the question (needed without a terminal). `--keep-secrets` keeps the secrets file and passwords. If Hoʻike can't be reached, the keys are deleted here and it says where to revoke them.

## Start the runner yourself, with a key

You need Node 22 or newer, git, Google Chrome (or Chromium), and your app running. Hoʻike's Runners page gives you this command with your key and addresses filled in. Paste it into a terminal on macOS or Linux:

```sh
HOIKE_RUNNER_KEY='hoike_rnk_your_key' \
npx -y -p agent-browser@0.45.1 -p https://codeload.github.com/hoike-ai/hoike-runner/tar.gz/main \
  hoike-runner start \
  --hoike 'https://your-hoike-address' \
  --app 'http://localhost:3000'
```

That installs the runner from this repository with the agent-browser version it is verified against, and starts it. It uses the Chrome you already have (set `CHROME_PATH` if it is somewhere unusual), says what is missing if anything is, and takes no work until your app answers at `--app`. Leave the window open while you want tests to run; Ctrl+C stops it, and the same command starts it again.

The key is read from `HOIKE_RUNNER_KEY`, or from a file named by `HOIKE_RUNNER_KEY_FILE` if you would rather not have it in your shell history. It is never printed. The connection is outbound only; nothing on your computer is opened to the internet.

To watch the runs in a browser on this computer, add `--watch`: the runner prints an address, and the page there shows each run's pictures, with secrets blacked out. No picture leaves your computer by that page, and nothing can be done from it.
Any program run by you on this computer that learns the address can watch, so treat it like a password; a new one is made at each start.
If setup already runs a runner in the background, `hoike-runner stop` it first, then run `hoike-runner start --watch`.

## Install from source

For `mcp`, `serve` or development. Requires Node 22 or newer and a Chromium or Chrome install.

```sh
pnpm install          # pnpm 12.29.0, minimumReleaseAge 1440 (set in pnpm-workspace.yaml)
pnpm bundle           # bin/: the program a customer installs, in a few plain JavaScript files (`pnpm build` writes dist/ for type output)
npm install -g agent-browser@0.45.1     # the browser layer; the parser is verified against this version
export CHROME_PATH=/path/to/chromium AGENT_BROWSER_EXECUTABLE_PATH=/path/to/chromium
node bin/hoike-runner.mjs --help
```

Or use the container image, which bundles Chromium and agent-browser and runs as a non-root user:

```sh
docker build -t hoike/runner .
```

arm64 is built and run. amd64 builds from the same file but has not been verified on a real x86 machine.

## Run journeys from your pipeline

`hoike-runner run` asks Hoʻike to run your journeys on an environment and, with `--wait`, ends with their verdict. Put it after your deploy. In GitHub Actions:

```yaml
jobs:
  hoike:
    needs: deploy
    runs-on: ubuntu-latest
    permissions:
      id-token: write
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Run the journeys
        run: |
          npx -y -p https://codeload.github.com/hoike-ai/hoike-runner/tar.gz/main \
            hoike-runner run --product 'your-product' --environment 'Staging' --wait
```

The job proves which repository it is with its own identity token, for a repository listed in Hoʻike's Settings › Connections. For any other repository, leave out `permissions` and give the step the product's CI signing secret as `HOIKE_CI_SECRET`.

In GitLab, with the signing secret as a masked CI/CD variable named `HOIKE_CI_SECRET`:

```yaml
hoike:
  stage: .post
  image: node:22
  script:
    - |
      npx -y -p https://codeload.github.com/hoike-ai/hoike-runner/tar.gz/main \
        hoike-runner run --product 'your-product' --environment 'Staging' --wait
```

Anywhere else, with Node 22 or newer and `HOIKE_CI_SECRET` set:

```sh
npx -y -p https://codeload.github.com/hoike-ai/hoike-runner/tar.gz/main \
  hoike-runner run --product 'your-product' --environment 'Staging' --wait
```

It exits 0 when every journey passed, 1 when a journey failed, and 2 when there is no verdict: the run could not finish, Hoʻike could not be reached, or the setup needs fixing. With `--allow-unavailable` an outage passes with a warning; a failed journey still exits 1. `hoike-runner run --help` lists the other options.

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

Exit codes: `78` bad or missing settings, `77` the key was refused. The service setup installs starts the runner again a minute after any end but a stop you asked for or a refused key.

## Safety rules

These hold in both modes.

- **Where it goes.** Only `localhost` opens by itself. Any other address is asked about once, as **test site** or **live site**, and remembered in the settings file. Until it is answered, the site is not opened.
- **Live sites are look-only.** Click and type to look around; scripts and raw commands are refused and nothing is saved.
- **No writes by default.** The runner blocks changes sent by unsafe methods: a POST, PUT, PATCH or DELETE from the page to the app is refused and reported, except a GraphQL call with queries only, a call you listed as only reading, and a sign-in's own request. No service worker starts. An app that changes data on a GET, or over a WebSocket, is not stopped, and neither is a script step that sets out to get around this. Looking, following links, typing and filling forms work.
- **`open` writes.** Writes go through only when the site is marked a test site, you pass `writes: "open"`, **and** `allowOpenWrites` is true in the runner's own settings. Writes are listed in the result and never cleaned up.
- **Unattended writes from a server.** A job from a server may write only when you allow it per site: the site is marked `test` and has `"unattendedWrites": true`, no host of the job is marked `live`, the runner is your own (a hosted runner never writes), and the job is a journey. Otherwise the job is refused with the setting and site named. Absent means no.
- **One site.** The browser stays on the origins you opened. Hosts you list as refused are never opened.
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
  "refusedHosts": ["www.example.com"]
}
```

- `sites`: the answer for each site, `"test"` or `"live"`.
- `allowOpenWrites`: permission for `open` writes on sites marked `test`. Default `false`. It never allows a job from a server.
- `unattendedWrites` (on a site): journeys sent by a server may change data on this test site with nobody watching. Default `false`; a file from before this setting reads as `false`.
- `refusedHosts`: hosts that stay refused whatever a site is marked. A file that calls it `productionHosts`, its old name, still works.

A settings file that exists but cannot be read is a problem to fix, never "no settings": every address but localhost is refused until it is.

### Named secrets

```json
{ "owner_password": { "value": "…", "origins": ["https://staging.example.com"] },
  "admin_password": { "value": "…", "origins": ["https://staging.example.com", "https://login.example-idp.com"] } }
```

Mount that as `HOIKE_SECRETS_FILE`, or set `HOIKE_SECRET_OWNER_PASSWORD=…` with `HOIKE_SECRETS_SITES=https://staging.example.com` (the sites, separated by spaces, that values given as variables are typed on). Names are lower-case letters, digits and `_`. A value shorter than the minimum length is refused, because it could not be kept out of results. Logs carry names only. Nothing secret belongs in an image. A file named by `HOIKE_SECRETS_FILE` must be yours (or root's) and readable by you only (`chmod 600`), or the runner refuses it; `secrets set` refuses to write one in a folder others can change.

When Hoʻike makes a test account by your own sign-up journey, the runner makes its password and writes it to the secrets file (or the computer's secure store) before anyone signs up. In a container that needs a small volume that lasts: mount a folder of it, put a file that holds `{}` there (`chmod 600`, the runner's own user), name it with `HOIKE_SECRETS_FILE`, and let every replica that uses the same key share it. A mounted secret, a folder in memory and the container's own files don't last, so there the runner refuses and says so, and nobody signs up.

On your computer, `hoike-runner secrets set --role <role> --product <key>` shows the sites the role signs in on, asks whether to type its values there, then takes each value at a prompt that doesn't show it. `hoike-runner secrets set <name>` does the same for one value. It keeps the value in the computer's own secure store where there is one: the macOS Keychain, the Windows Credential Manager or the Linux Secret Service. The file then holds only the name, where the value is kept, and its sites. On a server or in a container with no store, with `HOIKE_SECRETS_FILE`, or with `HOIKE_SECRETS_STORE=file`, the value goes in the file (mode 600), as before. `hoike-runner secrets list` shows each name, which one holds it and where it may be typed, never a value. `hoike-runner secrets unset <name>` deletes one.

To save every role's values at once, for Local and Test environments, keep them in a file and name it:

```sh
hoike-runner secrets set --product books --from-file ./test-accounts.env
```

The file has one `KEY=value` a line, as a `.env` file does. The key is the value's name in capitals: `admin_password` reads `ADMIN_PASSWORD`. Quotes around a value are taken off, lines that start with `#` and keys no role needs are passed over. Each value is saved for its environment alone. The command prints names only, sends nothing to Hoʻike, and leaves the file as it is, so keep that file out of version control. It never saves a value for Production: a person types those at the prompt. It says which values it replaced, and prints the line that deletes each one it saved, such as `hoike-runner secrets unset admin_password --environment Local`. What a replaced value was before doesn't come back.

Where your Admins approve what agents change, it asks yes or no at the terminal first. That is a prompt, not a control: any program that runs under your account could answer it, or write the runner's files itself.

The secure store keeps a value from other users of this computer. It does not keep it from other programs you run as yourself: anything running under your account can ask the store for it, and on macOS the Keychain may let it through without asking. Run only programs you trust under the account that runs the runner, or give the runner an account of its own.

Text written in a journey step is never one of your saved values. A step whose text holds one, in any field, a raw command or a script, is refused before anything is typed, with the same words every time: "this text can't be typed here; use {{secret.<name>}} for passwords". The refusal never says which value, or whether it was one.

**Sign in once, then reuse the session.** The runner signs in once per role and site, and saves the browser's signed-in cookies, local storage and IndexedDB beside the secrets (mode 600, in a folder only you can read). Later jobs load it, and the recipe's own "signed in" check must pass before it is trusted. When it doesn't, the runner signs in again, once. The session is saved again after each job, and jobs with the same role on the same site take turns, so apps whose refresh tokens work only once stay signed in. Only what belongs to your app's own sites, and to the sign-in sites you confirmed, is saved or loaded. If your app keeps something a browser won't let be copied, such as a locked key, or a file, nothing is saved: the runner's log says what it was, and the role signs in on every job. A saved session is as good as a password. It never leaves this computer, except to sign in to those same sites. It is deleted when one of its secrets is set again or unset, or its role is retired. `hoike-runner secrets clear-sessions` deletes them all.

**Where a value is typed.** On Production, a value is typed only on its `origins`: the sites you said yes to on this computer.

On a Local or Test environment, Hoʻike also accepts some sites without asking you: those on the domain of an address a person gave for a Local or Test environment and, where the environment's own address is on this computer (`localhost`), any site on this computer. On a domain where a sign-in provider gives anyone a site of their own, only the exact host a person gave is accepted. A site an agent named is on none of these unless it belongs there. A value you confirmed for a Production site (one that is retired or has moved, too), or that more than one product uses, still waits for your yes.

A value named as a password, such as `admin_password`, is typed only into a password field, whatever the step says.

An environment's address in Hoʻike, or the sites of a saved sign-in, can change later. That alone never lets a value be typed on any other site. A job that needs a site that is neither accepted nor confirmed ends before any browser opens, and its error names the site and the one command that shows it and asks you:

```sh
hoike-runner secrets confirm --role admin --product books
```

It asks for no value. Check that the site is your own app or your own sign-in page before you say yes.

**Protected previews.** Some hosting services put their own sign-in page in front of a preview. An admin names, in Hoʻike, the header that opens it (such as `x-vercel-protection-bypass`) and the name of a secret; the value stays on this computer:

```sh
hoike-runner secrets set preview_bypass
```

The runner sends it as that header to the preview's own origin, over https, and to no other site. It is taken out of logs and results, and a page that shows it is kept in no picture. It goes only to a preview you confirmed; the refusal gives the line that shows it and asks. This needs macOS or Linux.

## Development

```sh
pnpm typecheck
pnpm test          # unit tests; real-browser tests are opt-in
HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/medium/browser/layout.integration.test.ts
```

`src/boundary.test.ts` checks that the package imports only what its `package.json` names. Test fixtures under `test/fixtures` are made-up pages, and the keys, passwords and addresses in tests are fake.

The image check scripts in `scripts/` (`check-image.sh`, `check-forwarder.mjs`) verify a built image: non-root, no secret inside, and the `localhost` forwarder reaches only the ports you listed.
