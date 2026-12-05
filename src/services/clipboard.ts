import { spawn } from 'node:child_process';

function tryCopyCommand(
  cmd: string,
  args: string[],
  text: string,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    try {
      const child = spawn(cmd, args, {
        shell: false,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      child.on('error', () => resolve(false));
      child.on('close', (code) => resolve(code === 0));
      child.stdin.on('error', () => resolve(false));
      child.stdin.write(text, 'utf8');
      child.stdin.end();
    } catch {
      resolve(false);
    }
  });
}

export async function copyToClipboard(text: string): Promise<boolean> {
  const candidates: Array<[string, string[]]> =
    process.platform === 'darwin'
      ? [['pbcopy', []]]
      : process.platform === 'win32'
        ? [['clip', []]]
        : [
            ['wl-copy', []],
            ['xclip', ['-selection', 'clipboard']],
            ['xsel', ['--clipboard', '--input']],
          ];

  for (const [cmd, args] of candidates) {
    if (await tryCopyCommand(cmd, args, text)) {
      return true;
    }
  }
  return false;
}
