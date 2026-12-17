import { spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

// The computer's own secure store (PW1): the macOS Keychain, the Windows Credential Manager or the Linux Secret Service, reached through the command each system ships with
// (`security`, PowerShell, `secret-tool`), so the runner carries no native module. A value goes to the command on its standard input, never on its command line, so it is in no
// process list. The secrets file then holds the name, where its value is kept, and its sites; never the value.
// The file (mode 600) stays the fallback: on a server or in a container with no store, with HOIKE_SECRETS_FILE, or with HOIKE_SECRETS_STORE=file.

export const STORE_KINDS = ['keychain', 'credential-manager', 'secret-service'] as const;
export type StoreKind = (typeof STORE_KINDS)[number];

/** Each store's name, as a person calls it. */
export const STORE_NAMES: Record<StoreKind, string> = { keychain: 'the macOS Keychain', 'credential-manager': 'the Windows Credential Manager', 'secret-service': 'the Secret Service (keyring)' };

/** The service every value is kept under. The account is the secret's name. */
export const SERVICE = 'hoike-runner';

export interface SecureStore {
  kind: StoreKind;
  /** The value, or undefined when the store has none by that name. Throws when the store can't be asked. */
  get(name: string): string | undefined;
  /** Throws when it could not be kept. */
  set(name: string, value: string): void;
  /** Nothing when there is none. */
  delete(name: string): void;
}

/** The store failed. The message names the store and the secret, and quotes nothing the command said: that could hold the value. */
export class SecureStoreError extends Error {
  constructor(message: string) { super(message); this.name = 'SecureStoreError'; }
}

/**
 * The command at `bin` in a folder of `env.PATH`, or undefined. Looked up here, and run by its whole path: with no PATH given, a child process would fall back to the system's own
 * folders, and a test's environment must never reach the real store.
 */
export function onPath(bin: string, env: NodeJS.ProcessEnv): string | undefined {
  const path = env['PATH'] ?? env['Path'];
  if (path === undefined || path.trim() === '') return undefined;
  for (const dir of path.split(delimiter)) {
    if (dir === '') continue;
    const at = join(dir, bin);
    try { accessSync(at, constants.X_OK); return at; } catch { /* the next */ }
  }
  return undefined;
}

type Run = (bin: string, args: readonly string[], input?: string) => { status: number; stdout: string; stderr: string };

const runner = (env: NodeJS.ProcessEnv): Run => (bin, args, input) => {
  const r = spawnSync(bin, args, { env, input: input ?? '', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 20_000, windowsHide: true });
  return { status: typeof r.status === 'number' ? r.status : -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

/** The child's environment: enough to find its own files (HOME, the session bus), nothing of the runner's own. */
const childEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('HOIKE_')));

/**
 * The store this computer has, when the runner should keep values in it: none with HOIKE_SECRETS_FILE (the file was named) or HOIKE_SECRETS_STORE=file, and none where the
 * system's command isn't on PATH (a server, a container).
 */
export function secureStoreFor(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): SecureStore | undefined {
  if ((env['HOIKE_SECRETS_FILE'] ?? '').trim() !== '' || (env['HOIKE_SECRETS_STORE'] ?? '').trim().toLowerCase() === 'file') return undefined;
  const kind: StoreKind | undefined = platform === 'darwin' ? 'keychain' : platform === 'win32' ? 'credential-manager' : platform === 'linux' ? 'secret-service' : undefined;
  return kind === undefined ? undefined : storeOf(kind, env);
}

/** The store of `kind`, to read a value the secrets file says is kept there. Undefined when its command is not on PATH. */
export function storeOf(kind: StoreKind, env: NodeJS.ProcessEnv): SecureStore | undefined {
  const run = runner(childEnv(env));
  if (kind === 'keychain') {
    const bin = onPath('security', env);
    return bin === undefined ? undefined : keychain(bin, run);
  }
  if (kind === 'secret-service') {
    const bin = onPath('secret-tool', env);
    // Without a session bus there is no keyring to talk to (an SSH login, a container).
    return bin === undefined || (env['DBUS_SESSION_BUS_ADDRESS'] ?? '') === '' ? undefined : secretService(bin, run);
  }
  const bin = onPath('powershell.exe', env) ?? onPath('pwsh.exe', env) ?? onPath('pwsh', env);
  return bin === undefined ? undefined : credentialManager(bin, run);
}

const failed = (kind: StoreKind, what: string, name: string): SecureStoreError => new SecureStoreError(`${STORE_NAMES[kind]} could not ${what} ${name}.`);

/** macOS: `security`. A value goes in as hex through `security -i` on standard input, and comes back from `find-generic-password -g` on standard error. */
function keychain(bin: string, run: Run): SecureStore {
  const get = (name: string): string | undefined => {
    const r = run(bin, ['find-generic-password', '-a', name, '-s', SERVICE, '-g']);
    if (r.status === 44) return undefined; // "The specified item could not be found in the keychain."
    if (r.status !== 0) throw failed('keychain', 'read', name);
    const value = keychainPassword(r.stderr);
    if (value === undefined) throw failed('keychain', 'read', name);
    return value;
  };
  return {
    kind: 'keychain',
    get,
    set(name, value) {
      const hex = Buffer.from(value, 'utf8').toString('hex');
      const r = run(bin, ['-i'], `add-generic-password -U -a ${name} -s ${SERVICE} -X ${hex}\n`);
      // `security -i` can answer 0 when the command inside failed: what is there now is the proof.
      let back: string | undefined;
      try { back = get(name); } catch { back = undefined; }
      if (r.status !== 0 || back !== value) throw failed('keychain', 'keep', name);
    },
    delete(name) {
      const r = run(bin, ['delete-generic-password', '-a', name, '-s', SERVICE]);
      if (r.status !== 0 && r.status !== 44) throw failed('keychain', 'delete', name);
    },
  };
}

/**
 * The password in what `security find-generic-password -g` writes to standard error: `password: "text"` when it is printable, `password: 0x<hex>  "<escaped>"` when it is not.
 * The hex is the exact bytes, so it wins.
 */
export function keychainPassword(stderr: string): string | undefined {
  const line = stderr.split('\n').find((l) => l.startsWith('password: '));
  if (line === undefined) return undefined;
  const rest = line.slice('password: '.length);
  const hex = /^0x([0-9A-Fa-f]+)(?:\s|$)/.exec(rest);
  if (hex !== null) return Buffer.from(hex[1]!, 'hex').toString('utf8');
  const first = rest.indexOf('"');
  const last = rest.lastIndexOf('"');
  return first === 0 && last > first ? rest.slice(1, last) : undefined;
}

/** Linux: `secret-tool`, which reads a value to store from standard input and prints one it finds. */
function secretService(bin: string, run: Run): SecureStore {
  const attrs = (name: string): string[] => ['service', SERVICE, 'account', name];
  return {
    kind: 'secret-service',
    get(name) {
      const r = run(bin, ['lookup', ...attrs(name)]);
      if (r.status !== 0) {
        if (r.stdout === '' && r.stderr === '') return undefined; // not found: it exits 1 and says nothing
        throw failed('secret-service', 'read', name);
      }
      return r.stdout.replace(/\r?\n$/, '');
    },
    set(name, value) {
      const r = run(bin, ['store', `--label=${SERVICE}: ${name}`, ...attrs(name)], value);
      if (r.status !== 0) throw failed('secret-service', 'keep', name);
    },
    delete(name) { run(bin, ['clear', ...attrs(name)]); },
  };
}

/** Windows: the Credential Manager's own calls (CredRead, CredWrite, CredDelete), from PowerShell. Values travel as base64 on standard input and output. */
const CRED_PS = `$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class HoikeCred {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct C { public int Flags; public int Type; public string TargetName; public string Comment; public long LastWritten; public int BlobSize; public IntPtr Blob; public int Persist; public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CredReadW(string t, int type, int flags, out IntPtr c);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CredWriteW(ref C c, int flags);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CredDeleteW(string t, int type, int flags);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr p);
  public static string Read(string t) { IntPtr p; if (!CredReadW(t, 1, 0, out p)) { if (Marshal.GetLastWin32Error() == 1168) return ""; throw new Exception("read"); } try { C c = (C)Marshal.PtrToStructure(p, typeof(C)); byte[] b = new byte[c.BlobSize]; Marshal.Copy(c.Blob, b, 0, c.BlobSize); return "v" + Convert.ToBase64String(b); } finally { CredFree(p); } }
  public static void Write(string t, string user, string b64) { byte[] b = Convert.FromBase64String(b64); C c = new C(); c.Type = 1; c.TargetName = t; c.UserName = user; c.Persist = 2; c.BlobSize = b.Length; c.Blob = Marshal.AllocHGlobal(b.Length); try { Marshal.Copy(b, 0, c.Blob, b.Length); if (!CredWriteW(ref c, 0)) throw new Exception("write"); } finally { Marshal.FreeHGlobal(c.Blob); } }
  public static void Delete(string t) { if (!CredDeleteW(t, 1, 0) && Marshal.GetLastWin32Error() != 1168) throw new Exception("delete"); }
}
'@
$op = $args[0]; $t = '${SERVICE}:' + $args[1]
if ($op -eq 'get') { [Console]::Out.Write([HoikeCred]::Read($t)) }
elseif ($op -eq 'set') { [HoikeCred]::Write($t, $args[1], [Console]::In.ReadToEnd().Trim()) }
else { [HoikeCred]::Delete($t) }`;

function credentialManager(bin: string, run: Run): SecureStore {
  const ps = (op: string, name: string, input?: string): { status: number; stdout: string } =>
    run(bin, ['-NoProfile', '-NonInteractive', '-Command', `& { ${CRED_PS} } ${op} ${name}`], input);
  return {
    kind: 'credential-manager',
    get(name) {
      const r = ps('get', name);
      if (r.status !== 0) throw failed('credential-manager', 'read', name);
      const out = r.stdout.trim();
      return out.startsWith('v') ? Buffer.from(out.slice(1), 'base64').toString('utf8') : undefined;
    },
    set(name, value) {
      if (ps('set', name, Buffer.from(value, 'utf8').toString('base64')).status !== 0) throw failed('credential-manager', 'keep', name);
    },
    delete(name) {
      if (ps('delete', name).status !== 0) throw failed('credential-manager', 'delete', name);
    },
  };
}
