import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeMaxLogBytes,
  normalizeMaxLogFiles,
  normalizeStaleLogTtlMs,
  RotatingFileLog,
  safeUnlink,
  sweepStaleLogDirs,
} from '../src/rotating-log.js';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'stm-rotating-log-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('option validators accept defaults/disable values and reject invalid inputs', () => {
  assert.ok(normalizeMaxLogBytes(undefined) > 0);
  assert.equal(normalizeMaxLogBytes(0), null);
  assert.equal(normalizeMaxLogBytes(null), null);
  assert.equal(normalizeMaxLogBytes(1024), 1024);
  assert.throws(() => normalizeMaxLogBytes(-1), RangeError);
  assert.throws(() => normalizeMaxLogBytes(1.5), RangeError);
  assert.throws(() => normalizeMaxLogBytes(Number.NaN), RangeError);
  assert.throws(() => normalizeMaxLogBytes(Number.POSITIVE_INFINITY), RangeError);

  assert.equal(normalizeMaxLogFiles(undefined), 2);
  assert.equal(normalizeMaxLogFiles(1), 1);
  assert.throws(() => normalizeMaxLogFiles(0), RangeError);
  assert.throws(() => normalizeMaxLogFiles(-2), RangeError);
  assert.throws(() => normalizeMaxLogFiles(2.5), RangeError);

  assert.ok(normalizeStaleLogTtlMs(undefined) > 0);
  assert.equal(normalizeStaleLogTtlMs(0), null);
  assert.equal(normalizeStaleLogTtlMs(null), null);
  assert.equal(normalizeStaleLogTtlMs(5000), 5000);
  assert.throws(() => normalizeStaleLogTtlMs(-10), RangeError);
  assert.throws(() => normalizeStaleLogTtlMs(Number.POSITIVE_INFINITY), RangeError);
});

test('RotatingFileLog rejects non-positive maxBytes directly', () => {
  assert.throws(
    () => new RotatingFileLog({ id: 'job-0', logPath: '/tmp/job-0.log', maxBytes: 0 }),
    RangeError,
  );
  assert.throws(
    () => new RotatingFileLog({ id: 'job-0', logPath: '/tmp/job-0.log', maxBytes: -5 }),
    RangeError,
  );
});

test('RotatingFileLog rotates at maxBytes with maxFiles=2 and keeps chunks intact', () => {
  withTempDir((dir) => {
    const logPath = join(dir, 'job-11111111.log');
    const writer = new RotatingFileLog({ id: 'job-11111111', logPath, maxBytes: 10, maxFiles: 2 });
    assert.equal(writer.open(), true);

    assert.equal(writer.write('123456'), true);
    assert.equal(writer.write('7890'), true); // Exactly 10 bytes — no rotation yet
    assert.equal(existsSync(`${logPath}.1`), false);
    assert.equal(readFileSync(logPath, 'utf8'), '1234567890');

    assert.equal(writer.write('abcde'), true); // Triggers rotation
    assert.equal(readFileSync(`${logPath}.1`, 'utf8'), '1234567890');
    assert.equal(readFileSync(logPath, 'utf8'), 'abcde');

    assert.equal(writer.write('123456'), true); // Triggers second rotation
    assert.equal(readFileSync(`${logPath}.1`, 'utf8'), 'abcde');
    assert.equal(readFileSync(logPath, 'utf8'), '123456');

    writer.end();
  });
});

test('RotatingFileLog shifts multiple backups when maxFiles=3', () => {
  withTempDir((dir) => {
    const logPath = join(dir, 'job-22222222.log');
    const writer = new RotatingFileLog({ id: 'job-22222222', logPath, maxBytes: 4, maxFiles: 3 });
    assert.equal(writer.open(), true);

    writer.write('aaaa');
    writer.write('bbbb');
    writer.write('cccc');
    writer.write('dddd');
    writer.end();

    assert.equal(readFileSync(logPath, 'utf8'), 'dddd');
    assert.equal(readFileSync(`${logPath}.1`, 'utf8'), 'cccc');
    assert.equal(readFileSync(`${logPath}.2`, 'utf8'), 'bbbb');
    assert.equal(existsSync(`${logPath}.3`), false);
  });
});

test('RotatingFileLog truncates in place when maxFiles=1', () => {
  withTempDir((dir) => {
    const logPath = join(dir, 'job-33333333.log');
    const writer = new RotatingFileLog({ id: 'job-33333333', logPath, maxBytes: 5, maxFiles: 1 });
    assert.equal(writer.open(), true);

    writer.write('12345');
    writer.write('abc');
    writer.end();

    assert.equal(readFileSync(logPath, 'utf8'), 'abc');
    assert.equal(existsSync(`${logPath}.1`), false);
  });
});

test('RotatingFileLog caps oversized chunks on UTF-8 boundaries and skips unreachable head', () => {
  withTempDir((dir) => {
    const logPath = join(dir, 'job-44444444.log');
    const writer = new RotatingFileLog({ id: 'job-44444444', logPath, maxBytes: 6, maxFiles: 2 });
    assert.equal(writer.open(), true);

    // 4-byte emoji should never be split across files when maxBytes >= 4.
    assert.equal(writer.write('abc😀def'), true);
    const active = readFileSync(logPath);
    const backup = readFileSync(`${logPath}.1`);
    assert.ok(active.length <= 6);
    assert.ok(backup.length <= 6);
    assert.equal(backup.toString('utf8'), '😀de');
    assert.equal(active.toString('utf8'), 'f');

    // Much larger than maxBytes * maxFiles: keeps tail without unbounded renames.
    const big = '012345'.repeat(200);
    assert.equal(writer.write(big), true);
    assert.equal(readFileSync(`${logPath}.1`, 'utf8'), '012345');
    assert.equal(readFileSync(logPath, 'utf8'), '012345');
    writer.end();
  });
});

test('RotatingFileLog makes forward progress when maxBytes is smaller than one UTF-8 character', () => {
  withTempDir((dir) => {
    const logPath = join(dir, 'job-45454545.log');
    const writer = new RotatingFileLog({ id: 'job-45454545', logPath, maxBytes: 2, maxFiles: 2 });
    assert.equal(writer.open(), true);

    assert.equal(writer.write('😀'), true);
    assert.ok(readFileSync(logPath).length <= 2);
    assert.ok(readFileSync(`${logPath}.1`).length <= 2);
    assert.equal(Buffer.concat([readFileSync(`${logPath}.1`), readFileSync(logPath)]).toString('utf8'), '😀');
    writer.end();
  });
});

test('RotatingFileLog loops on partial writeSync counts', () => {
  const writes = [];
  const fakeFs = {
    ...fs,
    openSync: () => 42,
    writeSync: (_fd, buf, offset, length) => {
      const step = Math.min(2, length);
      writes.push(buf.subarray(offset, offset + step).toString('utf8'));
      return step;
    },
    closeSync: () => {},
    unlinkSync: () => {},
    renameSync: () => {},
  };

  const writer = new RotatingFileLog({
    id: 'job-55555555',
    logPath: '/virtual/job-55555555.log',
    maxBytes: 100,
    maxFiles: 2,
    fs: fakeFs,
  });
  assert.equal(writer.open(), true);
  assert.equal(writer.write('abcdefg'), true);
  assert.deepEqual(writes, ['ab', 'cd', 'ef', 'g']);
  assert.equal(writer.bytesWritten, 7);
  writer.end();
});

test('RotatingFileLog disables logging cleanly and logs once on write error', () => {
  const errors = [];
  let closed = 0;
  let writeAttempts = 0;
  const fakeFs = {
    ...fs,
    openSync: () => 77,
    writeSync: () => {
      writeAttempts++;
      const err = new Error('No space left on device');
      err.code = 'ENOSPC';
      throw err;
    },
    closeSync: () => {
      closed++;
    },
  };

  const writer = new RotatingFileLog({
    id: 'job-66666666',
    logPath: '/virtual/job-66666666.log',
    maxBytes: 64,
    maxFiles: 2,
    fs: fakeFs,
    onError: (msg) => errors.push(msg),
  });
  assert.equal(writer.open(), true);
  assert.equal(writer.write('first'), false);
  assert.equal(writer.write('second'), false);
  assert.equal(writeAttempts, 1);
  assert.equal(closed, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /ENOSPC/);
});

test('RotatingFileLog falls back to truncate on Windows EBUSY/EPERM rename error', () => {
  withTempDir((dir) => {
    const errors = [];
    const logPath = join(dir, 'job-77777777.log');
    const fakeFs = {
      ...fs,
      renameSync: () => {
        const err = new Error('resource busy or locked');
        err.code = 'EBUSY';
        throw err;
      },
    };

    const writer = new RotatingFileLog({
      id: 'job-77777777',
      logPath,
      maxBytes: 5,
      maxFiles: 2,
      fs: fakeFs,
      onError: (msg) => errors.push(msg),
    });
    assert.equal(writer.open(), true);
    assert.equal(writer.write('12345'), true);
    assert.equal(writer.write('xy'), true);
    writer.end();

    assert.equal(readFileSync(logPath, 'utf8'), 'xy');
    assert.equal(errors.length, 1);
    assert.match(errors[0], /EBUSY/);
  });
});

test('RotatingFileLog.cleanup removes active and backup files and tolerates EBUSY/ENOENT', () => {
  withTempDir((dir) => {
    const logPath = join(dir, 'job-88888888.log');
    const writer = new RotatingFileLog({ id: 'job-88888888', logPath, maxBytes: 4, maxFiles: 3 });
    writer.open();
    writer.write('1111');
    writer.write('2222');
    writer.write('3333');

    assert.equal(existsSync(logPath), true);
    assert.equal(existsSync(`${logPath}.1`), true);
    assert.equal(existsSync(`${logPath}.2`), true);

    writer.cleanup();

    assert.equal(existsSync(logPath), false);
    assert.equal(existsSync(`${logPath}.1`), false);
    assert.equal(existsSync(`${logPath}.2`), false);
  });

  const errors = [];
  const fakeFs = {
    ...fs,
    unlinkSync: (path) => {
      const err = new Error(path.endsWith('.1') ? 'missing' : 'perm');
      err.code = path.endsWith('.1') ? 'ENOENT' : 'EPERM';
      throw err;
    },
  };
  assert.equal(safeUnlink('/virtual/a.log.1', { fs: fakeFs, onError: (m) => errors.push(m) }), false);
  assert.equal(errors.length, 0);
  assert.equal(safeUnlink('/virtual/a.log', { fs: fakeFs, onError: (m) => errors.push(m) }), false);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /EPERM/);
});

test('sweepStaleLogDirs removes only expired dead-PID job logs', () => {
  withTempDir((root) => {
    const now = 1_000_000;
    const ttlMs = 10_000;
    const oldTime = new Date(now - ttlMs - 1000);
    const recentTime = new Date(now - 1000);

    // Dead PID with only stale job logs -> deleted along with empty dir
    const deadDir = join(root, '1001');
    mkdirSync(deadDir);
    const deadLog = join(deadDir, 'job-deadbeef.log');
    const deadBackup = join(deadDir, 'job-deadbeef.log.1');
    writeFileSync(deadLog, 'old');
    writeFileSync(deadBackup, 'older');
    utimesSync(deadLog, oldTime, oldTime);
    utimesSync(deadBackup, oldTime, oldTime);
    utimesSync(deadDir, oldTime, oldTime);

    // Dead PID with an extra non-job file -> job log removed, dir + other file preserved
    const mixedDir = join(root, '1002');
    mkdirSync(mixedDir);
    const mixedJobLog = join(mixedDir, 'job-abcdef01.log');
    const otherFile = join(mixedDir, 'notes.txt');
    writeFileSync(mixedJobLog, 'old');
    writeFileSync(otherFile, 'keep');
    utimesSync(mixedJobLog, oldTime, oldTime);
    utimesSync(otherFile, oldTime, oldTime);
    utimesSync(mixedDir, oldTime, oldTime);

    // Live PID (even if old) -> preserved
    const liveDir = join(root, '2001');
    mkdirSync(liveDir);
    const liveLog = join(liveDir, 'job-12345678.log');
    writeFileSync(liveLog, 'live');
    utimesSync(liveLog, oldTime, oldTime);
    utimesSync(liveDir, oldTime, oldTime);

    // Dead PID but recent -> preserved
    const recentDir = join(root, '1003');
    mkdirSync(recentDir);
    const recentLog = join(recentDir, 'job-22334455.log');
    writeFileSync(recentLog, 'fresh');
    utimesSync(recentLog, recentTime, recentTime);
    utimesSync(recentDir, recentTime, recentTime);

    // Non-numeric dir -> preserved
    const namedDir = join(root, 'custom');
    mkdirSync(namedDir);
    const namedLog = join(namedDir, 'job-99999999.log');
    writeFileSync(namedLog, 'keep');
    utimesSync(namedLog, oldTime, oldTime);
    utimesSync(namedDir, oldTime, oldTime);

    // Current PID -> preserved even if marked dead by fake isAlive
    const currentDir = join(root, String(process.pid));
    mkdirSync(currentDir);
    const currentLog = join(currentDir, 'job-0000aaaa.log');
    writeFileSync(currentLog, 'self');
    utimesSync(currentLog, oldTime, oldTime);
    utimesSync(currentDir, oldTime, oldTime);

    // Symlink dir (skip gracefully on platforms denying unprivileged symlinks)
    const targetDir = join(root, 'target-outside');
    mkdirSync(targetDir);
    const targetFile = join(targetDir, 'job-eeeeeeee.log');
    writeFileSync(targetFile, 'target');
    utimesSync(targetFile, oldTime, oldTime);
    try {
      symlinkSync(targetDir, join(root, '1004'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      // Ignore EPERM on restricted Windows environments.
    }

    const removed = sweepStaleLogDirs(root, {
      ttlMs,
      now,
      isAlive: (pid) => pid === 2001,
    });

    assert.equal(removed, 3);
    assert.equal(existsSync(deadDir), false);
    assert.equal(existsSync(mixedJobLog), false);
    assert.equal(existsSync(otherFile), true);
    assert.equal(existsSync(liveLog), true);
    assert.equal(existsSync(recentLog), true);
    assert.equal(existsSync(namedLog), true);
    assert.equal(existsSync(currentLog), true);
    assert.equal(existsSync(targetFile), true);
  });
});
