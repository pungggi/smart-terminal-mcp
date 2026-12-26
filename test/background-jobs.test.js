import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { BackgroundJobManager, buildShellInvocation } from '../src/background-jobs.js';
import { SessionManager } from '../src/session-manager.js';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'stm-bg-jobs-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function createMockChild() {
  const child = new EventEmitter();
  child.pid = 999;
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  return child;
}

test('buildShellInvocation shapes shell arguments appropriately', () => {
  const pwsh = buildShellInvocation('pwsh.exe', ['-NoLogo'], 'echo hi');
  assert.deepEqual(pwsh.args, ['-NoLogo', '-NonInteractive', '-Command', 'echo hi']);
  assert.equal(pwsh.windowsVerbatimArguments, false);

  const cmd = buildShellInvocation('cmd.exe', [], 'echo hi');
  assert.deepEqual(cmd.args, ['/d', '/s', '/c', '"echo hi"']);
  assert.equal(cmd.windowsVerbatimArguments, true);

  const bash = buildShellInvocation('bash', [], 'echo hi');
  assert.deepEqual(bash.args, ['-c', 'echo hi']);
  assert.equal(bash.windowsVerbatimArguments, false);
});

test('BackgroundJobManager starts and tracks jobs', async () => {
  const child = createMockChild();
  const spawnCalls = [];
  const manager = new BackgroundJobManager({
    spawn: (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      setTimeout(() => child.emit('spawn'), 10);
      return child;
    },
    detectShell: () => ({ shell: 'bash', args: [] }),
    resolveCwd: async () => '/mock/cwd',
    logDir: null, // Disable file logging for tests
  });

  const job = await manager.start({ command: 'echo hello' });
  
  assert.equal(job.command, 'echo hello');
  assert.equal(job.cwd, '/mock/cwd');
  assert.equal(job.alive, true);
  
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].cmd, 'bash');
  assert.deepEqual(spawnCalls[0].args, ['-c', 'echo hello']);
  assert.equal(spawnCalls[0].opts.cwd, '/mock/cwd');
  
  const list = manager.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, job.id);
  
  // Test reading output
  child.stdout.emit('data', 'hello\n');
  child.stdout.emit('data', 'world');
  
  const read = job.read();
  assert.equal(read.output, 'hello\nworld');
  assert.equal(read.position, 11);
  
  // Test job exit
  child.emit('close', 0, null);
  assert.equal(job.alive, false);
  assert.equal(job.exitCode, 0);
  assert.equal(manager.list()[0].alive, false);
});

test('BackgroundJobManager stops job and invokes killTree', async () => {
  const child = createMockChild();
  let killTreePid = null;
  const manager = new BackgroundJobManager({
    spawn: () => {
      setTimeout(() => child.emit('spawn'), 1);
      return child;
    },
    detectShell: () => ({ shell: 'sh', args: [] }),
    resolveCwd: async () => '/',
    killTree: (pid) => {
      killTreePid = pid;
      return { ok: true };
    },
    logDir: null,
  });

  const job = await manager.start({ command: 'sleep 10' });
  manager.stop(job.id);
  
  assert.equal(killTreePid, child.pid);
});

test('BackgroundJobManager ensures capacity by evicting oldest finished', async () => {
  const manager = new BackgroundJobManager({
    spawn: () => {
      const child = createMockChild();
      setTimeout(() => child.emit('spawn'), 1);
      return child;
    },
    detectShell: () => ({ shell: 'sh', args: [] }),
    resolveCwd: async () => '/',
    logDir: null,
    maxJobs: 2,
  });

  const job1 = await manager.start({ command: '1' });
  const job2 = await manager.start({ command: '2' });

  // Mark job1 as finished
  job1._child.emit('close', 0, null);

  // Starting a 3rd job should evict job1 (max 2)
  const job3 = await manager.start({ command: '3' });

  const list = manager.list();
  assert.equal(list.length, 2);
  assert.ok(list.some(j => j.id === job2.id));
  assert.ok(list.some(j => j.id === job3.id));
  assert.ok(!list.some(j => j.id === job1.id));
});

async function startMockJob() {
  const child = createMockChild();
  const manager = new BackgroundJobManager({
    spawn: () => {
      setTimeout(() => child.emit('spawn'), 1);
      return child;
    },
    detectShell: () => ({ shell: 'sh', args: [] }),
    resolveCwd: async () => '/',
    logDir: null,
  });
  const job = await manager.start({ command: 'echo hello' });
  return { job, child };
}

test('waitUntilExit resolves immediately for an exited job with output tail', async () => {
  const { job, child } = await startMockJob();
  child.stdout.emit('data', 'done output\n');
  child.emit('close', 7, null);

  const result = await job.waitUntilExit({ timeout: 5000, maxLines: 10 });

  assert.equal(result.reason, 'exit');
  assert.equal(result.exitCode, 7);
  assert.equal(result.alive, false);
  assert.equal(result.output, 'done output');
});

test('waitUntilExit blocks until the job exits', async () => {
  const { job, child } = await startMockJob();
  child.stdout.emit('data', 'working\n');

  const resultPromise = job.waitUntilExit({ timeout: 5000 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(job.alive, true, 'should still be waiting');

  child.emit('close', 0, null);
  const result = await resultPromise;

  assert.equal(result.reason, 'exit');
  assert.equal(result.exitCode, 0);
  assert.equal(result.alive, false);
  assert.ok(result.output.includes('working'));
});

test('waitUntilExit returns timeout status while the job is still running', async () => {
  const { job } = await startMockJob();

  const result = await job.waitUntilExit({ timeout: 30 });

  assert.equal(result.reason, 'timeout');
  assert.equal(result.alive, true);
  assert.equal(result.exitCode, null);
});

test('BackgroundJobManager disables disk logging when maxLogBytes is 0 or null', async () => {
  await withTempDir(async (dir) => {
    for (const maxLogBytes of [0, null]) {
      const child = createMockChild();
      const manager = new BackgroundJobManager({
        spawn: () => {
          setTimeout(() => child.emit('spawn'), 1);
          return child;
        },
        detectShell: () => ({ shell: 'sh', args: [] }),
        resolveCwd: async () => '/',
        logDir: dir,
        maxLogBytes,
      });

      const job = await manager.start({ command: 'echo disabled' });
      assert.equal(job.logPath, null);
      child.stdout.emit('data', 'hello');
      child.emit('close', 0, null);
    }
  });
});

test('BackgroundJobManager scopes default logDir per process', async () => {
  const child = createMockChild();
  const manager = new BackgroundJobManager({
    spawn: () => {
      setTimeout(() => child.emit('spawn'), 1);
      return child;
    },
    detectShell: () => ({ shell: 'sh', args: [] }),
    resolveCwd: async () => '/',
    staleLogTtlMs: null,
    cleanupLogsOnStop: true,
  });

  const job = await manager.start({ command: 'echo isolated' });
  try {
    assert.ok(job.logPath);
    const pidDir = dirname(job.logPath);
    assert.equal(basename(pidDir), String(process.pid));
    assert.equal(basename(dirname(pidDir)), 'smart-terminal-mcp-jobs');
  } finally {
    child.emit('close', 0, null);
    manager.stopAll();
  }
});

test('BackgroundJobManager rotates job logs and keeps job output intact', async () => {
  await withTempDir(async (dir) => {
    const child = createMockChild();
    const manager = new BackgroundJobManager({
      spawn: () => {
        setTimeout(() => child.emit('spawn'), 1);
        return child;
      },
      detectShell: () => ({ shell: 'sh', args: [] }),
      resolveCwd: async () => '/',
      logDir: dir,
      maxLogBytes: 10,
      maxLogFiles: 2,
    });

    const job = await manager.start({ command: 'echo spam' });
    const logPath = job.logPath;
    assert.ok(logPath);

    child.stdout.emit('data', '1234567890');
    child.stdout.emit('data', 'abcdef');
    child.stdout.emit('data', 'ABCDEFGH');
    child.emit('close', 0, null);

    assert.equal(readFileSync(`${logPath}.1`, 'utf8'), 'abcdef');
    assert.equal(readFileSync(logPath, 'utf8'), 'ABCDEFGH');
    assert.equal(job.read().output, '1234567890abcdefABCDEFGH');
  });
});

test('BackgroundJobManager deletes rotated logs when evicting oldest finished job', async () => {
  await withTempDir(async (dir) => {
    const manager = new BackgroundJobManager({
      spawn: () => {
        const child = createMockChild();
        setTimeout(() => child.emit('spawn'), 1);
        return child;
      },
      detectShell: () => ({ shell: 'sh', args: [] }),
      resolveCwd: async () => '/',
      logDir: dir,
      maxJobs: 1,
      maxLogBytes: 5,
      maxLogFiles: 2,
    });

    const job1 = await manager.start({ command: '1' });
    const job1LogPath = job1.logPath;
    job1._child.stdout.emit('data', '12345');
    job1._child.stdout.emit('data', '6789');
    job1._child.emit('close', 0, null);

    assert.equal(existsSync(job1LogPath), true);
    assert.equal(existsSync(`${job1LogPath}.1`), true);

    const job2 = await manager.start({ command: '2' });
    assert.equal(existsSync(job1LogPath), false);
    assert.equal(existsSync(`${job1LogPath}.1`), false);
    assert.equal(job1.logPath, null);
    assert.equal(existsSync(job2.logPath), true);

    job2._child.emit('close', 0, null);
  });
});

test('BackgroundJobManager cleans up log files on spawn failure', async () => {
  await withTempDir(async (dir) => {
    let createdFiles = [];
    const manager = new BackgroundJobManager({
      spawn: () => {
        const child = createMockChild();
        setTimeout(() => child.emit('error', new Error('ENOENT')), 1);
        return child;
      },
      detectShell: () => ({ shell: 'sh', args: [] }),
      resolveCwd: async () => '/',
      logDir: dir,
    });

    await assert.rejects(() => manager.start({ command: 'missing' }), /Failed to start background job/);
    const { readdirSync } = await import('node:fs');
    createdFiles = readdirSync(dir);
    assert.deepEqual(createdFiles, []);
  });
});

test('stopAll and SessionManager.destroyAll support opt-in log cleanup', async () => {
  await withTempDir(async (dir) => {
    const child = createMockChild();
    const jobs = new BackgroundJobManager({
      spawn: () => {
        setTimeout(() => child.emit('spawn'), 1);
        return child;
      },
      detectShell: () => ({ shell: 'sh', args: [] }),
      resolveCwd: async () => '/',
      killTree: () => ({ ok: true }),
      logDir: dir,
    });
    const manager = new SessionManager({ jobs });

    const job = await manager.jobs.start({ command: 'sleep 10' });
    const logPath = job.logPath;
    child.stdout.emit('data', 'hello');
    assert.equal(existsSync(logPath), true);

    // Default stopAll preserves logs.
    jobs.stopAll();
    assert.equal(existsSync(logPath), true);

    // Explicit cleanupLogs removes them.
    manager.destroyAll({ cleanupLogs: true });
    assert.equal(existsSync(logPath), false);
    assert.equal(job.logPath, null);
  });
});
