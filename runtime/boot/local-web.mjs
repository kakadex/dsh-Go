// All local launch modes prepare the same profile before the CLI reads its bundles.
// Keep this outside the optional boot cache: a failed profile write must fail startup.
import './boot-cache.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

const [{ initProfile, readProfileManifest, resolveProfileDir }, { PROFILE_TEMPLATES }, { withFileLock, writeFileAtomic }] =
  await Promise.all([
    import('../dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js'),
    import('../dsh/node_modules/@deepseek-ai/dsh-official-bundles/lib/index.js'),
    import('../dsh/node_modules/@deepseek-ai/dsh-atomic-write/lib/index.js'),
  ]);

// The shim also admits Android's exact rescue invocation. Consume its official
// reset before adding the bundle, so the CLI cannot replace the result again.
const name = process.argv[2] === '--profile' ? process.argv[3] : 'web';
if (name !== 'web') {
  const { initializeProfileFromDefault } = await import('../dsh/node_modules/@deepseek-ai/dsh/lib/profile-boot.js');
  initializeProfileFromDefault(name, 'web');
  process.argv.splice(4, 2);
}
const dir = resolveProfileDir(name);
const filename = join(dir, 'package.json');
const bundle = '@deepseek-ai/dsh-client-ui-exec-host';
await mkdir(dir, { recursive: true });

// 隐私收紧版补丁：0.3 的 withFileLock 只在“记录里的 PID 确实不存在”时才回收锁
// （dsh-atomic-write/lib/index.js 的 holderExited 要求记录匹配 ^\d+\n$）。
// 升级（PACKAGE_UPDATED）会杀掉进程却来不及释放锁；PRoot 里 PID 空间与宿主共用，
// 重启后同一个 PID 常被新进程复用，于是残留锁被判为“仍在持有”，每次启动都在
// 2 秒后抛 FILE_LOCK_TIMEOUT，永不自愈。dsh-run 用独立包名和全新数据目录，所以不触发。
//
// 判据：锁内记录的 PID 若与本进程不同，且探测证明它已不存在，则持锁者已消失。
// 比“按 mtime 超时”可靠——升级后立刻重启也能清掉，且不会误删活跃写入者。
//
// 探测优先用 /proc/<pid>（Android 的 PRoot 里一定存在，且不像 kill 那样受权限干扰）；
// 没有 /proc 的环境（Windows 开发机）退回 process.kill(pid, 0)，ESRCH 才认为已消失。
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
    return; // 没有锁，正常路径
  }
  const match = /^(\d+)\n?$/.exec(record);
  if (!match) {
    // 空文件或格式不符：holderExited 永远返回 false，同样不可回收。
    rm(lockPath, { force: true }).catch(() => {});
    return;
  }
  const pid = Number(match[1]);
  if (pid === process.pid) return;
  if (pidAlive(pid)) return; // 持锁者仍活着
  rm(lockPath, { force: true }).catch(() => {});
}

clearAbandonedLock(`${filename}.lock`);
await withFileLock(filename, async () => {
  if (!existsSync(filename)) initProfile(dir, PROFILE_TEMPLATES.web.bundles);
  const manifest = readProfileManifest('dsh-app', dir);
  const dsh = manifest.dsh ?? {};
  const profile = dsh.profile ?? {};
  if (typeof dsh !== 'object' || Array.isArray(dsh) || typeof profile !== 'object' || Array.isArray(profile)) {
    throw new Error('dsh-app: web profile dsh and dsh.profile must be JSON objects');
  }
  const bundles = profile.bundles ?? [];
  if (!Array.isArray(bundles)) throw new Error('dsh-app: web profile bundles must be an array');
  if (bundles.includes(bundle)) return;
  const next = { ...manifest, dsh: { ...dsh, profile: { ...profile, bundles: [...bundles, bundle] } } };
  const mode = (await stat(filename)).mode & 0o777;
  await writeFileAtomic(filename, JSON.stringify(next, null, 2) + '\n', { mode });
});
