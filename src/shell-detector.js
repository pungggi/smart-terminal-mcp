import { execFileSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { platform } from 'node:os';
import { extname, isAbsolute } from 'node:path';

/**
 * Check if an executable is available on the system.
 * @param {string} exe
 * @returns {boolean}
 */
export function isAvailable(exe) {
  try {
    if (isAbsolute(exe)) {
      accessSync(exe, constants.X_OK);
      return statSync(exe).isFile();
    }

    const cmd = platform() === 'win32' ? 'where' : 'which';
    execFileSync(cmd, [exe], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Detect the best available shell for the current platform.
 * SMART_TERMINAL_SHELL pins a shell by name or absolute path.
 * Windows priority: pwsh.exe > powershell.exe > cmd.exe
 * Linux/macOS: $SHELL or fallback to bash
 * @returns {{ shell: string, args: string[] }}
 */
export function detectShell() {
  const pinnedShell = process.env.SMART_TERMINAL_SHELL;
  if (pinnedShell) {
    const shell = findAvailableShell(pinnedShell);
    if (shell) return { shell, args: getShellArgs(shell) };
  }

  if (platform() === 'win32') {
    return detectWindowsShell();
  }
  return detectUnixShell();
}

function detectWindowsShell() {
  // Check env var override first
  const pwshPath = process.env.PWSH_PATH;
  if (pwshPath && isAvailable(pwshPath)) {
    return { shell: pwshPath, args: ['-NoLogo', '-NoProfile'] };
  }

  if (isAvailable('pwsh.exe')) {
    return { shell: 'pwsh.exe', args: ['-NoLogo', '-NoProfile'] };
  }

  if (isAvailable('powershell.exe')) {
    return { shell: 'powershell.exe', args: ['-NoLogo', '-NoProfile'] };
  }

  return { shell: 'cmd.exe', args: [] };
}

function detectUnixShell() {
  const userShell = process.env.SHELL;
  if (userShell) {
    return { shell: userShell, args: getShellArgs(userShell) };
  }

  if (isAvailable('bash')) {
    return { shell: 'bash', args: [] };
  }

  return { shell: 'sh', args: [] };
}

const WINDOWS_SHELL_EXTENSIONS = ['.exe', '.cmd', '.bat'];

/**
 * Resolve an available shell by name or absolute path.
 * On Windows, tries appending common extensions to bare names.
 * @param {string} shell
 * @returns {string | null}
 */
export function findAvailableShell(shell) {
  if (isAvailable(shell)) return shell;

  if (platform() === 'win32' && !extname(shell)) {
    for (const ext of WINDOWS_SHELL_EXTENSIONS) {
      const candidate = `${shell}${ext}`;
      if (isAvailable(candidate)) return candidate;
    }
  }

  return null;
}

/**
 * Return non-interactive startup arguments for a shell.
 * @param {string} shell
 * @returns {string[]}
 */
export function getShellArgs(shell) {
  switch (getShellType(shell)) {
    case 'powershell':
      return ['-NoLogo', '-NoProfile'];
    case 'nu':
      return [...NU_ARGS];
    default:
      return [];
  }
}

/**
 * Nushell session setup, run by `nu -e` after the user's config loads.
 *
 * A wrapper like bash's `pre; cmd; marker` cannot work in Nushell: an error or
 * a failing external command aborts the rest of the line, so the marker would
 * never print. So the command is sent as typed, and two hooks do the work:
 * PtySession writes `{pre, done}` to the file in `$env.__MCP_ARM_FILE` before
 * each exec; pre_execution reads and deletes it, prints the pre marker and arms
 * `$env.__MCP_MARKER`; pre_prompt (which runs after every line, however it
 * ended) prints the marker with the exit code, then the cwd, and disarms it.
 * Lines typed with terminal_write find no file and print no markers. OSC 133 is
 * forced on because PtySession waits for the prompt-ready mark (133;B).
 */
export const NU_INIT = [
  '$env.config.shell_integration.osc133 = true',
  '$env.config.hooks.pre_execution = ($env.config.hooks.pre_execution? | default [] | append {||',
  '  let f = ($env.__MCP_ARM_FILE? | default "")',
  '  if ($f != "" and ($f | path exists)) {',
  '    let arm = (open --raw $f | from json)',
  '    rm -f $f',
  '    $env.__MCP_MARKER = $arm.done',
  '    print $arm.pre',
  '  }',
  '})',
  '$env.config.hooks.pre_prompt = ($env.config.hooks.pre_prompt? | default [] | append {||',
  '  if ($env.__MCP_MARKER? != null) {',
  '    print $"($env.__MCP_MARKER)_($env.LAST_EXIT_CODE)__"',
  '    print $"__MCP_CWD_($env.PWD)__"',
  '    hide-env __MCP_MARKER',
  '  }',
  '})',
].join('\n');

/** `--no-history` keeps agent commands out of the user's history file. */
export const NU_ARGS = ['--no-history', '-e', NU_INIT];

/**
 * Determine the shell type from the shell path/name.
 * @param {string} shell
 * @returns {'powershell' | 'cmd' | 'nu' | 'bash'}
 */
export function getShellType(shell) {
  const executable = shell.split(/[\\/]/).pop().toLowerCase();
  if (executable.includes('pwsh') || executable.includes('powershell')) {
    return 'powershell';
  }
  if (executable === 'nu' || executable === 'nu.exe') {
    return 'nu';
  }
  if (executable.includes('cmd')) {
    return 'cmd';
  }
  return 'bash';
}
