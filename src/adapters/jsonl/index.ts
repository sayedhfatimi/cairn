import type { Stats } from "node:fs";
import {
  access,
  appendFile,
  type FileHandle,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  asSessionId,
  CAIRN_SCHEMA_VERSION,
  type CanonicalEvent,
  ConcurrencyConflictError,
  InvariantViolationError,
  type LoadEventsOptions,
  type SessionId,
  type SessionStateSnapshot,
  type SessionStore,
  sha256Hex,
} from "../../core/index.js";
import { isJsonObject, parseSnapshotJson } from "../shared/store.js";

export const JSONL_ADAPTER_ID = "jsonl" as const;

export const JSONL_FORMAT_VERSION = CAIRN_SCHEMA_VERSION;

export interface JsonlSessionHeader {
  readonly cairnFormatVersion: typeof JSONL_FORMAT_VERSION;
  readonly sessionId: SessionId;
}

export interface JsonlSessionStoreOptions {
  readonly directory: string;
  /**
   * When true, ignores a single partially flushed/unparseable final line (e.g. after a mid-write crash),
   * including a file whose only line is an unterminated, unparseable header (a crash during the
   * first append), while still throwing on mid-file corruption or invalid headers. Defaults to
   * false (strict).
   */
  readonly recoverTruncatedTail?: boolean;
  /**
   * Maximum retries waiting for an advisory `.lock` file before failing (default 50). A
   * `loadEvents` read that must wait for the lock gets a budget no longer than a writer's
   * (shorter for larger values); if the lock is still held then, the read judges its
   * unlocked text instead (never a lock timeout).
   */
  readonly lockMaxRetries?: number;
  /** Delay between lock acquisition retries in ms (default 10). */
  readonly lockRetryDelayMs?: number;
  /**
   * Age in ms after which an abandoned `.lock` file (e.g. from a SIGKILL/OOM crash)
   * is considered stale and safely reclaimed (default 30,000ms).
   */
  readonly lockStaleMs?: number;
}

const SAFE_SESSION_FILENAME = /^[A-Za-z0-9._-]+$/;

/**
 * On-disk names: `<sessionId>.jsonl`, `<sessionId>.snapshot.json`, `<file>.lock`,
 * `<lock>.reclaim`; every name but the session file is shortened by `fitFileName` when it
 * would exceed 255 bytes.
 */
const SESSION_FILE_EXT = ".jsonl";
const SNAPSHOT_FILE_EXT = ".snapshot.json";
const LOCK_FILE_SUFFIX = ".lock";
const RECLAIM_LOCK_SUFFIX = ".reclaim";

/** A session id usable as a file stem: `[A-Za-z0-9._-]` only, not `.`, and no `..` anywhere. */
function isSafeSessionFileStem(stem: string): boolean {
  return (
    SAFE_SESSION_FILENAME.test(stem) &&
    stem !== "." &&
    stem !== ".." &&
    !stem.includes("..")
  );
}

/** Longest file name (one path component) common filesystems accept, in bytes. */
const MAX_FILE_NAME_BYTES = 255;

/** Hex characters of the SHA-256 that stands in for the cut part of a shortened name. */
const SHORTENED_NAME_HASH_CHARS = 16;

/**
 * The file name at `path`, shortened when it would exceed `MAX_FILE_NAME_BYTES`: its
 * leading part, `~`, the first 16 hex characters of the full name's SHA-256, then
 * `keepSuffix` (a suffix of the name that must stay recognisable). Stable for a given
 * name, so every process derives the same one; `~` never occurs in a session-id stem, so
 * a shortened name never looks like a session file. Names here are ASCII (safe stems and
 * fixed suffixes), so length is bytes. The session file `<id>.jsonl` itself is never
 * shortened, so existing logs stay where they are.
 */
function fitFileName(path: string, keepSuffix: string): string {
  const name = basename(path);
  if (name.length <= MAX_FILE_NAME_BYTES) {
    return path;
  }
  const hash = sha256Hex(name).slice(0, SHORTENED_NAME_HASH_CHARS);
  const head = name.slice(
    0,
    MAX_FILE_NAME_BYTES - 1 - SHORTENED_NAME_HASH_CHARS - keepSuffix.length,
  );
  return join(dirname(path), `${head}~${hash}${keepSuffix}`);
}

/** A sibling temp name for `path`: `<name>.tmp.<pid>.<token>`, shortened if needed. */
function tempFilePath(path: string): string {
  const suffix = `.tmp.${process.pid}.${randomToken()}`;
  return fitFileName(`${path}${suffix}`, suffix);
}

function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

/** Eight base-36 characters for lock tokens and temp-file names. */
function randomToken(): string {
  return Math.random().toString(36).slice(2, 10);
}

/**
 * Directory-fsync errors a platform raises when it can't fsync a directory (Windows can't
 * open one; some filesystems reject the call): ignored, since the rename already landed.
 */
const UNSUPPORTED_DIRECTORY_SYNC_CODES: ReadonlySet<string> = new Set([
  "EISDIR",
  "EINVAL",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EPERM",
  "EACCES",
  "EBADF",
]);

/** fsyncs `directory` so a rename inside it survives power loss. */
async function syncDirectory(directory: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(directory, "r");
    await handle.sync();
  } catch (err) {
    const code = errnoCode(err);
    if (code === undefined || !UNSUPPORTED_DIRECTORY_SYNC_CODES.has(code)) {
      throw err;
    }
  } finally {
    await handle?.close();
  }
}

/**
 * Writes `content` to a sibling temp file, then renames it over `targetPath`. With
 * `durable`, the temp file is fsynced before the rename and the directory after it, so a
 * power loss can't leave `targetPath` empty or partial (review 2026-12-24 R3-05); a failed
 * file fsync aborts before the rename, leaving `targetPath` as it was.
 */
async function writeFileAtomic(
  targetPath: string,
  content: string,
  options: { readonly durable?: boolean } = {},
): Promise<void> {
  const tmpPath = tempFilePath(targetPath);
  try {
    if (options.durable === true) {
      const handle = await open(tmpPath, "w");
      try {
        await handle.writeFile(content, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
    } else {
      await writeFile(tmpPath, content, "utf8");
    }
    await rename(tmpPath, targetPath);
  } catch (err) {
    try {
      await unlink(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
  if (options.durable === true) {
    await syncDirectory(dirname(targetPath));
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((wake) => {
    setTimeout(wake, ms);
  });
}

/**
 * One attempt to create the advisory lock file exclusively and write its owner record
 * (`{ pid, token, createdAt }`). Returns false when another holder's lock exists (EEXIST);
 * any other failure is thrown. A failed owner-record write removes the half-created lock.
 */
async function tryCreateLockFile(
  lockPath: string,
  lockToken: string,
): Promise<boolean> {
  try {
    const handle = await open(lockPath, "wx");
    try {
      await handle.writeFile(
        JSON.stringify({
          pid: process.pid,
          token: lockToken,
          createdAt: Date.now(),
        }),
        "utf8",
      );
    } catch (writeErr) {
      await handle.close().catch(() => undefined);
      await unlink(lockPath).catch(() => undefined);
      throw writeErr;
    }
    await handle.close();
    return true;
  } catch (err) {
    if (errnoCode(err) !== "EEXIST") {
      throw err;
    }
    return false;
  }
}

/**
 * What a reclaim attempt asks the acquire loop to do next: "retry-now" after the stale
 * lock was handled (removed, gone or found fresh again), "wait" when another process
 * holds a fresh `.reclaim` guard or took ours over.
 */
type ReclaimOutcome = "retry-now" | "wait";

/**
 * Longest pause, after taking the `.reclaim` guard and before re-checking the lock, that
 * lets a peer's in-flight mistaken capture of the guard land first (capped at a quarter
 * of `lockStaleMs`, so the pause never ages the guard into looking abandoned).
 */
const RECLAIM_SETTLE_MS = 50;

/**
 * A reader's share of `lockMaxRetries`: a held lock (e.g. a crashed writer's, not yet
 * stale) delays a `loadEvents` read by a fifth of a writer's wait, after which the read
 * falls back to its unlocked text.
 */
const READER_LOCK_RETRY_DIVISOR = 5;

/** A reader's lock retries: a fifth of a writer's, rounded up, and never more than a writer's. */
function readerLockMaxRetries(lockMaxRetries: number): number {
  return Math.min(
    Math.ceil(lockMaxRetries / READER_LOCK_RETRY_DIVISOR),
    lockMaxRetries,
  );
}

/** One `acquireFileLock` call's view of the `.reclaim` guard, shared by its attempts. */
interface ReclaimContext {
  readonly reclaimLockPath: string;
  readonly token: string;
  readonly lockStaleMs: number;
  readonly settleMs: number;
  /** Set when this call took the guard and could not confirm it removed it. */
  mayHaveLeftGuard: boolean;
}

/** Who the guard at `path` belongs to: "unknown" when it exists but cannot be read. */
async function reclaimGuardOwner(
  path: string,
  token: string,
): Promise<"ours" | "other" | "gone" | "unknown"> {
  try {
    return (await readFile(path, "utf8")).includes(token) ? "ours" : "other";
  } catch (err) {
    return errnoCode(err) === "ENOENT" ? "gone" : "unknown";
  }
}

/**
 * Removes the guard only if it is this holder's: it carries `token`, or (when the token
 * may not have been written) it is still the inode this holder created. Never throws.
 */
async function removeOwnReclaimGuard(
  path: string,
  token: string,
  ino?: number,
): Promise<boolean> {
  try {
    if (
      (await reclaimGuardOwner(path, token)) === "ours" ||
      (ino !== undefined && (await stat(path)).ino === ino)
    ) {
      await unlink(path);
      return true;
    }
  } catch {
    // Gone already, or unreadable: left to age out.
  }
  return false;
}

/**
 * Takes the `.reclaim` guard exclusively and writes this holder's token into it. Returns
 * "taken" when the guard is ours, "busy" when another holder's guard exists (EEXIST).
 * Any failure after creating the guard (write or close) removes it again, if it is still
 * ours, and rethrows, so a failed attempt never leaves the guard behind.
 */
async function tryTakeReclaimGuard(
  reclaimLockPath: string,
  token: string,
): Promise<"taken" | "busy"> {
  let handle: FileHandle;
  try {
    handle = await open(reclaimLockPath, "wx");
  } catch (err) {
    if (errnoCode(err) === "EEXIST") {
      return "busy";
    }
    throw err;
  }
  let ino: number | undefined;
  try {
    try {
      ino = (await handle.stat()).ino;
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }),
        "utf8",
      );
    } finally {
      await handle.close();
    }
  } catch (err) {
    await removeOwnReclaimGuard(reclaimLockPath, token, ino);
    throw err;
  }
  return "taken";
}

/**
 * Removes a `.reclaim` guard left by a holder that died (or whose cleanup failed) once
 * it is at least `lockStaleMs` old. Returns "removed" (or already gone) or "fresh" when
 * the guard is younger and must be waited for.
 *
 * The age is judged on the file actually captured, not on the path: the guard is renamed
 * to a private temp name first, so a peer's fresh guard that replaced the abandoned one
 * after the first `stat` is never deleted; it is linked back and "fresh" is returned.
 */
async function removeAbandonedReclaimGuard(
  reclaimLockPath: string,
  lockStaleMs: number,
): Promise<"removed" | "fresh"> {
  let guardStat: Stats;
  try {
    guardStat = await stat(reclaimLockPath);
  } catch (err) {
    // Only a guard that is gone counts as removed; any other failure is waited out.
    return errnoCode(err) === "ENOENT" ? "removed" : "fresh";
  }
  if (Date.now() - guardStat.mtimeMs < lockStaleMs) {
    return "fresh";
  }
  const capturedPath = tempFilePath(reclaimLockPath);
  try {
    await rename(reclaimLockPath, capturedPath);
  } catch (err) {
    // ENOENT: already removed by another process. Anything else (e.g. a name the
    // filesystem rejects) leaves the guard in place, so it must be waited for.
    return errnoCode(err) === "ENOENT" ? "removed" : "fresh";
  }
  let captured: Stats | undefined;
  try {
    captured = await stat(capturedPath);
  } catch {
    // Age unknown: treated as fresh below, never as abandoned.
  }
  if (captured === undefined || Date.now() - captured.mtimeMs < lockStaleMs) {
    // A peer's fresh guard: restore it. If the link fails (another guard took the path,
    // or the filesystem has no hard links) the peer's token checks fail and it backs off.
    // While the guard is away a third process can take the path; the settle pause in
    // `reclaimStaleLock` narrows, but cannot close, that window for three or more
    // contenders.
    await link(capturedPath, reclaimLockPath).catch(() => undefined);
    await unlink(capturedPath).catch(() => undefined);
    return "fresh";
  }
  await unlink(capturedPath).catch(() => undefined);
  return "removed";
}

/**
 * Removes a stale lock file under the `.reclaim` guard, so two processes never race to
 * unlink each other's freshly acquired lock: takes the guard exclusively (removing an
 * abandoned guard at least `lockStaleMs` old first), pauses `settleMs`, re-checks the
 * lock's age, confirms the guard still carries this call's token, unlinks the lock if
 * still stale, then drops the guard only if it is still ours. Never throws.
 *
 * Without kernel locks this is a lease heuristic, not a proof. The `settleMs` pause lets
 * a peer's in-flight mistaken capture of our fresh guard land before our token check
 * (we then back off instead of overlapping a third process that took the empty path).
 * And like the `.lock` itself, a holder stalled for `lockStaleMs` or more between the
 * token check and the unlink can lose the guard and then remove a peer's fresh lock.
 */
async function reclaimStaleLock(
  lockPath: string,
  ctx: ReclaimContext,
): Promise<ReclaimOutcome> {
  const { reclaimLockPath, token, lockStaleMs } = ctx;
  let guardTaken = false;
  try {
    let guard = await tryTakeReclaimGuard(reclaimLockPath, token);
    if (
      guard === "busy" &&
      (await reclaimGuardOwner(reclaimLockPath, token)) === "ours"
    ) {
      // Our own guard from an earlier attempt of this call, put back by a peer's
      // mistaken capture after we gave it up: adopt it rather than wait for it to age.
      guard = "taken";
    }
    if (guard === "busy") {
      if (
        (await removeAbandonedReclaimGuard(reclaimLockPath, lockStaleMs)) ===
        "fresh"
      ) {
        return "wait";
      }
      guard = await tryTakeReclaimGuard(reclaimLockPath, token);
      if (guard === "busy") {
        return "wait";
      }
    }
    guardTaken = true;
    await delay(ctx.settleMs);
    const recheck = await stat(lockPath);
    if (Date.now() - recheck.mtimeMs < lockStaleMs) {
      return "retry-now";
    }
    // Our guard is gone or replaced (a peer captured it by mistake, or took it over after
    // a stall of lockStaleMs): back off without touching the lock.
    if ((await reclaimGuardOwner(reclaimLockPath, token)) !== "ours") {
      return "wait";
    }
    await unlink(lockPath);
    return "retry-now";
  } catch {
    // Lock already changed or the guard could not be taken; retry cleanly.
    return "retry-now";
  } finally {
    if (guardTaken && !(await removeOwnReclaimGuard(reclaimLockPath, token))) {
      // Gone, replaced or unreadable now; a mistaken capture may still put it back.
      ctx.mayHaveLeftGuard = true;
    }
  }
}

/** Removes the lock file only if it still carries this holder's token. Never throws. */
async function releaseLockFile(
  lockPath: string,
  lockToken: string,
): Promise<void> {
  try {
    const content = await readFile(lockPath, "utf8");
    if (content.includes(lockToken)) {
      await unlink(lockPath);
    }
  } catch {
    // Ignore if already removed
  }
}

/** Reads a session file's text; `undefined` when the file does not exist. */
async function readSessionText(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    if (errnoCode(err) === "ENOENT") {
      return undefined;
    }
    throw err;
  }
}

/**
 * True when the text's last line is unterminated (no trailing newline) and does not parse
 * as JSON: what an unlocked reader sees while an append is mid-write, and also what a
 * crash mid-write leaves behind.
 */
function endsWithPartialLine(text: string): boolean {
  if (text.endsWith("\n")) {
    return false;
  }
  const lastLine = text.slice(text.lastIndexOf("\n") + 1).trim();
  if (lastLine.length === 0) {
    return false;
  }
  try {
    JSON.parse(lastLine);
    return false;
  } catch {
    return true;
  }
}

/**
 * A clean session file (header present, every line complete) as an append last left it:
 * its identity on disk and how many events it holds. An append whose `stat` still matches
 * trusts `eventCount` instead of re-reading and parsing the whole log.
 */
interface CleanFileState {
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly eventCount: number;
}

/** `stat` of `path`, or `undefined` when it cannot be read (e.g. it does not exist). */
async function statOrUndefined(path: string): Promise<Stats | undefined> {
  try {
    return await stat(path);
  } catch {
    return undefined;
  }
}

/** A session file as read from disk. */
interface JsonlSessionFile {
  /** UTF-8 bytes read (0 when the file does not exist): the size the decoded state is for. */
  readonly byteLength: number;
  readonly hasHeader: boolean;
  readonly events: readonly CanonicalEvent[];
  readonly hadTruncatedTail: boolean;
  readonly endsWithNewline: boolean;
}

/** Throws unless `headerLine` is this session's `{ cairnFormatVersion, sessionId }` header. */
function assertJsonlHeader(
  headerLine: string | undefined,
  filePath: string,
  sessionId: SessionId,
): void {
  let header: unknown;
  try {
    header = JSON.parse(headerLine ?? "");
  } catch {
    throw new InvariantViolationError(
      `Corrupt JSONL header on line 1 of "${filePath}".`,
    );
  }

  if (
    !isJsonObject(header) ||
    header.cairnFormatVersion !== JSONL_FORMAT_VERSION ||
    header.sessionId !== sessionId
  ) {
    throw new InvariantViolationError(
      `Invalid JSONL header in "${filePath}": expected cairnFormatVersion=${JSONL_FORMAT_VERSION} and sessionId="${sessionId}".`,
    );
  }
}

export class JsonlSessionStore implements SessionStore {
  private readonly directory: string;
  private readonly recoverTruncatedTail: boolean;
  private readonly lockMaxRetries: number;
  private readonly lockRetryDelayMs: number;
  private readonly lockStaleMs: number;
  private readonly writeQueues = new Map<SessionId, Promise<void>>();
  /** Per session file: its state after this store's last locked read or write (R3-08). */
  private readonly cleanFiles = new Map<string, CleanFileState>();

  constructor(options: JsonlSessionStoreOptions) {
    this.directory = resolve(options.directory);
    this.recoverTruncatedTail = options.recoverTruncatedTail ?? false;
    this.lockMaxRetries = options.lockMaxRetries ?? 50;
    this.lockRetryDelayMs = options.lockRetryDelayMs ?? 10;
    this.lockStaleMs = options.lockStaleMs ?? 30_000;
  }

  private sessionFilePath(sessionId: SessionId): string {
    if (!isSafeSessionFileStem(sessionId)) {
      throw new InvariantViolationError(
        `Unsafe SessionId for JsonlSessionStore filename: "${sessionId}".`,
      );
    }
    return join(this.directory, `${sessionId}${SESSION_FILE_EXT}`);
  }

  private snapshotFilePath(sessionId: SessionId): string {
    const basePath = this.sessionFilePath(sessionId);
    return fitFileName(
      `${basePath.slice(0, -SESSION_FILE_EXT.length)}${SNAPSHOT_FILE_EXT}`,
      SNAPSHOT_FILE_EXT,
    );
  }

  /**
   * Runs `fn` after every earlier write queued for `sessionId` in this process has settled
   * (FIFO per session); the queue entry is removed once the last queued write finishes.
   */
  private async withSessionWriteQueue<T>(
    sessionId: SessionId,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prior = this.writeQueues.get(sessionId) ?? Promise.resolve();
    let releaseQueue: (() => void) | undefined;
    const currentGate = new Promise<void>((release) => {
      releaseQueue = release;
    });
    this.writeQueues.set(sessionId, currentGate);

    await prior;
    try {
      return await fn();
    } finally {
      releaseQueue?.();
      if (this.writeQueues.get(sessionId) === currentGate) {
        this.writeQueues.delete(sessionId);
      }
    }
  }

  /** `fn` under the advisory lock; `maxRetries` defaults to `lockMaxRetries` (writers). */
  private async withFileLock<T>(
    filePath: string,
    fn: () => Promise<T>,
    maxRetries: number = this.lockMaxRetries,
  ): Promise<T> {
    const lockPath = fitFileName(
      `${filePath}${LOCK_FILE_SUFFIX}`,
      LOCK_FILE_SUFFIX,
    );
    await mkdir(this.directory, { recursive: true });

    const lockToken = `${process.pid}-${Date.now()}-${randomToken()}`;
    await this.acquireFileLock(lockPath, lockToken, maxRetries);

    try {
      return await fn();
    } finally {
      await releaseLockFile(lockPath, lockToken);
    }
  }

  /**
   * Tries to create the lock file `maxRetries + 1` times, `lockRetryDelayMs` apart.
   * A contended lock that is stale (`lockStaleMs`) is reclaimed and retried at once, as is
   * one that vanished between attempts; otherwise the attempt waits, including while
   * another process holds a fresh `.reclaim` guard. Throws on timeout.
   */
  private async acquireFileLock(
    lockPath: string,
    lockToken: string,
    maxRetries: number,
  ): Promise<void> {
    const staleEnabled =
      Number.isFinite(this.lockStaleMs) && this.lockStaleMs > 0;
    const reclaim: ReclaimContext = {
      reclaimLockPath: fitFileName(
        `${lockPath}${RECLAIM_LOCK_SUFFIX}`,
        RECLAIM_LOCK_SUFFIX,
      ),
      token: lockToken,
      lockStaleMs: this.lockStaleMs,
      settleMs: Math.min(RECLAIM_SETTLE_MS, this.lockStaleMs / 4),
      mayHaveLeftGuard: false,
    };

    try {
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        if (await tryCreateLockFile(lockPath, lockToken)) {
          return;
        }
        if (
          staleEnabled &&
          (await this.reclaimIfStale(lockPath, reclaim)) === "retry-now"
        ) {
          continue;
        }
        if (attempt < maxRetries) {
          await delay(this.lockRetryDelayMs);
        }
      }
    } finally {
      if (reclaim.mayHaveLeftGuard) {
        await removeOwnReclaimGuard(reclaim.reclaimLockPath, lockToken);
      }
    }

    throw new InvariantViolationError(
      `Timed out acquiring JSONL advisory lock "${lockPath}".`,
    );
  }

  /**
   * After a contended attempt: "retry-now" when the lock could not be stat-ed (released
   * concurrently) or was stale and a reclaim ran; "wait" when it is held and fresh, or
   * when another process holds a fresh `.reclaim` guard.
   */
  private async reclaimIfStale(
    lockPath: string,
    reclaim: ReclaimContext,
  ): Promise<ReclaimOutcome> {
    let lockStat: Stats;
    try {
      lockStat = await stat(lockPath);
    } catch {
      // Lock may have been released concurrently; retry immediately.
      return "retry-now";
    }
    if (Date.now() - lockStat.mtimeMs >= this.lockStaleMs) {
      return reclaimStaleLock(lockPath, reclaim);
    }
    return "wait";
  }

  async listSessions(): Promise<readonly SessionId[]> {
    let entries: string[];
    try {
      entries = await readdir(this.directory);
    } catch (err) {
      const code = errnoCode(err);
      if (code === "ENOENT") {
        return [];
      }
      throw err;
    }

    const sessions: SessionId[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(SESSION_FILE_EXT)) continue;
      const base = entry.slice(0, -SESSION_FILE_EXT.length);
      if (isSafeSessionFileStem(base)) {
        sessions.push(asSessionId(base));
      }
    }
    sessions.sort();
    return sessions;
  }

  async exists(sessionId: SessionId): Promise<boolean> {
    const filePath = this.sessionFilePath(sessionId);
    try {
      await access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  private async readSessionFile(
    sessionId: SessionId,
    read?: { readonly text: string | undefined },
  ): Promise<JsonlSessionFile> {
    // Decodes `read.text` when the caller has already read the file (`undefined` text:
    // the file does not exist); otherwise reads it first.
    const filePath = this.sessionFilePath(sessionId);
    const raw =
      read !== undefined ? read.text : await readSessionText(filePath);
    if (raw === undefined) {
      return {
        byteLength: 0,
        hasHeader: false,
        events: [],
        hadTruncatedTail: false,
        endsWithNewline: true,
      };
    }

    const byteLength = Buffer.byteLength(raw, "utf8");
    const endsWithNewline = raw.length === 0 || raw.endsWith("\n");
    const lines = raw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (lines.length === 0) {
      return {
        byteLength,
        hasHeader: false,
        events: [],
        hadTruncatedTail: false,
        endsWithNewline,
      };
    }

    if (
      this.recoverTruncatedTail &&
      lines.length === 1 &&
      endsWithPartialLine(raw)
    ) {
      // A crash while the first append wrote the header: the only line is unterminated
      // and unparseable, so no event was ever stored. Read it as empty; the next append
      // rewrites the file cleanly.
      return {
        byteLength,
        hasHeader: false,
        events: [],
        hadTruncatedTail: true,
        endsWithNewline,
      };
    }

    assertJsonlHeader(lines[0], filePath, sessionId);
    const { events, hadTruncatedTail } = this.parseEventLines(lines, filePath);
    return {
      byteLength,
      hasHeader: true,
      events,
      hadTruncatedTail,
      endsWithNewline,
    };
  }

  /**
   * Decodes the event lines after the header (`lines[0]`). A corrupt or non-object line
   * throws, except the final line when `recoverTruncatedTail` is set: it is dropped and
   * reported as a truncated tail. Line numbers count non-blank lines, header = 1.
   */
  private parseEventLines(
    lines: readonly string[],
    filePath: string,
  ): {
    readonly events: readonly CanonicalEvent[];
    readonly hadTruncatedTail: boolean;
  } {
    const events: CanonicalEvent[] = [];
    let hadTruncatedTail = false;
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const isLastLine = i === lines.length - 1;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        if (this.recoverTruncatedTail && isLastLine) {
          hadTruncatedTail = true;
          break;
        }
        throw new InvariantViolationError(
          `Corrupt JSONL event on line ${i + 1} of "${filePath}".`,
        );
      }
      if (!isJsonObject(parsed)) {
        if (this.recoverTruncatedTail && isLastLine) {
          hadTruncatedTail = true;
          break;
        }
        throw new InvariantViolationError(
          `Expected JSON object on line ${i + 1} of "${filePath}".`,
        );
      }
      // Stored lines are trusted as canonical events (shape is not re-validated here).
      events.push(parsed as unknown as CanonicalEvent);
    }
    return { events, hadTruncatedTail };
  }

  async loadEvents(
    sessionId: SessionId,
    options?: LoadEventsOptions,
  ): Promise<readonly CanonicalEvent[]> {
    // Reads without the lock. An append may be mid-write (in this or another process) when
    // the last line is unterminated and unparseable, and also when the text ends on a line
    // boundary inside a multi-event append; the read is then not settled (below), so the
    // file is read again under the advisory lock, which the appender holds until its whole
    // batch is written. That read is judged as any other (a partial tail still there is
    // crash debris: strict throws, recovery drops it). A reader waits for the lock only a
    // fifth of a writer's retries; if it cannot take the lock by then, the first read is
    // judged instead, never a lock error.
    const filePath = this.sessionFilePath(sessionId);
    let read: { readonly text: string | undefined } = {
      text: await readSessionText(filePath),
    };
    if (
      read.text !== undefined &&
      (endsWithPartialLine(read.text) ||
        !(await this.isSettledRead(filePath, read.text)))
    ) {
      let locked = false;
      try {
        read = await this.withFileLock(
          filePath,
          async () => {
            locked = true;
            return { text: await readSessionText(filePath) };
          },
          readerLockMaxRetries(this.lockMaxRetries),
        );
      } catch (err) {
        if (locked) {
          throw err;
        }
        // Lock not taken (timeout or a lock-file error): keep the first read.
      }
    }
    const { events } = await this.readSessionFile(sessionId, read);
    const afterSeq = options?.afterSeq;
    if (afterSeq !== undefined) {
      return events.filter((e) => e.seq > afterSeq);
    }
    return events;
  }

  /**
   * True when unlocked `text` is the whole file as it stood with no append in progress:
   * after the read, no lock is held, and then the file is exactly as long as `text`.
   * Appenders write only while holding the lock and files only grow (a recovery rewrite
   * keeps every complete line), so a lock seen absent after the read means the file then
   * ended on a batch boundary, and the later size check shows `text` was all of it. A read
   * caught inside an append fails one check or the other: the lock is still held, or the
   * append finished and the file outgrew the text.
   */
  private async isSettledRead(
    filePath: string,
    text: string,
  ): Promise<boolean> {
    const lockPath = fitFileName(
      `${filePath}${LOCK_FILE_SUFFIX}`,
      LOCK_FILE_SUFFIX,
    );
    try {
      await stat(lockPath);
      return false;
    } catch (err) {
      if (errnoCode(err) !== "ENOENT") {
        return false;
      }
    }
    const now = await statOrUndefined(filePath);
    return now !== undefined && now.size === Buffer.byteLength(text, "utf8");
  }

  async loadSnapshot(
    sessionId: SessionId,
  ): Promise<SessionStateSnapshot | null> {
    const snapPath = this.snapshotFilePath(sessionId);
    let raw: string;
    try {
      raw = await readFile(snapPath, "utf8");
    } catch (err) {
      const code = errnoCode(err);
      if (code === "ENOENT") {
        return null;
      }
      throw err;
    }

    // Corrupt or truncated snapshot never blocks canonical event replay.
    return parseSnapshotJson(raw, sessionId);
  }

  async saveSnapshot(snapshot: SessionStateSnapshot): Promise<void> {
    const filePath = this.sessionFilePath(snapshot.sessionId);
    const snapPath = this.snapshotFilePath(snapshot.sessionId);

    await this.withSessionWriteQueue(snapshot.sessionId, () =>
      this.withFileLock(filePath, async () => {
        const existing = await this.loadSnapshot(snapshot.sessionId);
        if (existing !== null && existing.seq > snapshot.seq) {
          return;
        }
        await writeFileAtomic(snapPath, `${JSON.stringify(snapshot)}\n`);
      }),
    );
  }

  async appendEvents(
    sessionId: SessionId,
    expectedSeq: number,
    events: readonly CanonicalEvent[],
  ): Promise<void> {
    const filePath = this.sessionFilePath(sessionId);

    await this.withSessionWriteQueue(sessionId, () =>
      this.withFileLock(filePath, () =>
        this.appendUnderLock(sessionId, filePath, expectedSeq, events),
      ),
    );
  }

  /**
   * The event count of a clean session file this store last saw, and the size it was
   * checked at, when the file on disk is still that one (same inode, size and mtime);
   * `undefined` when it must be re-read. The
   * caller holds the file lock, so every cooperating writer is excluded meanwhile, and any
   * append by another process changes the size.
   */
  private async knownEventCount(
    filePath: string,
  ): Promise<{ readonly count: number; readonly size: number } | undefined> {
    const known = this.cleanFiles.get(filePath);
    if (known === undefined) {
      return undefined;
    }
    const now = await statOrUndefined(filePath);
    if (
      now !== undefined &&
      now.ino === known.ino &&
      now.size === known.size &&
      now.mtimeMs === known.mtimeMs
    ) {
      return { count: known.eventCount, size: now.size };
    }
    this.cleanFiles.delete(filePath);
    return undefined;
  }

  /**
   * Records the clean file now at `filePath` as holding `eventCount` events. With
   * `expectedSize`, only when the file is exactly that size: anything else means another
   * process wrote meanwhile (e.g. it reclaimed the lock while this one stalled after its
   * write), so the file is forgotten and the next append re-reads it.
   */
  private async rememberCleanFile(
    filePath: string,
    eventCount: number,
    expectedSize?: number,
  ): Promise<void> {
    const now = await statOrUndefined(filePath);
    if (
      now === undefined ||
      (expectedSize !== undefined && now.size !== expectedSize)
    ) {
      this.cleanFiles.delete(filePath);
      return;
    }
    this.cleanFiles.set(filePath, {
      ino: now.ino,
      size: now.size,
      mtimeMs: now.mtimeMs,
      eventCount,
    });
  }

  /** The append itself; the caller holds the write queue and the file lock. */
  private async appendUnderLock(
    sessionId: SessionId,
    filePath: string,
    expectedSeq: number,
    events: readonly CanonicalEvent[],
  ): Promise<void> {
    const known = await this.knownEventCount(filePath);
    if (known !== undefined) {
      if (known.count !== expectedSeq) {
        throw new ConcurrencyConflictError(sessionId, expectedSeq, known.count);
      }
      if (events.length === 0) {
        return;
      }
      await this.appendLines(
        filePath,
        events.map((e) => JSON.stringify(e)),
        known.count + events.length,
        known.size,
      );
      return;
    }

    const file = await this.readSessionFile(sessionId);
    const existing = file.events;
    const actualSeq = existing.length;
    const clean =
      file.hasHeader && file.endsWithNewline && !file.hadTruncatedTail;
    if (actualSeq !== expectedSeq || events.length === 0) {
      if (clean) {
        await this.rememberCleanFile(filePath, actualSeq, file.byteLength);
      }
      if (actualSeq !== expectedSeq) {
        throw new ConcurrencyConflictError(sessionId, expectedSeq, actualSeq);
      }
      return;
    }

    const header: JsonlSessionHeader = {
      cairnFormatVersion: JSONL_FORMAT_VERSION,
      sessionId,
    };

    // If a truncated final line was recovered or the file lacked a trailing newline,
    // atomically rewrite the clean stream before appending so we never turn a recovered
    // tail into mid-file corruption.
    if (file.hadTruncatedTail || (file.hasHeader && !file.endsWithNewline)) {
      const cleanLines: string[] = [
        JSON.stringify(header),
        ...existing.map((e) => JSON.stringify(e)),
        ...events.map((e) => JSON.stringify(e)),
      ];
      this.cleanFiles.delete(filePath);
      const content = `${cleanLines.join("\n")}\n`;
      await writeFileAtomic(filePath, content, { durable: true });
      await this.rememberCleanFile(
        filePath,
        actualSeq + events.length,
        Buffer.byteLength(content, "utf8"),
      );
      return;
    }

    const linesToWrite: string[] = [];
    if (!file.hasHeader) {
      linesToWrite.push(JSON.stringify(header));
    }

    for (const event of events) {
      linesToWrite.push(JSON.stringify(event));
    }

    await this.appendLines(
      filePath,
      linesToWrite,
      actualSeq + events.length,
      file.byteLength,
    );
  }

  /**
   * Appends `lines` (each newline-terminated) and records the file as clean with
   * `eventCount` events. `baselineSize` is the size the event count was established at
   * (the remembered file's checked size, or the bytes just read): the file is remembered
   * only if it is now exactly that plus our bytes, so a peer's write anywhere since the
   * count was established (e.g. after reclaiming the lock during a stall) makes the next
   * append re-read it. A failed write forgets the file too.
   */
  private async appendLines(
    filePath: string,
    lines: readonly string[],
    eventCount: number,
    baselineSize: number,
  ): Promise<void> {
    this.cleanFiles.delete(filePath);
    const text = `${lines.join("\n")}\n`;
    await appendFile(filePath, text, "utf8");
    await this.rememberCleanFile(
      filePath,
      eventCount,
      baselineSize + Buffer.byteLength(text, "utf8"),
    );
  }
}
