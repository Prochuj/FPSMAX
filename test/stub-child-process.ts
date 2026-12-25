import { promisify } from 'node:util';

/** Every command the services tried to run; answer() supplies stdout or throws. */
export const calls: string[] = [];
export const control = { answer: (_cmd: string): string => '' };
/** Fake registry: "key|name" -> value (DWORD/SZ, always as a string). */
export const registry = new Map<string, { type: string; value: string }>();

function reg(a: string[]): string {
  const name = a.includes('/ve') ? '' : a[a.indexOf('/v') + 1];
  const id = `${a[1]}|${name}`;
  if (a[0] === 'add') {
    registry.set(id, { type: a[a.indexOf('/t') + 1], value: a[a.indexOf('/d') + 1] });
    return '';
  }
  const found = registry.get(id);
  if (!found) throw new Error('not found');
  if (a[0] === 'delete') registry.delete(id);
  return `\n    ${name}    ${found.type}    ${found.type === 'REG_DWORD' ? `0x${Number(found.value).toString(16)}` : found.value}\n`;
}

function runSync(file: string, args: string[]): string {
  const enc = args.indexOf('-EncodedCommand');
  const shown = enc < 0 ? args : [Buffer.from(args[enc + 1], 'base64').toString('utf16le')];
  const cmd = `${file} ${shown.join(' ')}`;
  calls.push(cmd);
  return file === 'reg.exe' && args.includes('/v') ? reg(args) : control.answer(cmd);
}

export function execFile(): never {
  throw new Error('use the promisified version');
}
Object.defineProperty(execFile, promisify.custom, {
  value: async (file: string, args: string[]) => ({ stdout: runSync(file, args), stderr: '' }),
});
export const execFileSync = runSync;
export function spawn(): never {
  throw new Error('spawn is not allowed in tests');
}
