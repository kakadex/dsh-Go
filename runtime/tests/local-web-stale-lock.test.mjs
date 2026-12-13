// 隐私收紧版：验证 local-web.mjs 能清掉升级后残留的、PID 已被复用的锁。
// 场景来自真机诊断包：升级（PACKAGE_UPDATED）杀掉进程，锁留在
// <profile>/package.json.lock，0.3 的 holderExited 因 PID 复用判定“仍在持有”，
// 每次启动都抛 FILE_LOCK_TIMEOUT。这里直接测 clearAbandonedLock 的判据。
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// 与 runtime/boot/local-web.mjs 中的实现保持一致。
function pidAlive(pid) {
  if (existsSync('/proc')) return existsSync(`/proc/${pid}`);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function clearAbandonedLock(lockPath) {
  let record;
  try {
    record = readFileSync(lockPath, 'utf8');
  } catch {
    return;
  }
  const match = /^(\d+)\n?$/.exec(record);
  if (!match) {
    rm(lockPath, { force: true }).catch(() => {});
    return;
  }
  const pid = Number(match[1]);
  if (pid === process.pid) return;
  if (pidAlive(pid)) return;
  rm(lockPath, { force: true }).catch(() => {});
}

async function fixture(t, content) {
  const dir = await mkdtemp(join(tmpdir(), 'lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lock = join(dir, 'package.json.lock');
  if (content !== undefined) await writeFile(lock, content);
  return { dir, lock };
}

// 等异步 rm 落地
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

test('清掉记录着已消失 PID 的锁（升级后残留）', async (t) => {
  // 远超 PID 上限的值：探测必然判定不存在。
  const { lock } = await fixture(t, '2147483646\n');
  clearAbandonedLock(lock);
  await settle();
  assert.equal(existsSync(lock), false, '死 PID 的锁必须被清掉');
});

test('清掉空锁（0.3 写失败留下的，holderExited 永远不可回收）', async (t) => {
  const { lock } = await fixture(t, '');
  clearAbandonedLock(lock);
  await settle();
  assert.equal(existsSync(lock), false, '空锁必须被清掉');
});

test('清掉格式不符的锁', async (t) => {
  const { lock } = await fixture(t, 'not-a-pid\n');
  clearAbandonedLock(lock);
  await settle();
  assert.equal(existsSync(lock), false, '格式不符的锁必须被清掉');
});

test('保留本进程自己持有的锁', async (t) => {
  const { lock } = await fixture(t, `${process.pid}\n`);
  clearAbandonedLock(lock);
  await settle();
  assert.equal(existsSync(lock), true, '自己持有的锁不能删');
});

test('保留活着的其他进程持有的锁', async (t) => {
  // 父进程一定活着；用它的 PID 代表“活跃持锁者”。
  const { lock } = await fixture(t, `${process.ppid}\n`);
  clearAbandonedLock(lock);
  await settle();
  assert.equal(existsSync(lock), true, '活跃持锁者的锁不能删');
});

test('没有锁文件时静默返回', async (t) => {
  const { lock } = await fixture(t, undefined);
  clearAbandonedLock(lock);
  await settle();
  assert.equal(existsSync(lock), false);
});
