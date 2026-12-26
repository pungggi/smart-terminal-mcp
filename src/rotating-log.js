import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { log } from './logger.js';

export const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024; // 10 MiB per log file
export const DEFAULT_MAX_LOG_FILES = 2; // Active .log + one .log.1 backup
export const DEFAULT_STALE_LOG_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

// POSIX modes only. On Windows NTFS these mode bits are ignored, so access
// control relies on the per-user temp directory ACLs.
export const LOG_DIR_MODE = 0o700;
export const LOG_FILE_MODE = 0o600;

const OPEN_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_TRUNC |
  (fsConstants.O_NOFOLLOW || 0);

const TRANSIENT_LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const IGNORED_RMDIR_CODES = new Set(['ENOENT', 'ENOTEMPTY', 'EEXIST', ...TRANSIENT_LOCK_CODES]);
const PID_DIR_RE = /^\d+$/;
const JOB_LOG_FILE_RE = /^job-[0-9a-f]+\.log(\.\d+)?$/;

const DEFAULT_FS = {
  openSync,
  writeSync,
  closeSync,
  renameSync,
  unlinkSync,
  readdirSync,
  lstatSync,
  rmdirSync,
};

/**
 * Validate and normalize `maxLogBytes`.
 * `undefined` selects the default; `null` or `0` disables disk logging.
 * @param {number | null | undefined} value
 * @returns {number | null}
 */
export function normalizeMaxLogBytes(value) {
  if (value === undefined) return DEFAULT_MAX_LOG_BYTES;
  if (value === null || value === 0) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError('maxLogBytes must be a positive safe integer, 0, or null.');
  }
  return value;
}

/**
 * Validate and normalize `maxLogFiles` (active file plus rotated backups).
 * @param {number | undefined} value
 * @returns {number}
 */
export function normalizeMaxLogFiles(value) {
  if (value === undefined) return DEFAULT_MAX_LOG_FILES;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError('maxLogFiles must be a safe integer >= 1.');
  }
  return value;
}

/**
 * Validate and normalize `staleLogTtlMs`.
 * `undefined` selects the default; `null` or `0` disables stale-log sweeping.
 * @param {number | null | undefined} value
 * @returns {number | null}
 */
export function normalizeStaleLogTtlMs(value) {
  if (value === undefined) return DEFAULT_STALE_LOG_TTL_MS;
  if (value === null || value === 0) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError('staleLogTtlMs must be a positive finite number, 0, or null.');
  }
  return value;
}

/**
 * Delete a file without throwing. Tolerates missing files and Windows
 * transient lock errors (`EBUSY`/`EPERM`/`EACCES`).
 * @param {string} filePath
 * @param {{ fs?: typeof DEFAULT_FS, onError?: (msg: string) => void, label?: string }} [opts]
 * @returns {boolean} True when the file was removed
 */
export function safeUnlink(filePath, { fs = DEFAULT_FS, onError = log, label = filePath } = {}) {
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    onError(`Failed to remove log file ${label} (${err?.code ?? 'error'}): ${err?.message ?? err}`);
    return false;
  }
}

/**
 * Remove a directory only if empty, ignoring expected non-fatal errors.
 * @param {string} dirPath
 * @param {{ fs?: typeof DEFAULT_FS, onError?: (msg: string) => void }} [opts]
 */
export function removeEmptyDir(dirPath, { fs = DEFAULT_FS, onError = log } = {}) {
  try {
    fs.rmdirSync(dirPath);
  } catch (err) {
    if (IGNORED_RMDIR_CODES.has(err?.code)) return;
    onError(`Failed to remove log directory ${dirPath}: ${err?.message ?? err}`);
  }
}

/**
 * Best-effort check whether a PID still exists.
 * Treats `EPERM` (owned by another user) as alive.
 * @param {number} pid
 * @param {typeof process.kill} [kill]
 * @returns {boolean}
 */
export function isPidAlive(pid, kill = (target, sig) => process.kill(target, sig)) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

/**
 * Sweep stale per-process job log subdirectories belonging to dead processes.
 * Only inspects numeric `<pid>` subdirectories and only removes regular files
 * matching `JOB_LOG_FILE_RE` whose mtime is older than `ttlMs`. Never follows
 * symlinks and never throws.
 * @param {string} rootDir
 * @param {object} [opts]
 * @param {number | null} [opts.ttlMs]
 * @param {number} [opts.currentPid]
 * @param {number} [opts.now]
 * @param {(pid: number) => boolean} [opts.isAlive]
 * @param {typeof DEFAULT_FS} [opts.fs]
 * @param {(msg: string) => void} [opts.onError]
 * @returns {number} Number of stale log files removed
 */
export function sweepStaleLogDirs(
  rootDir,
  {
    ttlMs = DEFAULT_STALE_LOG_TTL_MS,
    currentPid = process.pid,
    now = Date.now(),
    isAlive = isPidAlive,
    fs = DEFAULT_FS,
    onError = log,
  } = {},
) {
  if (!rootDir || !ttlMs) return 0;

  let entries;
  try {
    entries = fs.readdirSync(rootDir);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      onError(`Failed to scan stale job logs in ${rootDir}: ${err?.message ?? err}`);
    }
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    if (!PID_DIR_RE.test(entry)) continue;
    const pid = Number(entry);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === currentPid) continue;
    removed += sweepSinglePidDir(join(rootDir, entry), pid, { ttlMs, now, isAlive, fs, onError });
  }
  return removed;
}

function sweepSinglePidDir(dirPath, pid, { ttlMs, now, isAlive, fs, onError }) {
  let dirStat;
  try {
    dirStat = fs.lstatSync(dirPath);
  } catch {
    return 0;
  }
  if (!dirStat.isDirectory() || now - dirStat.mtimeMs < ttlMs || isAlive(pid)) {
    return 0;
  }

  let files;
  try {
    files = fs.readdirSync(dirPath);
  } catch {
    return 0;
  }

  let removed = 0;
  for (const name of files) {
    if (!JOB_LOG_FILE_RE.test(name)) continue;
    const filePath = join(dirPath, name);
    try {
      const fileStat = fs.lstatSync(filePath);
      if (!fileStat.isFile() || now - fileStat.mtimeMs < ttlMs) continue;
    } catch {
      continue;
    }
    if (safeUnlink(filePath, { fs, onError, label: filePath })) {
      removed++;
    }
  }
  removeEmptyDir(dirPath, { fs, onError });
  return removed;
}

/**
 * Find the end byte index <= `start + maxBytes` that avoids splitting a UTF-8
 * codepoint whenever `maxBytes` can hold at least one full character.
 * @param {Buffer} buf
 * @param {number} start
 * @param {number} maxBytes
 * @returns {number}
 */
function findUtf8ChunkEnd(buf, start, maxBytes) {
  const end = Math.min(start + maxBytes, buf.length);
  if (end >= buf.length) return end;
  let adjusted = end;
  while (adjusted > start && (buf[adjusted] & 0xc0) === 0x80) {
    adjusted--;
  }
  return adjusted > start ? adjusted : end;
}

function skipLeadingContinuations(buf, start) {
  let pos = start;
  while (pos < buf.length && (buf[pos] & 0xc0) === 0x80) {
    pos++;
  }
  return pos;
}

/**
 * Synchronous, bounded rotating log writer for a background job.
 *
 * Uses synchronous fd operations so rotation never races or drops chunks,
 * works inside `process.on('exit')` handlers, and closes file handles before
 * rename/unlink (important on Windows).
 */
export class RotatingFileLog {
  /**
   * @param {object} opts
   * @param {string} opts.id
   * @param {string} opts.logPath
   * @param {number} [opts.maxBytes] - Per-file byte cap before rotation
   * @param {number} [opts.maxFiles] - Total retained files (active + backups)
   * @param {typeof DEFAULT_FS} [opts.fs]
   * @param {(msg: string) => void} [opts.onError]
   */
  constructor({
    id,
    logPath,
    maxBytes = DEFAULT_MAX_LOG_BYTES,
    maxFiles = DEFAULT_MAX_LOG_FILES,
    fs = DEFAULT_FS,
    onError = log,
  }) {
    this._id = id;
    this._logPath = logPath;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError('maxBytes must be a positive safe integer.');
    }
    this._maxBytes = maxBytes;
    this._maxFiles = normalizeMaxLogFiles(maxFiles);
    this._fs = fs;
    this._onError = onError;
    /** @type {number | null} */
    this._fd = null;
    this._bytesWritten = 0;
    this._closed = false;
    this._failed = false;
  }

  get logPath() {
    return this._logPath;
  }

  get bytesWritten() {
    return this._bytesWritten;
  }

  /** @returns {string[]} Active log path followed by all possible backup paths. */
  getLogPaths() {
    const paths = [this._logPath];
    for (let i = 1; i < this._maxFiles; i++) {
      paths.push(this._backupPath(i));
    }
    return paths;
  }

  /**
   * Open (or truncate) the active log file. Never throws.
   * @returns {boolean} True if ready for writing
   */
  open() {
    if (this._closed || this._failed) return false;
    if (this._fd !== null) return true;
    try {
      this._fd = this._fs.openSync(this._logPath, OPEN_FLAGS, LOG_FILE_MODE);
      this._bytesWritten = 0;
      return true;
    } catch (err) {
      this._handleFatalError('open', err);
      return false;
    }
  }

  /**
   * Append a chunk, rotating whenever the active file would exceed `maxBytes`.
   * Never throws; on unrecoverable write errors the log is disabled cleanly.
   * @param {string | Buffer} chunk
   * @returns {boolean}
   */
  write(chunk) {
    if (this._closed || this._failed || chunk == null) return false;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    if (buf.length === 0) return true;
    if (this._fd === null && !this.open()) return false;

    if (buf.length > this._maxBytes) {
      return this._writeOversized(buf);
    }
    return this._writeSlice(buf);
  }

  /** Close the active file descriptor. Idempotent and never throws. */
  end() {
    if (this._closed) return;
    this._closed = true;
    this._closeFd();
  }

  /** Close the active file descriptor and remove active + backup log files. */
  cleanup() {
    this.end();
    for (const filePath of this.getLogPaths()) {
      safeUnlink(filePath, { fs: this._fs, onError: this._onError, label: filePath });
    }
  }

  _writeOversized(buf) {
    const windowBytes = this._maxBytes * this._maxFiles;
    let offset = 0;
    if (buf.length > windowBytes) {
      const candidate = skipLeadingContinuations(buf, buf.length - windowBytes);
      offset = candidate < buf.length ? candidate : buf.length - this._maxBytes;
    }

    while (offset < buf.length) {
      const end = findUtf8ChunkEnd(buf, offset, this._maxBytes);
      if (!this._writeSlice(buf.subarray(offset, end))) return false;
      offset = end;
    }
    return true;
  }

  _writeSlice(buf) {
    if (this._bytesWritten > 0 && this._bytesWritten + buf.length > this._maxBytes) {
      if (!this._rotate()) return false;
    }

    try {
      let written = 0;
      while (written < buf.length) {
        const count = this._fs.writeSync(this._fd, buf, written, buf.length - written);
        if (count <= 0) {
          throw new Error('short write returned 0 bytes');
        }
        written += count;
      }
      this._bytesWritten += buf.length;
      return true;
    } catch (err) {
      this._handleFatalError('write', err);
      return false;
    }
  }

  _rotate() {
    this._closeFd();
    if (this._maxFiles === 1) {
      return this._reopenTruncated('rotate');
    }

    try {
      safeUnlink(this._backupPath(this._maxFiles - 1), {
        fs: this._fs,
        onError: this._onError,
        label: this._backupPath(this._maxFiles - 1),
      });
      for (let i = this._maxFiles - 2; i >= 1; i--) {
        this._renameIfExists(this._backupPath(i), this._backupPath(i + 1));
      }
      this._renameIfExists(this._logPath, this._backupPath(1));
    } catch (err) {
      if (!TRANSIENT_LOCK_CODES.has(err?.code)) {
        this._handleFatalError('rotate', err);
        return false;
      }
      // On Windows an external reader/scanner can lock a backup during rename;
      // truncate the active file in place so disk usage stays bounded.
      this._onError(
        `Background job ${this._id} log rotation fell back to truncate (${err.code}): ${err.message}`,
      );
    }

    return this._reopenTruncated('rotate');
  }

  _reopenTruncated(phase) {
    try {
      this._fd = this._fs.openSync(this._logPath, OPEN_FLAGS, LOG_FILE_MODE);
      this._bytesWritten = 0;
      return true;
    } catch (err) {
      this._handleFatalError(phase, err);
      return false;
    }
  }

  _renameIfExists(src, dst) {
    try {
      this._fs.renameSync(src, dst);
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      throw err;
    }
  }

  _backupPath(index) {
    return `${this._logPath}.${index}`;
  }

  _closeFd() {
    if (this._fd === null) return;
    const fd = this._fd;
    this._fd = null;
    try {
      this._fs.closeSync(fd);
    } catch (err) {
      this._onError(`Background job ${this._id} log close error: ${err?.message ?? err}`);
    }
  }

  _handleFatalError(phase, err) {
    if (this._failed) return;
    this._failed = true;
    this._closeFd();
    const code = err?.code ? ` (${err.code})` : '';
    this._onError(`Background job ${this._id} log ${phase} error${code}: ${err?.message ?? err}`);
  }
}
