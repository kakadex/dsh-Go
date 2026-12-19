// Files the App hands a live session. An agent reads files by path, so they
// are written into the session's own folder, under .dsh-go/uploads, which is
// kept out of git. A channel frame is capped, so a large file arrives in
// chunks: each but the last says `more`, and only the last publishes it.
//
// 上传目录来自被打开的工作区：.dsh-go 与 uploads 逐段 lstat，拒绝符号链接；
// 目录用已打开的句柄定位，文件独占创建、发布不覆盖已有文件，单个上传有总字节上限。
import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync,
  readSync, realpathSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { basename, extname, join } from 'node:path';
import { AgentError } from './errors.js';

/** 单个上传的累计字节上限，与 App 的单文件选择上限一致。 */
export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

// Linux/Android 用已打开的目录 fd 拼出相对路径，相当于 openat；其他平台没有该接口。
const FD_RELATIVE = process.platform === 'linux' && existsSync('/proc/self/fd');
const DIR_FLAGS = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);
const NEW_FILE_FLAGS = constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOSYS', 'EOPNOTSUPP', 'ENOTSUP']);

/** The App's name is a file name, never a path: its last segment, without control characters. */
function fileName(name) {
  const leaf = name.split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!leaf || leaf === '.' || leaf === '..' || leaf.length > 200) throw new AgentError('bad-request', 'name is not a file name');
  return leaf;
}

const missing = message => Object.assign(new Error(message), { code: 'ENOENT' });

/** 目录项必须是真实目录：符号链接（含 Windows junction）一律拒绝。 */
function checkDirectory(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info === undefined) return undefined;
  if (info.isSymbolicLink()) throw new AgentError('failed', 'upload directory is a symbolic link');
  if (!info.isDirectory()) throw new AgentError('failed', 'upload path is not a directory');
  return info;
}

/** 打开并固定目录，确认打开的正是刚才 lstat 看到的那个目录。 */
function pinDirectory(path) {
  const before = checkDirectory(path);
  if (before === undefined) return undefined;
  const fd = openSync(path, DIR_FLAGS);
  try {
    const info = fstatSync(fd);
    if (!info.isDirectory() || info.dev !== before.dev || info.ino !== before.ino) {
      throw new AgentError('failed', 'upload directory changed while opening');
    }
    return { fd, dev: info.dev, ino: info.ino };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export class FileUploads {
  #cwd;
  #root;
  #dir;
  #maxBytes;
  #unfinished = new Map(); // upload id -> { id, name, base, fd, bytes, ended? }

  constructor(cwd, { maxBytes = MAX_UPLOAD_BYTES } = {}) {
    // 先解析工作区自身，后续只相对规范路径逐段检查。
    this.#cwd = realpathSync.native(cwd);
    this.#root = join(this.#cwd, '.dsh-go');
    this.#dir = join(this.#root, 'uploads');
    this.#maxBytes = maxBytes;
  }

  /**
   * 逐段 lstat 并打开 .dsh-go/uploads，返回以目录句柄为根的路径助手。
   * 目录缺失时只在 create 为真时创建；缺失或被替换都不会沿可疑路径写入或删除。
   */
  #ensureUploads(create = true) {
    const cwd = this.#cwd;
    if (checkDirectory(cwd) === undefined) {
      if (!create) throw missing('workspace is missing');
      throw new AgentError('failed', 'workspace is missing');
    }
    const cwdPin = pinDirectory(cwd);
    if (cwdPin === undefined) throw missing('workspace is missing');
    let rootPin;
    let dirPin;
    try {
      const atCwd = name => FD_RELATIVE ? `/proc/self/fd/${cwdPin.fd}/${name}` : join(cwd, name);
      const rootPath = atCwd('.dsh-go');
      if (checkDirectory(rootPath) === undefined) {
        if (!create) throw missing('upload directory is missing');
        try { mkdirSync(rootPath); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        if (checkDirectory(rootPath) === undefined) throw new AgentError('failed', 'upload directory could not be created');
      }
      rootPin = pinDirectory(rootPath);
      if (rootPin === undefined) throw missing('upload directory is missing');
      const atRoot = name => FD_RELATIVE ? `/proc/self/fd/${rootPin.fd}/${name}` : join(this.#root, name);
      const dirPath = atRoot('uploads');
      if (checkDirectory(dirPath) === undefined) {
        if (!create) throw missing('upload directory is missing');
        try { mkdirSync(dirPath); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        if (checkDirectory(dirPath) === undefined) throw new AgentError('failed', 'upload directory could not be created');
      }
      dirPin = pinDirectory(dirPath);
      if (dirPin === undefined) throw missing('upload directory is missing');
      const ignore = atRoot('.gitignore');
      if (create && lstatSync(ignore, { throwIfNoEntry: false }) === undefined) {
        try {
          const fd = openSync(ignore, 'wx', 0o600);
          try { writeFileSync(fd, '*\n'); } finally { closeSync(fd); }
        } catch (error) {
          // 已存在（包括符号链接）就不碰它：不跟随链接改写外部文件。
          if (error.code !== 'EEXIST') throw error;
        }
      }
      if (!FD_RELATIVE) {
        // Windows 没有 fd 相对路径：每次使用前重新核对目录身份，缩小被替换的窗口。
        const cwdNow = checkDirectory(cwd), rootNow = checkDirectory(rootPath);
        if (cwdNow === undefined || cwdNow.dev !== cwdPin.dev || cwdNow.ino !== cwdPin.ino ||
          rootNow === undefined || rootNow.dev !== rootPin.dev || rootNow.ino !== rootPin.ino) {
          throw new AgentError('failed', 'upload directory changed while opening');
        }
      }
      const at = name => FD_RELATIVE ? `/proc/self/fd/${dirPin.fd}/${name}` : join(this.#dir, name);
      return { fd: dirPin.fd, at };
    } catch (error) {
      if (dirPin !== undefined) closeSync(dirPin.fd);
      throw error;
    } finally {
      if (rootPin !== undefined) closeSync(rootPin.fd);
      closeSync(cwdPin.fd);
    }
  }

  /** One chunk of base64 `data`. With `more` the reply names the upload to go on with; without, the file's path. */
  put({ name, data, upload, more }) {
    let part = this.#unfinished.get(upload);
    if (upload !== undefined && (!part || part.ended)) throw new AgentError('not-found', 'this upload is not in progress');
    const bytes = Buffer.from(data, 'base64');
    const tooLarge = () => new AgentError('too-large', `an upload may be ${this.#maxBytes} bytes at most`);
    if (part === undefined && bytes.length > this.#maxBytes) throw tooLarge();
    const directory = this.#ensureUploads();
    try {
      if (part === undefined) {
        const id = randomUUID();
        part = { id, name: fileName(name), base: `.${id}.part`, fd: undefined, bytes: 0 };
        // 独占创建（O_EXCL + O_NOFOLLOW）：不会打开或跟随同名符号链接。
        part.fd = openSync(directory.at(part.base), NEW_FILE_FLAGS, 0o600);
        this.#unfinished.set(id, part);
      } else if (bytes.length > this.#maxBytes - part.bytes) {
        this.#discard(part, directory);
        throw tooLarge();
      }
      writeFileSync(part.fd, bytes);
      part.bytes += bytes.length;
      if (more) return { upload: part.id };
      // The final bytes are appended: retain cleanup ownership if publication
      // fails, but never let another chunk append them again.
      part.ended = true;
      const path = this.#publish(part, directory);
      if (part.base === undefined) this.#unfinished.delete(part.id);
      return { path };
    } finally {
      closeSync(directory.fd);
    }
  }

  #closePart(part) {
    if (part.fd === undefined) return;
    const fd = part.fd;
    part.fd = undefined;
    closeSync(fd);
  }

  /** 超限或放弃的上传：关闭并删除分片；删除失败时保留条目，交给 dispose 重试。 */
  #discard(part, directory) {
    this.#unfinished.delete(part.id);
    try { this.#closePart(part); } catch { /* 仍尝试删除分片，清理失败由 dispose 重试 */ }
    try { unlinkSync(directory.at(part.base)); }
    catch (error) {
      if (error.code !== 'ENOENT') {
        part.ended = true;
        this.#unfinished.set(part.id, part);
      }
    }
  }

  /** 删除分片路径；只有确认路径已移除（或不存在）才清空 base，保留清理归属。 */
  #removePart(part, directory) {
    try { unlinkSync(directory.at(part.base)); }
    catch (error) { if (error.code !== 'ENOENT') return; }
    part.base = undefined;
  }

  /** 发布到第一个空闲名字：优先硬链接（不覆盖、不跟随目标），不支持硬链接时独占创建再复制。 */
  #publish(part, directory) {
    const ext = extname(part.name), stem = basename(part.name, ext);
    for (let n = 1; ; n++) {
      const name = n === 1 ? part.name : `${stem}-${n}${ext}`;
      const target = directory.at(name);
      let linked = false;
      try {
        linkSync(directory.at(part.base), target);
        linked = true;
      } catch (error) {
        if (error.code === 'EEXIST') continue;
        if (!LINK_UNSUPPORTED.has(error.code)) throw error;
      }
      if (linked) {
        this.#closePart(part);
        this.#removePart(part, directory);
        return join(this.#dir, name);
      }
      if (this.#copyPublish(part, directory, name)) return join(this.#dir, name);
    }
  }

  /** 共享存储不支持硬链接时的退路：O_EXCL 创建最终文件，再从已打开的分片 fd 复制。 */
  #copyPublish(part, directory, name) {
    let out;
    try { out = openSync(directory.at(name), NEW_FILE_FLAGS, 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
    let complete = false;
    try {
      const buffer = Buffer.alloc(64 * 1024);
      let position = 0;
      for (;;) {
        const read = readSync(part.fd, buffer, 0, buffer.length, position);
        if (read === 0) break;
        for (let at = 0; at < read;) at += writeSync(out, buffer, at, read - at);
        position += read;
      }
      complete = true;
    } finally {
      try { closeSync(out); } finally {
        if (!complete) { try { unlinkSync(directory.at(name)); } catch { /* 交给 dispose 清理分片 */ } }
      }
    }
    this.#closePart(part);
    this.#removePart(part, directory);
    return true;
  }

  dispose() {
    const failures = [];
    if (this.#unfinished.size === 0) return failures;
    let directory;
    try { directory = this.#ensureUploads(false); }
    catch (error) {
      if (error.code === 'ENOENT') {
        // 上传目录已不存在：分片也随之消失，只需关闭句柄。
        for (const [id, part] of this.#unfinished) {
          try { this.#closePart(part); this.#unfinished.delete(id); }
          catch (closeError) { failures.push({ id, error: closeError }); }
        }
        return failures;
      }
      // 目录被符号链接或非目录占据：不能沿该路径删除，关闭句柄并保留失败供上层重试。
      for (const [id, part] of this.#unfinished) {
        try { this.#closePart(part); } catch (closeError) { failures.push({ id, error: closeError }); continue; }
        failures.push({ id, error });
      }
      return failures;
    }
    try {
      for (const [id, part] of this.#unfinished) {
        try {
          this.#closePart(part);
          try { unlinkSync(directory.at(part.base)); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          this.#unfinished.delete(id);
        } catch (error) { failures.push({ id, error }); }
      }
    } finally { closeSync(directory.fd); }
    return failures;
  }
}
