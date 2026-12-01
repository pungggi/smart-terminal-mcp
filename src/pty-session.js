import * as pty from 'node-pty';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripAnsi } from './ansi.js';
import { createThrottledMatcher } from './incremental-matcher.js';
import { log } from './logger.js';
import { killProcessTree } from './process-tree.js';
import { compileUserRegex } from './regex-utils.js';
import { getShellType } from './shell-detector.js';

const MAX_BUFFER_BYTES = 1024 * 1024; // 1MB
const HISTORY_MAX_LINES = 10_000;
const BANNER_WAIT_MS = 2000;
const BANNER_IDLE_MS = 500;
/** How long waitForBanner waits for PSReadLine's read-loop signature before
 *  giving up and proceeding (soft timeout — old PS without PSReadLine). */
const PSREADLINE_WAIT_MS = 10_000;
/** How long Nushell sessions wait for reedline's prompt-ready mark (OSC 133;B)
 *  before writing anyway (soft timeout — a custom prompt without OSC 133). */
const NU_PROMPT_WAIT_MS = 10_000;
/** How far back before the scan cursor _scanForMarkerLine looks for the start
 *  of the current line (bounds rescans of one huge line, e.g. progress bars). */
const MARKER_SCAN_LINE_CAP = 4096;
/** exec({ onOutput }): how often the live output is re-parsed. */
const STREAM_THROTTLE_MS = 100;
/** After the exit-code marker, how long to wait for the cwd line that follows it. */
const CWD_LINE_GRACE_MS = 500;
/** The cwd line every wrapper prints after the marker (`__MCP_CWD_<path>__`). */
const CWD_LINE = /(?:^|\n)\s*__MCP_CWD_.+__\s*(?:\r?\n|$)/;
const OSC133_PROMPT_READY = '\x1b]133;B';
const OSC133_COMMAND_START = '\x1b]133;C';
export const DEFAULT_EXEC_MAX_LINES = 200;
export const DEFAULT_EXEC_MAX_BYTES = 128 * 1024;
/** Cap applied to any single output line: maxLines says nothing about line width,
 *  and one giant line (minified bundle, base64 blob) would otherwise blow the
 *  caller's context. Head + notice + tail keeps both ends visible. */
const MAX_LINE_CHARS = 2000;
const LINE_HEAD_CHARS = 1000;
const LINE_TAIL_CHARS = 400;
export const DEFAULT_READ_MAX_LINES = 200;
export const DEFAULT_HISTORY_LIMIT = 200;
export const DEFAULT_HISTORY_FORMAT = 'lines';
const DEFAULT_WAIT_RETURN_MODE = 'tail';
const DEFAULT_WAIT_TAIL_LINES = 50;
/** Wait patterns are scanned in windows, so `^`/`$` use per-line semantics. */
export const WAIT_PATTERN_FLAGS = 'm';
const PROGRESS_INTERVAL_MS = 1000;
/** PowerShell here-string opener (`@'` / `@"`) as the last token on a line —
 *  the only legal placement, so any hit is a real here-string. */
const PS_HERE_STRING_OPENER = /@(?:'|\")[^\S\r\n]*$/m;
/** POSIX heredoc redirect (`<<EOF`, `<<- 'EOF'`, …). Lookarounds exclude
 *  here-strings (`<<<word`) and plain `<` redirects. */
const HEREDOC_REDIRECT = /(?<!<)<<(?!<)-?\s*[\'\"]?[A-Za-z_][\w-]*/;
/** Written input whose echo has not arrived yet is dropped after this long,
 *  so a never-echoed write (password prompt, echo off) cannot arm the
 *  echo mask against unrelated output indefinitely. */
const PENDING_ECHO_RELEASE_MS = 5000;
/** Cap on tracked pending input; long pastes only need their tail masked. */
const MAX_PENDING_ECHO_CHARS = 8192;

/**
 * Consume a pending input echo from the front of a cleaned output chunk
 * (ANSI already stripped; newlines KEPT for the caller's line semantics).
 *
 * PTYs echo `\r` as `\r\n` and wrap long input lines at the terminal width,
 * so comparison is whitespace-insensitive (newlines inside the consumed span
 * are artifacts and dropped with it; a wrap point can also swallow a space,
 * so spaces/tabs on either side are skipped). Consumption is ordered and
 * best-effort: the echo is the next thing the terminal emits after a write,
 * so a matching prefix is almost always the echo. On mismatch the expectation
 * is released immediately (returns echo: '') so real output is never masked
 * for longer than one chunk; a whitespace-only chunk (e.g. a lone `\r\n`
 * between echo fragments) keeps the expectation alive.
 *
 * @param {string} echo - Normalized written input (no ANSI/newlines/controls).
 * @param {string} chunk - Cleaned output chunk.
 * @returns {{ echo: string, chunk: string }} remaining expectation + chunk with the echo prefix removed
 */
export function consumeEchoPrefix(echo, chunk) {
  if (!echo) return { echo: '', chunk };
  let i = 0;
  let count = 0;
  while (count < echo.length && i < chunk.length) {
    const ch = chunk[i];
    if (ch === '\r' || ch === '\n' || ch === ' ' || ch === '\t') {
      i++;
      continue;
    }
    const e = echo[count];
    if (e === '\r' || e === '\n' || e === ' ' || e === '\t') {
      count++;
      continue;
    }
    if (ch !== e) break;
    count++;
    i++;
  }
  if (count === 0) {
    // Not the echo (or it will never arrive): release, unless this chunk is
    // only whitespace between two fragments of a spanning echo.
    return { echo: chunk.trim() === '' ? echo : '', chunk };
  }
  return { echo: echo.slice(count), chunk: chunk.slice(i) };
}

export function buildSessionEnv(customEnv = {}, platformName = platform()) {
  const env = {
    ...process.env,
    ...customEnv,
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    LESS: '-FRX',
    TERM: 'xterm-256color',
  };

  if (platformName !== 'win32') {
    env.DEBIAN_FRONTEND = 'noninteractive';
  }

  return env;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Key name to escape sequence mapping for terminal_send_key.
 */
const KEY_MAP = {
  'ctrl+c': '\x03',
  'ctrl+d': '\x04',
  'ctrl+z': '\x1A',
  'ctrl+l': '\x0C',
  'ctrl+a': '\x01',
  'ctrl+e': '\x05',
  'ctrl+u': '\x15',
  'ctrl+k': '\x0B',
  'ctrl+w': '\x17',
  'tab': '\t',
  'enter': '\r',
  'escape': '\x1B',
  'up': '\x1B[A',
  'down': '\x1B[B',
  'right': '\x1B[C',
  'left': '\x1B[D',
  'home': '\x1B[H',
  'end': '\x1B[F',
  'pageup': '\x1B[5~',
  'pagedown': '\x1B[6~',
  'backspace': '\x7F',
  'delete': '\x1B[3~',
  'f1': '\x1BOP',
  'f2': '\x1BOQ',
  'f3': '\x1BOR',
  'f4': '\x1BOS',
  'f5': '\x1B[15~',
  'f6': '\x1B[17~',
  'f7': '\x1B[18~',
  'f8': '\x1B[19~',
  'f9': '\x1B[20~',
  'f10': '\x1B[21~',
  'f11': '\x1B[23~',
  'f12': '\x1B[24~',
};

export const SUPPORTED_KEYS = Object.keys(KEY_MAP);

export class PtySession {
  /**
   * @param {object} opts
   * @param {string} opts.id
   * @param {string} opts.shell
   * @param {string[]} opts.shellArgs
   * @param {number} opts.cols
   * @param {number} opts.rows
   * @param {string} opts.cwd
   * @param {string} [opts.name]
   * @param {Record<string, string>} [opts.env]
   */
  constructor({ id, shell, shellArgs, cols, rows, cwd, name, env: customEnv }) {
    this.id = id;
    this.shell = shell;
    this.shellType = getShellType(shell);
    this.name = name || null;
    this.cols = cols;
    this.rows = rows;
    this.cwd = cwd;
    this.createdAt = Date.now();
    this.lastActivity = Date.now();
    this.busy = false;
    this.alive = true;

    /** @type {string} */
    this._buffer = '';
    /** Monotonic byte counter — total bytes ever emitted. Never resets. */
    this._totalBytesEmitted = 0;
    /** @type {string[]} Rolling history of cleaned output lines */
    this._history = [];
    /** Total lines ever appended (monotonic counter for detecting eviction) */
    this._historyTotalLines = 0;
    /** Partial line not yet terminated by newline */
    this._historyPartial = '';
    /** Byte offset for unread output returned by terminal_read */
    this._readCursor = 0;
    /** @type {((data: string) => void)[]} */
    this._dataListeners = [];
    /** @type {string | null} */
    this._pendingMarker = null;
    /** Char offset of already-scanned buffer content for marker detection. */
    this._markerScanCursor = 0;
    /** @type {{ marker: string, withExit: RegExp, plain: RegExp } | null} */
    this._markerMatcherCache = null;
    /** Written input whose echo may not have arrived yet (normalized: no
     *  ANSI, newlines or control chars). Consumed by _consumePendingEchoData
     *  as the echo streams in; see consumeEchoPrefix. */
    this._pendingEcho = '';
    /** When _pendingEcho was last extended/renewed. */
    this._pendingEchoAt = 0;
    /** Tail of recent output used to spot terminal queries split across chunks. */
    this._queryCarry = '';
    /** Shell has bracketed paste enabled (it announced ESC[?2004h): programmatic
     *  writes can be wrapped in ESC[200~..ESC[201~ so the line editor inserts
     *  them verbatim instead of re-rendering per chunk. */
    this._bracketedPaste = false;
    /** Nushell only: reedline is reading input. Set by the last OSC 133 mark
     *  seen: 133;B (prompt drawn) makes it true, 133;C (command started) false. */
    this._nuPromptReady = false;
    /** Tail of recent output so OSC 133 marks split across chunks are seen. */
    this._oscCarry = '';

    const env = buildSessionEnv(customEnv);
    /** Nushell only: where exec() leaves the markers for the pre_execution hook (see NU_INIT). */
    this._nuArmFile = null;
    if (this.shellType === 'nu') {
      this._nuArmFile = join(tmpdir(), `smart-terminal-nu-${process.pid}-${randomUUID()}.json`);
      env.__MCP_ARM_FILE = this._nuArmFile;
    }

    this.process = pty.spawn(shell, shellArgs, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env,
      useConpty: false,
    });

    this.process.onData((data) => {
      this.lastActivity = Date.now();
      this._answerTerminalQueries(data);
      if (this.shellType === 'nu') this._trackNuPrompt(data);
      this._consumePendingEchoData(data);
      this._buffer += data;
      this._totalBytesEmitted += data.length;

      if (this._pendingMarker && this._scanForMarkerLine(this._pendingMarker)) {
        this.busy = false;
        this._pendingMarker = null;
      }

      // Enforce buffer cap — keep tail
      if (this._buffer.length > MAX_BUFFER_BYTES) {
        const overflow = this._buffer.length - MAX_BUFFER_BYTES;
        this._buffer = this._buffer.slice(-MAX_BUFFER_BYTES);
        this._readCursor = Math.max(0, this._readCursor - overflow);
        this._markerScanCursor = Math.max(0, this._markerScanCursor - overflow);
      }
      // Append cleaned output to rolling history
      this._appendToHistory(data);
      for (const listener of this._dataListeners) {
        listener(data);
      }
    });

    this.process.onExit(() => {
      this.alive = false;
    });
  }

  /**
   * Wait for the shell startup banner.
   * @returns {Promise<string>}
   */
  async waitForBanner() {
    let banner = await this._readUntilIdle(BANNER_WAIT_MS, BANNER_IDLE_MS);
    if (this.shellType === 'powershell') {
      // PSReadLine can start SECONDS after the process on slow machines (CI
      // runners). Before its read loop is live, the tty stays in canonical
      // mode: kernel echo mangles the stream, written CRs become dead keys,
      // and everything written in that window merges into ONE edit line when
      // the line editor finally reads the queue (init + first exec command =
      // one parse error, every marker times out). Its console-init signature
      // (ESC[?1h) arrives too early to be safe either — the first PROMPT
      // render is the real "reading input now" signal. Wait for a quiet,
      // prompt-shaped last line before touching input; soft timeout keeps
      // exotic prompts working exactly as before.
      banner += await this._waitForPromptShellReady(PSREADLINE_WAIT_MS);
    } else if (this.shellType === 'nu') {
      // Input written before reedline takes the terminal is echoed raw by the
      // kernel (bracketed-paste bytes show up as ^[[200~) — wait for the prompt.
      await this._waitForNuPrompt(NU_PROMPT_WAIT_MS);
      banner += this._buffer;
    }
    // Run shell-specific init commands after banner
    await this._initShell();
    return stripAnsi(banner).trim();
  }

  async _initShell() {
    if (this.shellType === 'powershell') {
      // PSReadLine starts late on slow machines (observed on CI runners):
      // anything written before it takes over the console can lose its line
      // break and merge with the NEXT write — the init text and the first
      // exec command ended up as one parse-error line, so every marker-based
      // exec timed out. An empty Enter submits any half-typed line first, and
      // waiting for the prompt to settle before and after keeps the init
      // command on its own line.
      this.process.write('\r');
      await this._readUntilIdle(1500, 400);
      this.process.write('$ProgressPreference = \'SilentlyContinue\'\r');
      await this._readUntilIdle(3000, 500);
    } else if (this.shellType === 'cmd') {
      this.process.write('chcp 65001 > nul\r');
      await this._readUntilIdle(3000, 500);
    }
    // Clear buffer after init so it doesn't pollute first command output
    this._resetBuffer();
  }

  /**
   * Execute a command with marker-based completion detection.
   * @param {object} opts
   * @param {string} opts.command
   * @param {number} [opts.timeout=30000]
   * @param {number} [opts.maxLines=200]
   * @param {number} [opts.maxOutputBytes=131072] - Total output byte cap
   * @param {number} [opts.quietExitMs] - Return early if output is silent for this long after first output
   * @param {number} [opts.minOutputBytes=1] - Require at least this many bytes before quiet detection
   * @param {Function} [opts.sendNotification] - MCP sendNotification function for progress
   * @param {string|number} [opts.progressToken] - Progress token from client
   * @param {(text: string) => void} [opts.onOutput] - Live output: receives the
   *   command's cleaned output (no echo, markers or cwd line) as it arrives, in
   *   complete lines, then the rest when the command ends or the wait stops.
   *   Concatenated, the pieces equal the untruncated output.
   * @returns {Promise<{ output: string, exitCode: number|null, cwd: string|null, timedOut: boolean, quietExited?: boolean, hint?: string }>}
   */
  async exec({ command, timeout = 30000, maxLines = DEFAULT_EXEC_MAX_LINES, maxOutputBytes = DEFAULT_EXEC_MAX_BYTES, quietExitMs, minOutputBytes = 1, sendNotification, progressToken, onOutput }) {
    if (this.busy) {
      throw new Error(`Session ${this.id} is busy with a background command. Wait for it to finish, or use terminal_read to check output, or terminal_send_key("ctrl+c") to abort it. For long-running commands (dev servers, watchers) use terminal_run_background instead.`);
    }
    if (!this.alive) {
      throw new Error(`Session ${this.id} is no longer alive.`);
    }
    // Multi-line here-strings/heredocs cannot survive this wrapper (see
    // _validateCommandForPty): fail fast with the workaround instead of
    // hanging the session until the timeout.
    const inputError = this._validateCommandForPty(command);
    if (inputError) {
      throw new Error(inputError);
    }

    this.busy = true;
    if (this.shellType === 'nu') {
      try {
        await this._waitForNuPrompt(NU_PROMPT_WAIT_MS);
      } catch (err) {
        this.busy = false;
        throw err;
      }
    }
    this._resetBuffer();

    const marker = `__MCP_DONE_${randomUUID().replace(/-/g, '')}__`;
    const cwdMarker = `__MCP_CWD_`;
    const preMarker = `__MCP_PRE_${randomUUID().replace(/-/g, '')}__`;
    const wrappedCommand = this._wrapCommand(command, marker, cwdMarker, preMarker);
    const stream = onOutput ? this._createOutputStream(onOutput, marker, cwdMarker, preMarker) : null;

    try {
      if (this._nuArmFile) writeFileSync(this._nuArmFile, JSON.stringify({ pre: preMarker, done: marker }), { mode: 0o600 });
      if (stream) this._dataListeners.push(stream.onData);
      this.process.write(this._wrapPaste(wrappedCommand) + '\r');
      this._nuPromptReady = false;
      // The echo of the wrapped command can still be streaming when a
      // concurrent/later waitForPattern anchors at the stream end (slow
      // winpty/cmd input echo); remember it so it can be masked.
      this._registerPendingEcho(wrappedCommand + '\r');

      const { buffer: raw, reason } = await this._waitForMarker(marker, timeout, quietExitMs, minOutputBytes, sendNotification, progressToken);
      stream?.flush(raw);
      const markerFound = reason === 'marker';
      const timedOut = reason === 'timeout';
      const quietExited = reason === 'quiet';

      const { output, exitCode, cwd } = this._parseOutput(raw, marker, cwdMarker, preMarker);
      if (cwd) this.cwd = cwd;

      const continuationHint = (timedOut || quietExited) ? this._continuationHint(raw) : null;

      if (markerFound) {
        this.busy = false;
        this._pendingMarker = null;
      } else {
        this._pendingMarker = marker;
      }

      return {
        output: this._truncateBytes(this._truncateOutput(output, maxLines), maxOutputBytes),
        exitCode: markerFound ? exitCode : null,
        cwd: this.cwd,
        timedOut,
        ...(quietExited && { quietExited: true }),
        ...((timedOut || quietExited) && {
          hint: continuationHint
            ?? 'Command is still running in the background. Session remains busy. Use terminal_read to get new output, or terminal_send_key("ctrl+c") to abort. Prefer terminal_run_background for long-running commands.',
        }),
      };
    } catch (err) {
      this.busy = false;
      this._pendingMarker = null;
      throw err;
    } finally {
      stream?.stop();
    }
  }

  /**
   * Live output for exec(): re-parses the buffer (throttled) and hands out the
   * part of the cleaned output not sent yet. Only complete lines go out while
   * the command runs, so a line redrawn with \r is sent once, finished.
   * @param {(text: string) => void} onOutput
   */
  _createOutputStream(onOutput, marker, cwdMarker, preMarker) {
    let sent = '';
    let timer = null;
    let stopped = false;
    const emit = (raw, final) => {
      const cut = final ? raw : raw.slice(0, raw.lastIndexOf('\n') + 1);
      if (!cut) return;
      const { output } = this._parseOutput(cut, marker, cwdMarker, preMarker);
      if (output.length > sent.length && output.startsWith(sent)) {
        const piece = output.slice(sent.length);
        sent = output;
        try {
          onOutput(piece);
        } catch (err) {
          log('onOutput listener failed:', err);
        }
      }
    };
    const onData = () => {
      if (stopped || timer) return;
      timer = setTimeout(() => {
        timer = null;
        if (!stopped) emit(this._buffer, false);
      }, STREAM_THROTTLE_MS);
    };
    return {
      onData,
      flush: (raw) => {
        clearTimeout(timer);
        timer = null;
        emit(raw, true);
      },
      stop: () => {
        stopped = true;
        clearTimeout(timer);
        const idx = this._dataListeners.indexOf(onData);
        if (idx !== -1) this._dataListeners.splice(idx, 1);
      },
    };
  }

  /**
   * Write raw data to PTY (for interactive programs).
   * @param {string} data
   */
  write(data) {
    if (!this.alive) {
      throw new Error(`Session ${this.id} is no longer alive.`);
    }
    this.process.write(data);
    this._registerPendingEcho(data);
    if (data.includes('\x03') || data.includes('\x04')) {
      this.busy = false;
      this._pendingMarker = null;
    }
  }

  /**
   * Remember written input so its (possibly delayed) echo can be masked
   * from pattern matching. Best-effort: control sequences and newlines are
   * normalized away; echoes that never arrive age out after
   * PENDING_ECHO_RELEASE_MS.
   * @param {string} data
   */
  _registerPendingEcho(data) {
    const flat = stripAnsi(data)
      .replace(/[\r\n]+/g, '')
      .replace(/[\x00-\x1f\x7f-\x9f]/g, '');
    if (!flat) return;
    this._pendingEcho = ((this._pendingEcho || '') + flat).slice(-MAX_PENDING_ECHO_CHARS);
    this._pendingEchoAt = Date.now();
  }

  /**
   * Consume the session-level pending echo expectation as output arrives,
   * so a later waitForPattern is not armed against already-echoed input
   * (stale masking of real output).
   * @param {string} data
   */
  _consumePendingEchoData(data) {
    if (!this._pendingEcho) return;
    if (Date.now() - this._pendingEchoAt > PENDING_ECHO_RELEASE_MS) {
      this._pendingEcho = '';
      return;
    }
    this._pendingEcho = consumeEchoPrefix(this._pendingEcho, stripAnsi(data)).echo;
  }

  /**
   * Send a named special key.
   * @param {string} key
   */
  sendKey(key) {
    const seq = KEY_MAP[key.toLowerCase()];
    if (!seq) {
      throw new Error(`Unknown key: "${key}". Supported: ${SUPPORTED_KEYS.join(', ')}`);
    }
    this.write(seq);
  }

  /**
   * Read buffered output with idle detection.
   * @param {object} opts
   * @param {number} [opts.timeout=30000]
   * @param {number} [opts.idleTimeout=500]
   * @param {number} [opts.maxLines=80]
   * @param {number} [opts.since] - Absolute byte position; returns output emitted since that position
   * @returns {Promise<{ output: string, timedOut: boolean, position: number, truncated?: boolean }>}
   */
  async read({ timeout = 30000, idleTimeout = 500, maxLines = DEFAULT_READ_MAX_LINES, since } = {}) {
    if (!this.alive) {
      // Return whatever is left in buffer
      const leftover = stripAnsi(this._consumeUnreadBuffer()).trim();
      this._resetBuffer();
      return { output: leftover, timedOut: false, position: this._totalBytesEmitted };
    }

    // Position-based read: return only output since a prior byte position
    if (since !== undefined) {
      return this._readSince({ since, timeout, idleTimeout, maxLines });
    }

    await this._readUntilIdle(timeout, idleTimeout);
    const raw = this._consumeUnreadBuffer();
    const output = stripAnsi(raw).trim();

    return {
      output: this._truncateOutput(output, maxLines),
      timedOut: false,
      position: this._totalBytesEmitted,
    };
  }

  /**
   * Wait for a pattern in output produced after a given position.
   *
   * Matching starts at `since` — an absolute char position in the same units
   * as the `position` returned by terminal_read / terminal_watch. When `since`
   * is omitted it defaults to the stream end at call time, so only output
   * produced AFTER this call is considered.
   *
   * This skips the PTY's input echo by default: the echoed command line
   * contains any pattern typed in the command (completion markers included)
   * mid-line, and scanning it produced instant false matches before the
   * command even ran (issue #12). An echo that is still streaming in when
   * the wait starts is masked content-wise (see consumeEchoPrefix). Pass an
   * explicit `since` (e.g. a position captured before an exec) to scan
   * retained history from that point; a since beyond the current stream end
   * is honored as a future cursor (live data before it is skipped).
   *
   * @param {object} opts
   * @param {string} opts.pattern - String or regex pattern to match
   * @param {number} [opts.timeout=30000]
   * @param {'tail'|'full'|'match-only'} [opts.returnMode='tail']
   * @param {number} [opts.tailLines=50]
   * @param {number} [opts.since] - Absolute char position to match after; defaults to the stream end at call time
   * @param {Function} [opts.sendNotification]
   * @param {string|number} [opts.progressToken]
   * @returns {Promise<{ output: string, matched: boolean, timedOut: boolean, position: number }>}
   */
  async waitForPattern({
    pattern,
    timeout = 30000,
    returnMode = DEFAULT_WAIT_RETURN_MODE,
    tailLines = DEFAULT_WAIT_TAIL_LINES,
    since,
    sendNotification,
    progressToken,
  }) {
    if (!this.alive) {
      throw new Error(`Session ${this.id} is no longer alive.`);
    }

    const regex = compileUserRegex(pattern, 'pattern', WAIT_PATTERN_FLAGS);
    const startTime = Date.now();
    let lastProgressAt = 0;
    const tailTracker = this._createTailTracker();

    return new Promise((resolve) => {
      let settled = false;

      const finish = (matched) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        scanner.dispose();
        const idx = this._dataListeners.indexOf(onData);
        if (idx !== -1) this._dataListeners.splice(idx, 1);
        resolve({
          output: this._formatWaitOutput(returnMode, () => scanner.text(), tailTracker, scanner.evictedChars > 0),
          matched,
          timedOut: !matched,
          position: this._totalBytesEmitted,
        });
      };

      const scanner = createThrottledMatcher(regex, {
        onMatch: () => finish(true),
        maxRetainedChars: MAX_BUFFER_BYTES,
      });

      // Final scan before giving up, so output still inside the throttle window counts.
      const timer = setTimeout(() => finish(scanner.flush()), timeout);

      const onData = (rawData) => {
        // Future cursors: skip live data until the absolute stream position
        // passes sincePosition, slicing exactly at the char boundary.
        let data = rawData;
        if (livePos < sincePosition) {
          livePos += rawData.length;
          const beyond = livePos - sincePosition;
          if (beyond <= 0) return;
          data = rawData.slice(rawData.length - beyond);
        } else {
          livePos += rawData.length;
        }

        feed(data, true);
        if (sendNotification && progressToken && Date.now() - lastProgressAt > PROGRESS_INTERVAL_MS) {
          lastProgressAt = Date.now();
          this._sendProgress(sendNotification, progressToken, this._tailTrackerToOutput(tailTracker), startTime, timeout);
        }
      };

      /**
       * Feed cleaned output into the matcher. Live data additionally passes
       * through the pending-echo mask: input whose echo has not arrived yet
       * (written via terminal_write / a wrapped exec just before this call)
       * is still "new" by position, but it is our own input coming back —
       * consume it so a delayed echo can never satisfy the pattern (#12).
       */
      const feed = (rawText, maskEcho) => {
        let clean = stripAnsi(rawText);
        if (maskEcho && echoRemaining) {
          const consumed = consumeEchoPrefix(echoRemaining, clean);
          echoRemaining = consumed.echo;
          clean = consumed.chunk;
        }
        this._appendToTailTracker(tailTracker, clean, tailLines);
        scanner.push(clean);
      };

      const sincePosition = since ?? this._totalBytesEmitted;
      // Absolute position of the next live chunk's first char.
      let livePos = this._totalBytesEmitted;
      // Session-level pending echo at call time; consumed locally as live
      // data arrives (the session tracks its own copy for later waits).
      let echoRemaining = this._pendingEcho || '';

      // Scan retained output after `since` (skipped by default: the default
      // anchor is the stream end, so history — including the echoed command
      // line — never matches; see #12). History is fed unmasked: an explicit
      // past cursor opts into scanning what already arrived, echo included.
      if (sincePosition < this._totalBytesEmitted) {
        const bufferStart = this._totalBytesEmitted - this._buffer.length;
        const offset = Math.max(sincePosition, bufferStart) - bufferStart;
        if (offset < this._buffer.length) {
          feed(this._buffer.slice(Math.max(0, offset)), false);
          if (scanner.flush()) return;
        }
      }

      this._dataListeners.push(onData);
    });
  }

  /**
   * Read output since an absolute byte position.
   * @param {object} opts
   * @param {number} opts.since
   * @param {number} opts.timeout
   * @param {number} opts.idleTimeout
   * @param {number} opts.maxLines
   * @returns {Promise<{ output: string, timedOut: boolean, position: number, truncated: boolean }>}
   */
  async _readSince({ since, timeout, idleTimeout, maxLines }) {
    const currentPos = this._totalBytesEmitted;

    // If since is at or beyond current position, wait for new data
    if (since >= currentPos) {
      await this._readUntilIdle(timeout, idleTimeout);
    }

    const newPos = this._totalBytesEmitted;
    const bufferStart = newPos - this._buffer.length;
    const truncated = since < bufferStart;
    const fromPos = truncated ? bufferStart : since;
    const offset = fromPos - bufferStart;

    const raw = offset < this._buffer.length ? this._buffer.slice(Math.max(0, offset)) : '';
    const output = stripAnsi(raw).trim();

    return {
      output: this._truncateOutput(output, maxLines),
      timedOut: false,
      position: newPos,
      truncated,
    };
  }

  /**
   * Wait for one of multiple patterns in session output.
   * Returns on first match, quiet detection, timeout, or process exit.
   * @param {object} opts
   * @param {Array<{id: string, pattern: string, isRegex?: boolean, cooldownMs?: number}>} opts.triggers
   * @param {number} [opts.timeout=60000]
   * @param {number} [opts.quietExitMs]
   * @param {number} [opts.contextLines=3]
   * @param {number} [opts.since]
   * @returns {Promise<{reason: 'trigger'|'quiet'|'timeout'|'exit', triggerId?: string, matchedLine?: string, context?: string[], position: number, timedOut: boolean}>}
   */
  watch({ triggers, timeout = 60000, quietExitMs, contextLines = 3, since } = {}) {
    const compiled = triggers.map((t) => ({
      id: t.id,
      regex: t.isRegex === false ? new RegExp(t.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : compileUserRegex(t.pattern),
      cooldownMs: t.cooldownMs ?? 0,
      lastFiredAt: 0,
    }));

    const sincePosition = since ?? this._totalBytesEmitted;

    return new Promise((resolve) => {
      const contextBuffer = [];
      let partialLine = '';
      let resolved = false;
      let quietTimer;
      let exitCheckTimer;

      const done = (result) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(hardTimer);
        clearTimeout(quietTimer);
        clearInterval(exitCheckTimer);
        const idx = this._dataListeners.indexOf(onData);
        if (idx !== -1) this._dataListeners.splice(idx, 1);
        resolve(result);
      };

      const hardTimer = setTimeout(() => {
        done({ reason: 'timeout', timedOut: true, position: this._totalBytesEmitted });
      }, timeout);

      const armQuiet = () => {
        if (!quietExitMs) return;
        clearTimeout(quietTimer);
        quietTimer = setTimeout(() => {
          done({ reason: 'quiet', timedOut: false, position: this._totalBytesEmitted });
        }, quietExitMs);
      };

      const testLine = (line) => {
        const now = Date.now();
        for (const trigger of compiled) {
          if (trigger.cooldownMs > 0 && now - trigger.lastFiredAt < trigger.cooldownMs) continue;
          if (trigger.regex.test(line)) {
            trigger.lastFiredAt = now;
            done({
              reason: 'trigger',
              triggerId: trigger.id,
              matchedLine: line,
              context: contextBuffer.slice(-contextLines),
              position: this._totalBytesEmitted,
              timedOut: false,
            });
            return;
          }
        }
      };

      const processCleanLine = (line) => {
        contextBuffer.push(line);
        if (contextBuffer.length > contextLines + 1) {
          contextBuffer.shift();
        }
        testLine(line);
      };

      const onData = (data) => {
        armQuiet();

        const clean = stripAnsi(data);
        const parts = clean.split(/\r?\n/);
        parts[0] = partialLine + parts[0];

        for (let i = 0; i < parts.length - 1; i++) {
          processCleanLine(parts[i]);
          if (resolved) return;
        }
        partialLine = parts[parts.length - 1];
      };

      // Check existing buffer for content since the specified position
      if (sincePosition < this._totalBytesEmitted) {
        const bufferStart = this._totalBytesEmitted - this._buffer.length;
        const fromPos = Math.max(sincePosition, bufferStart);
        const offset = fromPos - bufferStart;
        if (offset < this._buffer.length) {
          const existing = stripAnsi(this._buffer.slice(Math.max(0, offset)));
          const parts = existing.split(/\r?\n/);
          for (const line of parts) {
            if (line.trim()) {
              contextBuffer.push(line);
              if (contextBuffer.length > contextLines + 1) contextBuffer.shift();
              testLine(line);
              if (resolved) return;
            }
          }
        }
      }

      // Handle process exit during watch
      exitCheckTimer = setInterval(() => {
        if (!this.alive) {
          done({ reason: 'exit', timedOut: false, position: this._totalBytesEmitted });
        }
      }, 200);

      this._dataListeners.push(onData);
      armQuiet();
    });
  }

  /**
   * Resize terminal.
   * @param {number} cols
   * @param {number} rows
   */
  resize(cols, rows) {
    if (!this.alive) {
      throw new Error(`Session ${this.id} is no longer alive.`);
    }
    this.process.resize(cols, rows);
    this.cols = cols;
    this.rows = rows;
  }

  /**
   * Kill the PTY process and clean up.
   * - Unix: signals the whole process group to prevent orphan children.
   * - Windows: `taskkill /T` the shell's process tree FIRST (parent links must
   *   still exist to find descendants), then let node-pty release its handles
   *   and sweep the console process list. node-pty alone misses descendants
   *   that are not attached to the PTY console (windowsHide/detached children).
   * @param {NodeJS.Signals} [signal='SIGTERM']
   */
  kill(signal = 'SIGTERM') {
    if (this._nuArmFile) rmSync(this._nuArmFile, { force: true });
    if (!this.alive) return;
    const isWindows = this._platform() === 'win32';
    const pid = this.process.pid;

    const treeResult = pid
      ? this._killTree(pid, signal)
      : { ok: false, reason: 'missing pid' };
    if (!treeResult.ok) {
      log(`Session ${this.id}: ${treeResult.reason}; falling back to PTY kill.`);
    }

    if (isWindows || !treeResult.ok) {
      // node-pty on Windows rejects signal arguments.
      try { isWindows ? this.process.kill() : this.process.kill(signal); } catch {}
    }
    this._pendingEcho = '';
    // node-pty's winpty path never releases its pipe sockets or its conout
    // worker thread on kill() (the ConPTY path disposes them, winpty does
    // not). Each leaked socket/worker keeps the event loop alive forever, so
    // a server that stops sessions would accumulate dead handles. Release
    // them explicitly.
    this._releasePtyResources();
    this.alive = false;
  }

  /** Release node-pty's leftover pipes and conout worker (no-op when absent). */
  _releasePtyResources() {
    const agent = this.process?._agent;
    for (const socket of [this.process?._socket, agent?.inSocket]) {
      try { socket?.destroy?.(); } catch {
        // Best-effort cleanup; never mask the original kill result.
      }
    }
    try { agent?._conoutSocketWorker?.dispose?.(); } catch {
      // Same: dispose schedules worker termination, it never throws loudly.
    }
  }

  /** Platform hook (overridable in tests). */
  _platform() {
    return process.platform;
  }

  /** Process-tree kill hook (overridable in tests). */
  _killTree(pid, signal) {
    return killProcessTree(pid, { platform: this._platform(), signal });
  }

  /**
   * Get session metadata for terminal_list.
   * @param {object} [opts]
   * @param {boolean} [opts.verbose=true]
   */
  getInfo({ verbose = true } = {}) {
    const baseInfo = {
      id: this.id,
      name: this.name,
      cwd: this.cwd,
      alive: this.alive,
      busy: this.busy,
    };

    if (!verbose) {
      return baseInfo;
    }

    return {
      ...baseInfo,
      shell: this.shell,
      shellType: this.shellType,
      cols: this.cols,
      rows: this.rows,
      createdAt: new Date(this.createdAt).toISOString(),
      lastActivity: new Date(this.lastActivity).toISOString(),
      idleSeconds: Math.round((Date.now() - this.lastActivity) / 1000),
    };
  }

  /**
   * Retrieve past output without consuming it.
   * @param {object} opts
   * @param {number} [opts.offset=0] - Lines to skip from the end (for pagination)
   * @param {number} [opts.limit=100] - Max lines to return
   * @param {'lines'|'text'} [opts.format='lines'] - History response format
   * @returns {{ lines: string[], totalLines: number, returnedFrom: number, returnedTo: number } | { text: string, totalLines: number, returnedFrom: number, returnedTo: number }}
   */
  getHistory({ offset = 0, limit = DEFAULT_HISTORY_LIMIT, format = DEFAULT_HISTORY_FORMAT } = {}) {
    const len = this._history.length;
    const end = Math.max(0, len - offset);
    const start = Math.max(0, end - limit);
    const lines = this._history.slice(start, end);

    // Map buffer indices to absolute line numbers
    const evicted = this._historyTotalLines - len;
    const result = {
      totalLines: this._historyTotalLines,
      returnedFrom: evicted + start,
      returnedTo: evicted + end,
    };

    if (format === 'text') {
      return {
        ...result,
        text: lines.join('\n'),
      };
    }

    return {
      ...result,
      lines,
    };
  }

  // --- Private Methods ---

  /**
   * Append ANSI-stripped lines to the rolling history buffer.
   */
  _appendToHistory(rawData) {
    const clean = stripAnsi(rawData);
    const parts = clean.split(/\r?\n/);

    // First part completes the previous partial line
    this._historyPartial += parts[0];

    // Middle parts (if any) are complete lines — flush partial then push each
    for (let i = 1; i < parts.length; i++) {
      this._history.push(this._historyPartial);
      this._historyTotalLines++;
      this._historyPartial = parts[i];
    }

    // Evict oldest lines if over capacity
    const overflow = this._history.length - HISTORY_MAX_LINES;
    if (overflow > 0) {
      this._history.splice(0, overflow);
    }
  }

  /**
   * Reject multi-line constructs that cannot survive this wrapper.
   *
   * The PTY feeds input to the shell line by line, and PSReadLine can eat
   * characters while it renders mid-paste (an eaten `@'` opener turns every
   * apostrophe in the body into a string delimiter: `Unexpected token`).
   * Heredocs are worse: the completion markers appended after the command
   * land on the closing-delimiter line, so the delimiter never matches and
   * the shell keeps reading the body forever. Failing fast with the
   * workaround beats a timeout plus a busy session every time.
   *
   * @param {string} command
   * @returns {string|null} error message, or null when the command is safe
   */
  _validateCommandForPty(command) {
    if (typeof command !== 'string') return null;
    // The opener regex only matches at end-of-line (or end-of-input): legal
    // here-string placement. Even a lone opener with the body meant to follow
    // via terminal_write is doomed — the wrapper's markers get swallowed by
    // the here-string, so it still hangs. Same for any heredoc redirect: its
    // body always starts on the next line, which the wrapper's markers then
    // occupy.
    if (this.shellType === 'powershell' && PS_HERE_STRING_OPENER.test(command)) {
      return 'Multi-line PowerShell here-strings (@\'...\'@ / @"..."@) are unreliable through the PTY, which feeds the shell line by line (openers get eaten, quotes break parsing). Write the payload to a file instead (terminal_write_file) and reference it: e.g. gh pr create --body-file <path>, or --body "$(Get-Content <path> -Raw)".';
    }
    if (this.shellType !== 'powershell' && this.shellType !== 'cmd' && this.shellType !== 'nu' && HEREDOC_REDIRECT.test(command)) {
      return 'Multi-line heredocs (<<EOF) never terminate through this tool: the completion markers appended after the command land on the closing-delimiter line, so the shell keeps reading the heredoc body forever. Write the payload to a file instead (terminal_write_file) and reference it: e.g. gh pr create --body-file <path>, or command < <path>.';
    }
    return null;
  }

  /**
   * When a command does not complete, check whether the shell is showing a
   * continuation prompt — an unterminated statement (here-string, quote, open
   * block) — and return a hint that says exactly that instead of the generic
   * "still running" message.
   *
   * Prompt renders arrive with absolute cursor addressing (ESC[r;cH) and no
   * preceding newline, so the prompt can sit at the END of a split line full
   * of render residue — match by suffix, per shell type. PowerShell's
   * primary prompt also ends in `>`, so PS requires the doubled `>>`.
   *
   * @param {string} buffer raw PTY output
   * @returns {string|null}
   */
  _continuationHint(buffer) {
    const lines = stripAnsi(String(buffer ?? '')).split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      const isContinuation = this.shellType === 'powershell'
        ? />> ?$/.test(line)
        : this.shellType === 'cmd'
          ? /More\? ?$/.test(line)
          : this.shellType === 'nu'
            ? /::: ?$/.test(line)
            : /> ?$/.test(line);
      if (isContinuation) {
        const closer = this.shellType === 'cmd' ? 'the closing quote or parenthesis' : 'the closing line';
        return `The shell is stuck at a continuation prompt (${this.shellType === 'cmd' ? 'More?' : line.slice(-2).trim()}): an unterminated ${this.shellType === 'powershell' ? 'PowerShell statement (here-string, quote, or open block)' : this.shellType === 'cmd' ? 'cmd.exe statement (unclosed quote or block)' : this.shellType === 'nu' ? 'Nushell quote, bracket or block' : 'quote or heredoc body'}. Send ${closer} with terminal_write, or abort with terminal_send_key("ctrl+c").`;
      }
      return null;
    }
    return null;
  }

  /**
   * Answer terminal control queries embedded in the output stream.
   *
   * We are the terminal. Unix PSReadLine (and zle) send a DSR cursor-position
   * request (ESC[6n) right after initializing and BLOCK until the terminal
   * replies ESC[<row>;<col>R; some clients also send a Device Attributes
   * query (ESC[c). A real terminal answers both — a bare PTY host answers
   * neither, so the very first command in a pwsh session on Linux/macOS
   * hangs forever (observed: GitHub Actions runners; the echoed command is
   * followed by ESC[?1h ESC= ESC[6n and nothing else ever arrives).
   * Replies: DSR -> cursor at 1;1 (position math may render slightly off in
   * the interactive editor; markers and output are unaffected), DA -> VT100.
   *
   * @param {string} data new output chunk
   */
  _answerTerminalQueries(data) {
    let rest = this._queryCarry + data;
    try {
      if (rest.includes('\x1b[?2004h')) this._bracketedPaste = true;
      if (rest.includes('\x1b[?2004l')) this._bracketedPaste = false;
      let at;
      while ((at = rest.indexOf('\x1b[6n')) !== -1) {
        this.process.write('\x1b[1;1R');
        rest = rest.slice(at + 4);
      }
      if (rest.includes('\x1b[c') || rest.includes('\x1b[0c')) {
        this.process.write('\x1b[?1;2c');
        rest = rest.replace(/\x1b\[0?c/g, '');
      }
    } catch {
      // The PTY can die between onData and write; the onExit handler owns
      // that transition — never throw from inside the data listener.
    }
    this._queryCarry = rest.slice(-8);
  }

  /**
   * Wrap a programmatic write in bracketed-paste markers when the shell has
   * the mode enabled. Long pasted lines otherwise make PSReadLine re-render
   * after every chunk and query the cursor between renders — and with a bare
   * PTY host answering every DSR as "1;1", that loop never terminates and the
   * command is never submitted (observed on Linux pwsh; the short init line
   * worked, the 300-char wrapped command hung). Wrapped as a paste, the line
   * editor inserts the text verbatim and the following '\r' submits it.
   *
   * @param {string} text
   * @returns {string}
   */
  /**
   * Nushell: follow reedline's OSC 133 marks. The last one in the chunk wins:
   * 133;B means the prompt is drawn and input goes to the line editor, 133;C
   * means a command started (the hook's marker can arrive before the next
   * prompt, so "marker seen" alone does not mean "safe to type").
   * @param {string} data
   */
  _trackNuPrompt(data) {
    const text = this._oscCarry + data;
    const ready = text.lastIndexOf(OSC133_PROMPT_READY);
    const started = text.lastIndexOf(OSC133_COMMAND_START);
    if (ready !== -1 || started !== -1) this._nuPromptReady = ready > started;
    this._oscCarry = text.slice(-(OSC133_PROMPT_READY.length - 1));
  }

  /**
   * Resolve once reedline shows a prompt, or after `timeoutMs` (soft: a prompt
   * without OSC 133 must not wedge the session).
   * @param {number} timeoutMs
   */
  _waitForNuPrompt(timeoutMs) {
    if (this._nuPromptReady) return Promise.resolve(true);
    return new Promise((resolve) => {
      let timer;
      const onData = () => {
        if (!this._nuPromptReady) return;
        finish(true);
      };
      const finish = (ok) => {
        clearTimeout(timer);
        const idx = this._dataListeners.indexOf(onData);
        if (idx !== -1) this._dataListeners.splice(idx, 1);
        resolve(ok);
      };
      this._dataListeners.push(onData);
      timer = setTimeout(() => finish(false), timeoutMs);
    });
  }

  _wrapPaste(text) {
    return this._bracketedPaste ? `\x1b[200~${text}\x1b[201~` : text;
  }

  /**
   * Wait until PowerShell looks interactive: the last non-empty output line
   * is prompt-shaped (ends in a prompt terminator like `> `, `$ `, `# `,
   * `% ` or `❯ ` — default PS, posh-git, starship all qualify) AND output has
   * been quiet for a beat, so startup rendering is finished and the line
   * editor is waiting for input. Resolves with newly collected text ('' when
   * already satisfied or on soft timeout).
   *
   * @param {number} timeoutMs
   * @returns {Promise<string>}
   */
  _waitForPromptShellReady(timeoutMs) {
    const PROMPTISH = /[>#$%❯] ?$/;
    return new Promise((resolve) => {
      const startedAt = this._buffer.length;
      let lastChunkAt = Date.now();
      let done = false;
      let timer;
      const ready = () => {
        const text = stripAnsi(this._buffer).slice(-512);
        const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
        const last = lines[lines.length - 1] ?? '';
        return PROMPTISH.test(last) && Date.now() - lastChunkAt >= BANNER_IDLE_MS;
      };
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearInterval(timer);
        const idx = this._dataListeners.indexOf(onData);
        if (idx !== -1) this._dataListeners.splice(idx, 1);
        resolve(ok ? this._buffer.slice(startedAt) : '');
      };
      const onData = () => {
        lastChunkAt = Date.now();
      };
      timer = setInterval(() => {
        if (ready()) finish(true);
      }, 100);
      this._dataListeners.push(onData);
      if (ready()) {
        finish(true);
        return;
      }
      setTimeout(() => finish(false), timeoutMs);
    });
  }

  _wrapCommand(command, marker, cwdMarker, preMarker) {
    switch (this.shellType) {
      case 'powershell':
        // $LASTEXITCODE is only set by native executables: without clearing it,
        // a stale value from an earlier command (or $null after cmdlet-only
        // commands) would report the wrong exit code. Clear it first, then
        // derive the code from $? so cmdlets and native commands are both
        // reported accurately.
        return `Write-Host "${preMarker}"; $global:LASTEXITCODE = $null; ${command}; ` +
          `$__mcp_rc = if ($?) { if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } else { 0 } } ` +
          `else { if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } else { 1 } }; ` +
          // ${__mcp_rc} is PS's braced-variable form: bare $__mcp_rc__ would
          // parse as a variable named "__mcp_rc__" (undefined) because
          // underscores are valid name chars. JS needs \${ to emit it literally.
          `Write-Host "${marker}_\${__mcp_rc}__"; Write-Host "${cwdMarker}$((Get-Location).Path)__"`;
      case 'cmd':
        // cmd expands %ERRORLEVEL%/%CD% when it parses the LINE, which happens
        // before execution on a single-line `&` chain: the markers would echo
        // the PREVIOUS command's values. Writing them as a second line fixes
        // this: cmd reads line 2 from the input buffer only after line 1
        // finishes, so expansion reflects the executed command. Both lines go
        // out in one write; no waiting is needed between them.
        return `echo ${preMarker} & ${command}\r` +
          `echo ${marker}_%ERRORLEVEL%__ & echo ${cwdMarker}%CD%__`;
      case 'nu':
        // Sent as typed: exec() wrote the markers to the arm file, and the
        // NU_INIT hooks print them (so echo and error snippets show only the
        // user's code). The pre_prompt hook's cwd prefix is the fixed
        // `__MCP_CWD_`, same as cwdMarker.
        return command;
      default: // bash/zsh
        return `echo "${preMarker}"; ${command}; echo "${marker}_$?__"; echo "${cwdMarker}$(pwd)__"`;
    }
  }

  _resetBuffer() {
    this._buffer = '';
    this._readCursor = 0;
    this._markerScanCursor = 0;
  }

  _consumeUnreadBuffer() {
    const start = Math.min(this._readCursor, this._buffer.length);
    const unread = this._buffer.slice(start);
    this._readCursor = this._buffer.length;
    return unread;
  }

  /**
   * Get (cached) line-anchored regexes for a completion marker.
   *
   * The real marker output is always a standalone line
   * (`__MCP_DONE_<id>__<exit>__` or the bare marker). The echoed wrapped
   * command only ever contains the marker mid-line, so full-line matching
   * ignores the echo. (Substring matching resolved on the echo before the
   * command even ran and produced empty output — see #echo-race.)
   */
  _getMarkerMatchers(marker) {
    if (!this._markerMatcherCache || this._markerMatcherCache.marker !== marker) {
      this._markerMatcherCache = {
        marker,
        withExit: new RegExp(`^${escapeRegExp(marker)}_(\\d*)__$`),
        plain: new RegExp(`^${escapeRegExp(marker)}$`),
      };
    }
    return this._markerMatcherCache;
  }

  /**
   * Scan NEW buffer content (plus a small overlap) for a real marker line.
   * Incremental: each call only inspects data appended since the last scan,
   * so chatty commands stay cheap.
   * @param {string} marker
   * @returns {boolean} true when a standalone marker line is present
   */
  _scanForMarkerLine(marker) {
    const overlap = marker.length + 24;
    const from = Math.max(0, (this._markerScanCursor || 0) - overlap);
    // Start at the beginning of that line (capped): a slice starting inside an
    // escape sequence on the marker's line (e.g. Nushell's OSC 7 `…ESC \`
    // right before the hook's marker) would leave unstrippable text in front
    // of the marker, and the line-exact match would never fire.
    const lineStart = this._buffer.lastIndexOf('\n', from - 1) + 1;
    const start = Math.max(lineStart, from - MARKER_SCAN_LINE_CAP);
    const region = start > 0 ? this._buffer.slice(start) : this._buffer;
    this._markerScanCursor = this._buffer.length;

    const { withExit, plain } = this._getMarkerMatchers(marker);
    for (const line of stripAnsi(region).split(/\r?\n/)) {
      const trimmed = line.trim();
      if (withExit.test(trimmed) || plain.test(trimmed)) return true;
    }
    return false;
  }

  /**
   * Wait for the completion marker in the output stream.
   * @param {string} marker
   * @param {number} timeout
   * @param {number} [quietExitMs]
   * @param {number} [minOutputBytes]
   * @param {Function} [sendNotification]
   * @param {string|number} [progressToken]
   * @returns {Promise<{buffer: string, reason: 'marker'|'timeout'|'quiet'}>}
   */
  _waitForMarker(marker, timeout, quietExitMs, minOutputBytes = 1, sendNotification, progressToken) {
    return new Promise((resolve) => {
      const startTime = Date.now();
      let lastProgressAt = 0;
      let bytesSeen = 0;
      let quietTimer;

      const cleanup = () => {
        clearTimeout(timer);
        clearTimeout(quietTimer);
        clearTimeout(graceTimer);
        const idx = this._dataListeners.indexOf(onData);
        if (idx !== -1) this._dataListeners.splice(idx, 1);
      };

      const timer = setTimeout(() => {
        cleanup();
        // The marker already arrived and only the cwd line is late: completed.
        resolve({ buffer: this._buffer, reason: markerSeen ? 'marker' : 'timeout' });
      }, timeout);

      const armQuiet = () => {
        if (!quietExitMs || bytesSeen < minOutputBytes) return;
        clearTimeout(quietTimer);
        quietTimer = setTimeout(() => {
          cleanup();
          resolve({ buffer: this._buffer, reason: 'quiet' });
        }, quietExitMs);
      };

      // The cwd line is written right after the exit-code marker, often in a
      // separate chunk: resolving on the marker alone returned the previous
      // cwd (seen on macOS for bash and nu). Wait for it, briefly.
      let markerSeen = false;
      let graceTimer;
      const finishMarker = () => {
        clearTimeout(graceTimer);
        cleanup();
        resolve({ buffer: this._buffer, reason: 'marker' });
      };
      const checkBuffer = () => {
        if (!markerSeen && this._scanForMarkerLine(marker)) {
          markerSeen = true;
          graceTimer = setTimeout(finishMarker, CWD_LINE_GRACE_MS);
        }
        if (markerSeen && CWD_LINE.test(stripAnsi(this._buffer.slice(this._buffer.lastIndexOf(marker))))) {
          finishMarker();
        }
      };

      const onData = (_data) => {
        bytesSeen += _data.length;
        // Send progress
        if (sendNotification && progressToken && Date.now() - lastProgressAt > 1000) {
          lastProgressAt = Date.now();
          const clean = stripAnsi(this._buffer);
          this._sendProgress(sendNotification, progressToken, clean, startTime, timeout);
        }
        armQuiet();
        checkBuffer();
      };

      this._dataListeners.push(onData);
      // Check if marker already in buffer
      checkBuffer();
    });
  }

  /**
   * Read output until no new data arrives for idleTimeout ms.
   */
  _readUntilIdle(timeout, idleTimeout) {
    return new Promise((resolve) => {
      let collected = '';
      let idleTimer;
      let resolved = false;

      const cleanup = () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(hardTimer);
        clearTimeout(idleTimer);
        const idx = this._dataListeners.indexOf(onData);
        if (idx !== -1) this._dataListeners.splice(idx, 1);
      };

      const done = () => {
        cleanup();
        resolve(collected);
      };

      const hardTimer = setTimeout(done, timeout);

      const resetIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(done, idleTimeout);
      };

      const onData = (data) => {
        collected += data;
        resetIdle();
      };

      this._dataListeners.push(onData);
      resetIdle();
    });
  }

  /**
   * Parse raw output: strip echoed command using preMarker, extract exit code, extract CWD.
   */
  _parseOutput(raw, marker, cwdMarker, preMarker) {
    const clean = stripAnsi(raw);
    const lines = clean.split(/\r?\n/);
    const outputLines = [];
    let exitCode = null;
    let cwd = null;
    // \d* — pwsh $LASTEXITCODE is empty for pure-cmdlet commands (e.g. echo)
    const markerRegex = new RegExp(`^${escapeRegExp(marker)}_(\\d*)__$`);
    const plainMarkerRegex = new RegExp(`^${escapeRegExp(marker)}$`);
    const cwdRegex = new RegExp(`^${escapeRegExp(cwdMarker)}(.+)__$`);

    // Find preMarker — start capturing output only after we see it
    let foundPreMarker = false;

    for (const line of lines) {
      const trimmedLine = line.trim();

      // Wait for preMarker before capturing any output
      if (!foundPreMarker) {
        if (trimmedLine === preMarker) {
          foundPreMarker = true;
        }
        continue;
      }

      // Extract exit code from marker line
      const markerMatch = trimmedLine.match(markerRegex);
      if (markerMatch) {
        exitCode = markerMatch[1] ? parseInt(markerMatch[1], 10) : null;
        continue;
      }

      // Plain marker without exit code
      if (plainMarkerRegex.test(trimmedLine)) {
        continue;
      }

      // Extract CWD
      const cwdMatch = trimmedLine.match(cwdRegex);
      if (cwdMatch) {
        cwd = cwdMatch[1].trim();
        // The CWD marker is always the last line of the wrapped command;
        // anything after it is the next interactive prompt — stop there.
        break;
      }

      outputLines.push(line);
    }

    const output = outputLines.join('\n').trim();
    return { output, exitCode, cwd };
  }

  /**
   * Truncate output to maxLines: head(maxLines/2) + "...omitted..." + tail(maxLines/2).
   * Each line is additionally capped at MAX_LINE_CHARS.
   */
  _truncateOutput(output, maxLines) {
    const lines = output.split('\n').map((line) => this._truncateLine(line));
    if (lines.length <= maxLines) return lines.join('\n');

    const headCount = Math.floor(maxLines / 2);
    const tailCount = Math.ceil(maxLines / 2);
    const head = lines.slice(0, headCount);
    const tail = lines.slice(-tailCount);
    const omitted = lines.length - headCount - tailCount;

    return [...head, `\n... ${omitted} lines omitted ...\n`, ...tail].join('\n');
  }

  /** Cap a single oversized line, keeping head and tail with a notice. */
  _truncateLine(line) {
    if (line.length <= MAX_LINE_CHARS) return line;
    const head = line.slice(0, LINE_HEAD_CHARS);
    const tail = line.slice(-LINE_TAIL_CHARS);
    return `${head}... [line truncated, ${line.length} chars] ...${tail}`;
  }

  /**
   * Cap total output bytes, cutting at line boundaries: head + notice + tail.
   * Call after _truncateOutput so lines are already width-capped.
   */
  _truncateBytes(output, maxBytes) {
    const total = Buffer.byteLength(output, 'utf8');
    if (total <= maxBytes) return output;

    const lines = output.split('\n');
    const half = Math.floor(maxBytes / 2);
    const byteCost = (line) => Buffer.byteLength(line, 'utf8') + 1;

    const head = [];
    let headBytes = 0;
    for (const line of lines) {
      if (headBytes + byteCost(line) > half) break;
      head.push(line);
      headBytes += byteCost(line);
    }

    const tail = [];
    let tailBytes = 0;
    for (let i = lines.length - 1; i >= head.length; i--) {
      if (tailBytes + byteCost(lines[i]) > half) break;
      tail.unshift(lines[i]);
      tailBytes += byteCost(lines[i]);
    }

    const omitted = Math.max(0, total - headBytes - tailBytes);
    return [...head, `... ${omitted} bytes omitted ...`, ...tail].join('\n');
  }

  /**
   * @param {'tail'|'full'|'match-only'} returnMode
   * @param {() => string} getFullText - Lazy: only evaluated for 'full'
   * @param {{ lines: string[], partial: string }} tailTracker
   * @param {boolean} [truncated]
   */
  _formatWaitOutput(returnMode, getFullText, tailTracker, truncated = false) {
    if (returnMode === 'match-only') return '';
    if (returnMode === 'full') {
      const text = getFullText().trim();
      return truncated ? `... [output truncated due to buffer limits] ...\n${text}` : text;
    }
    return this._tailTrackerToOutput(tailTracker);
  }

  _tailOutput(output, tailLines) {
    const lines = output.split('\n');
    if (lines.length <= tailLines) {
      return output;
    }
    return lines.slice(-tailLines).join('\n');
  }

  _createTailTracker() {
    return {
      lines: [],
      partial: '',
    };
  }

  _appendToTailTracker(tracker, cleanData, tailLines) {
    const parts = cleanData.split(/\r?\n/);
    tracker.partial += parts[0] ?? '';

    for (let i = 1; i < parts.length; i++) {
      tracker.lines.push(tracker.partial);
      tracker.partial = parts[i];
    }

    const overflow = tracker.lines.length - tailLines;
    if (overflow > 0) {
      tracker.lines.splice(0, overflow);
    }
  }

  _tailTrackerToOutput(tracker) {
    const lines = tracker.partial ? [...tracker.lines, tracker.partial] : tracker.lines;
    return lines.join('\n').trim();
  }

  _sendProgress(sendNotification, progressToken, content, startTime, timeout) {
    try {
      const lines = content.split('\n').filter(Boolean);
      const lastLine = lines.length > 0 ? lines[lines.length - 1].slice(0, 200) : '';
      const elapsed = Math.round((Date.now() - startTime) / 1000);
      sendNotification({
        method: 'notifications/progress',
        params: {
          progressToken,
          progress: Date.now() - startTime,
          total: timeout,
          message: `[${elapsed}s] ${lastLine}`,
        },
      });
    } catch {
      // Progress notifications are best-effort
    }
  }
}
