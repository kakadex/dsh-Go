// Files the App hands a live session land under its folder's .dsh-go/uploads,
// in one piece or in chunks, and nowhere else.
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentHub as HostHub } from '../agent-host/lib/agents/hub.js';
import { createAgentCommands as hostCommands, runAgentCommand as hostRun } from '../agent-host/lib/agents/commands.js';
import { FileUploads as HostUploads } from '../agent-host/lib/agents/file-upload.js';
import { AgentHub as BridgeHub } from '../bridge/dsh-go-bridge/lib/agents/hub.js';
import { createAgentCommands as bridgeCommands, runAgentCommand as bridgeRun } from '../bridge/dsh-go-bridge/lib/agents/commands.js';
import { FileUploads as BridgeUploads } from '../bridge/dsh-go-bridge/lib/agents/file-upload.js';

const b64 = text => Buffer.from(text).toString('base64');
const ok = reply => { assert.equal(reply.ok, true, JSON.stringify(reply.error)); return reply.result; };
const fails = (reply, code) => { assert.equal(reply.ok, false); assert.equal(reply.error.code, code); };
const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

async function fixture(t, Hub, commands, run) {
  const root = mkdtempSync(join(tmpdir(), 'agent-upload-')), cwd = join(root, 'project');
  mkdirSync(cwd);
  const backend = { id: 'codex', descriptor: { label: 'Fixture' }, async open(target) {
    return { ref: { backendId: 'codex', sessionId: target.sessionId }, cwd, status: 'idle', capabilities: {},
      history: async () => [], subscribe: () => () => {}, async dispose() {} };
  } };
  const hub = new Hub({ dataRoot: join(root, 'host'),
    load: async () => ({ codexBackend: backend, claudeBackend: { id: 'claude' }, ACP_PRESETS: [] }) });
  const ops = commands(hub);
  t.after(async () => { await hub.dispose(); rmSync(root, { recursive: true, force: true }); });
  await hub.start({ backendId: 'codex', target: { kind: 'resume', sessionId: 'same', cwd } });
  const uploads = join(cwd, '.dsh-go', 'uploads');
  return { cwd, uploads, hub, put: (message = {}) => run(ops, { op: 'put-file', key: 'codex/same', ...message }) };
}

for (const [name, Hub, commands, run] of [['host', HostHub, hostCommands, hostRun], ['bridge', BridgeHub, bridgeCommands, bridgeRun]]) {
  test(`${name}: a file lands in the session folder's uploads, kept out of git; a second of its name is numbered`, async t => {
    const f = await fixture(t, Hub, commands, run);
    const first = ok(await f.put({ name: 'notes.txt', data: b64('one') }));
    assert.equal(first.path, join(f.uploads, 'notes.txt'));
    assert.equal(readFileSync(first.path, 'utf8'), 'one');
    assert.equal(readFileSync(join(f.cwd, '.dsh-go', '.gitignore'), 'utf8'), '*\n');
    assert.equal(ok(await f.put({ name: 'notes.txt', data: b64('two') })).path, join(f.uploads, 'notes-2.txt'));
    assert.equal(readFileSync(first.path, 'utf8'), 'one');
  });

  test(`${name}: a name is never a path`, async t => {
    const f = await fixture(t, Hub, commands, run);
    assert.equal(ok(await f.put({ name: '../../escape/../evil.sh', data: b64('x') })).path, join(f.uploads, 'evil.sh'));
    assert.equal(ok(await f.put({ name: 'C:\\Users\\me\\report.pdf', data: b64('x') })).path, join(f.uploads, 'report.pdf'));
    for (const name of ['..', '/', 'a/..', '', 42]) fails(await f.put({ name, data: b64('x') }), 'bad-request');
    fails(await f.put({ name: 'a.txt' }), 'bad-request');
    assert.deepEqual(readdirSync(f.uploads).sort(), ['evil.sh', 'report.pdf']);
    assert.deepEqual(readdirSync(f.cwd), ['.dsh-go']);
  });

  test(`${name}: chunks join in order and only the last one publishes the file`, async t => {
    const f = await fixture(t, Hub, commands, run);
    const { upload } = ok(await f.put({ name: 'big.bin', data: b64('abc'), more: true }));
    assert.equal(existsSync(join(f.uploads, 'big.bin')), false);
    assert.deepEqual(ok(await f.put({ name: 'big.bin', data: b64('def'), upload, more: true })), { upload });
    assert.equal(ok(await f.put({ name: 'big.bin', data: b64('g'), upload })).path, join(f.uploads, 'big.bin'));
    assert.equal(readFileSync(join(f.uploads, 'big.bin'), 'utf8'), 'abcdefg');
    fails(await f.put({ name: 'big.bin', data: b64('h'), upload }), 'not-found');
    assert.deepEqual(readdirSync(f.uploads), ['big.bin']);
  });

  test(`${name}: closing the session drops an upload that never finished`, async t => {
    const f = await fixture(t, Hub, commands, run);
    ok(await f.put({ name: 'half.bin', data: b64('x'), more: true }));
    assert.equal(readdirSync(f.uploads).length, 1);
    await f.hub.dispose();
    assert.deepEqual(readdirSync(f.uploads), []);
    fails(await f.put({ name: 'late.txt', data: b64('x') }), 'not-live');
  });

  test(`${name}: failed file publication stays cleanup-owned without accepting another chunk`, {
    // This real I/O fixture relies on Linux's UTF-8 file-name byte limit.
    skip: process.platform !== 'linux',
  }, async t => {
    const f = await fixture(t, Hub, commands, run);
    const fileName = `${'文'.repeat(86)}.txt`; // 90 characters pass the API; 262 bytes cannot be renamed here.
    const { upload } = ok(await f.put({ name: fileName, data: b64('first'), more: true }));
    const final = await f.put({ name: fileName, data: b64('last'), upload });
    fails(final, 'failed');
    assert.match(final.error.message, /ENAMETOOLONG/);
    const part = () => readdirSync(f.uploads).filter(file => file.endsWith('.part')).map(file => readFileSync(join(f.uploads, file), 'utf8'));
    assert.deepEqual(part(), ['firstlast']);
    fails(await f.put({ name: fileName, data: b64('again'), upload, more: true }), 'not-found');
    assert.deepEqual(part(), ['firstlast'], 'a finished upload cannot append the final data twice');
    await f.hub.dispose();
    assert.deepEqual(readdirSync(f.uploads), []);
  });
}

for (const [name, Uploads] of [['host', HostUploads], ['bridge', BridgeUploads]]) {
  test(`${name}: upload refuses a linked .dsh-go or uploads directory and writes nothing outside`, t => {
    const root = mkdtempSync(join(tmpdir(), 'agent-upload-links-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const cwd = join(root, 'project'), outside = join(root, 'outside');
    mkdirSync(cwd); mkdirSync(outside);

    const linkedRoot = join(cwd, '.dsh-go');
    symlinkSync(outside, linkedRoot, DIR_LINK_TYPE);
    assert.throws(() => new Uploads(cwd).put({ name: 'note.txt', data: b64('x') }), /symbolic link/);
    assert.deepEqual(readdirSync(outside), []);
    assert.deepEqual(readdirSync(cwd), ['.dsh-go']);
    rmSync(linkedRoot, { force: true });

    const dot = join(cwd, '.dsh-go'), linkedUploads = join(dot, 'uploads');
    mkdirSync(dot);
    symlinkSync(outside, linkedUploads, DIR_LINK_TYPE);
    assert.throws(() => new Uploads(cwd).put({ name: 'note.txt', data: b64('x') }), /symbolic link/);
    assert.deepEqual(readdirSync(outside), []);
    assert.deepEqual(readdirSync(dot), ['uploads']);
  });

  test(`${name}: a linked .gitignore is not followed when the upload folder is created`, t => {
    const root = mkdtempSync(join(tmpdir(), 'agent-upload-ignore-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const cwd = join(root, 'project'), outside = join(root, 'outside');
    mkdirSync(cwd); mkdirSync(outside); mkdirSync(join(cwd, '.dsh-go'));
    const target = join(outside, 'target'), ignore = join(cwd, '.dsh-go', '.gitignore');
    try { symlinkSync(target, ignore, 'file'); }
    catch (error) {
      if (error?.code === 'EPERM' || error?.code === 'EACCES') { t.skip('OS does not allow file symlinks'); return; }
      throw error;
    }
    const { path } = new Uploads(cwd).put({ name: 'note.txt', data: b64('x') });
    assert.equal(readFileSync(path, 'utf8'), 'x');
    assert.equal(existsSync(target), false);
    assert.ok(lstatSync(ignore).isSymbolicLink());
  });

  test(`${name}: uploads use the canonical workspace path`, t => {
    const root = mkdtempSync(join(tmpdir(), 'agent-upload-real-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const real = join(root, 'real'), linked = join(root, 'linked');
    mkdirSync(real);
    symlinkSync(real, linked, DIR_LINK_TYPE);
    const { path } = new Uploads(linked).put({ name: 'note.txt', data: b64('x') });
    assert.equal(path, join(realpathSync.native(real), '.dsh-go', 'uploads', 'note.txt'));
    assert.equal(readFileSync(join(real, '.dsh-go', 'uploads', 'note.txt'), 'utf8'), 'x');
  });

  test(`${name}: one upload is bounded by its cumulative decoded bytes and an oversized chunk leaves no part`, t => {
    const root = mkdtempSync(join(tmpdir(), 'agent-upload-limit-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const cwd = join(root, 'project'), uploads = join(cwd, '.dsh-go', 'uploads');
    mkdirSync(cwd);
    const files = new Uploads(cwd, { maxBytes: 8 });
    const { upload } = files.put({ name: 'fit.bin', data: b64('12345'), more: true });
    assert.deepEqual(files.put({ name: 'fit.bin', data: b64('678'), upload, more: true }), { upload });
    assert.deepEqual(readdirSync(uploads), [`.${upload}.part`]);
    assert.throws(() => files.put({ name: 'fit.bin', data: b64('9'), upload }), error => error.code === 'too-large');
    assert.deepEqual(readdirSync(uploads), []);
    assert.throws(() => files.put({ name: 'fit.bin', data: b64('x'), upload, more: true }), error => error.code === 'not-found');
    // 正好等于上限可以发布，不因为边界值被拒绝。
    const done = files.put({ name: 'fit.bin', data: b64('12345678') });
    assert.equal(readFileSync(done.path, 'utf8'), '12345678');
    assert.deepEqual(readdirSync(uploads), ['fit.bin']);
    // 第一帧就超限时连 .dsh-go 都不创建。
    const other = join(root, 'other'); mkdirSync(other);
    const fresh = new Uploads(other, { maxBytes: 8 });
    assert.throws(() => fresh.put({ name: 'big.bin', data: b64('123456789') }), error => error.code === 'too-large');
    assert.deepEqual(readdirSync(other), []);
    assert.deepEqual(files.dispose(), []);
  });

  test(`${name}: publishing never replaces an existing name or follows a directory link there`, t => {
    const root = mkdtempSync(join(tmpdir(), 'agent-upload-publish-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const cwd = join(root, 'project'), outside = join(root, 'outside');
    mkdirSync(cwd); mkdirSync(outside);
    const files = new Uploads(cwd);
    files.put({ name: 'seed.txt', data: b64('seed') });
    const uploads = join(cwd, '.dsh-go', 'uploads');
    symlinkSync(outside, join(uploads, 'note.txt'), DIR_LINK_TYPE);
    const { path } = files.put({ name: 'note.txt', data: b64('new') });
    assert.equal(path, join(cwd, '.dsh-go', 'uploads', 'note-2.txt'));
    assert.equal(readFileSync(path, 'utf8'), 'new');
    assert.deepEqual(readdirSync(outside), []);
    assert.ok(lstatSync(join(uploads, 'note.txt')).isSymbolicLink());
    assert.deepEqual(files.dispose(), []);
  });
}
