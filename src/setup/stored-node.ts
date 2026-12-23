import { readFileSync } from 'node:fs';

// The path of Node that setup wrote into the `hoike-runner` command and the service file. A version manager that removes that version stops both, so `status` checks it.

const xmlText = (s: string): string => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** The Node path one of those files names, whichever kind it is. */
function nodeIn(text: string): string | undefined {
  // The command (`setup/app.ts`): exec '<node>' '<script>' "$@"
  const command = /^exec '((?:[^']|'\\'')*)' /m.exec(text)?.[1];
  if (command !== undefined) return command.replace(/'\\''/g, "'");
  // launchd (`setup/service.ts`)
  const plist = /<key>ProgramArguments<\/key>\s*<array><string>([^<]*)<\/string>/.exec(text)?.[1];
  if (plist !== undefined) return xmlText(plist);
  // systemd
  const unit = /^ExecStart="((?:[^"\\]|\\.)*)"/m.exec(text)?.[1];
  return unit?.replace(/\\(.)/g, '$1').replace(/%%/g, '%').replace(/\$\$/g, '$');
}

/** The Node paths those files name, each once. A file that isn't there or names none is left out. */
export function storedNodes(files: readonly string[]): string[] {
  const found = files.flatMap((file) => {
    try { return nodeIn(readFileSync(file, 'utf8')) ?? []; } catch { return []; }
  });
  return [...new Set(found)];
}
