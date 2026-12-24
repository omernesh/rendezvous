// Opening a page in the user's own browser, on the computer this server runs
// on.
import { spawn } from 'node:child_process';
import { join } from 'node:path';

/** Is there likely a browser here that the user would see? Not over SSH, and on Linux only in a desktop session. */
export function browserLikely(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
  if (platform === 'win32' || platform === 'darwin') return true;
  return platform === 'linux' && Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/** The program that opens a URL in the default browser. No shell reads the URL. */
export function openerFor(url: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): [string, string[]] {
  if (platform === 'win32') return [join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url]];
  if (platform === 'darwin') return ['/usr/bin/open', [url]];
  return ['xdg-open', [url]];
}

/** Open `url`; false when the opener is missing or fails right away. */
export function openBrowser(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const [cmd, args] = openerFor(url);
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true });
    // Some openers stay as the browser itself: still running after a moment means it opened.
    const timer = setTimeout(() => done(true), 3000);
    const done = (ok: boolean) => {
      clearTimeout(timer);
      child.unref();
      resolve(ok);
    };
    child.once('error', () => done(false));
    child.once('exit', (code) => done(code === 0));
  });
}
