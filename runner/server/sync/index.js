import { once } from "node:events";
import fs, { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { log, timed } from "../log.js";
import { datasetFolders, planRestore } from "./restore.js";
import { openForSync, pendingFiles, scanTree } from "./scan.js";

export { DirBackend } from "./backend-dir.js";
export { S3Backend } from "./backend-s3.js";

const total = (objects) => objects.reduce((sum, obj) => sum + obj.size, 0);

// `promise`, rejected as soon as `signal` aborts, with what was under way, so a backend that
// cannot itself be stopped cannot hold the restore past its deadline.
function abortable(promise, signal, doing) {
  const failed = (err) => { throw new Error(`${doing}: ${err.message}`); };
  if (!signal) return promise.catch(failed);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error(`${doing}: ${signal.reason?.message ?? "aborted"}`));
    if (signal.aborted) {
      promise.catch(() => {});
      return onAbort();
    }
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, (err) => reject(new Error(`${doing}: ${err.message}`)))
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

// Lifecycle hooks are capped at 60 seconds by Lambda, so a hook can never contain
// a full sync of a researcher's prefix. Instead the syncer pushes continuously and
// the hook flushes what is outstanding and then re-scans: `suspended` is written only
// when no file the scan reads is outstanding, and anything else is `failed` with the
// reason. A flush that fails partway has still uploaded the files before the failure.
// A file the scan cannot read, one with another hard link, is never synced, and the
// verify names it.
export class Syncer {
  #uploaded = new Map();
  #skipped = new Set();
  #timer = null;
  #inFlight = null;

  constructor({ backend, root, intervalMs = 30_000 }) {
    this.backend = backend;
    this.root = root;
    this.intervalMs = intervalMs;
  }

  // Files that have changed since we last saw them land.
  async pending() {
    return pendingFiles(await scanTree(this.root), this.#uploaded);
  }

  // Each unsyncable path is logged once while it stays so, not on every tick.
  #reportSkipped(skipped) {
    for (const rel of skipped) {
      if (!this.#skipped.has(rel)) log.error("sync.unsyncable", { path: rel, reason: "another hard link" });
    }
    this.#skipped = new Set(skipped);
  }

  // Pushes everything outstanding. Serialized: a scheduler tick that fires while a
  // hook is flushing joins the flush in progress rather than racing it, so two
  // writers never upload the same key at once.
  async flush() {
    if (this.#inFlight) return this.#inFlight;
    this.#inFlight = this.#flushOnce().finally(() => {
      this.#inFlight = null;
    });
    return this.#inFlight;
  }

  async #flushOnce() {
    const scanned = await scanTree(this.root);
    this.#reportSkipped(scanned.skipped);
    const pending = pendingFiles(scanned, this.#uploaded);
    // Resolved only when there is something to send: a root not yet created scans as empty.
    const realRoot = pending.length ? fs.realpathSync(this.root) : this.root;
    let bytes = 0;
    for (const rel of pending) {
      const source = openForSync(path.join(realRoot, rel));
      if (!source) {
        log.warn("sync.skipped", { path: rel });
        continue;
      }
      // Exactly the size the open saw, whatever the package appends meanwhile, so the body
      // always agrees with the stated length. An empty file reads nothing, since `end` is
      // inclusive. Closed whatever the put did, and before the flush resolves, so a failed
      // upload does not leave the file open.
      const body = source.size > 0
        ? createReadStream(null, { fd: source.fd, start: 0, end: source.size - 1 })
        : null;
      try {
        await this.backend.put(rel, { body: body ?? Buffer.alloc(0), size: source.size });
      } finally {
        if (!body) {
          fs.closeSync(source.fd);
        } else if (!body.closed) {
          const closed = once(body, "close");
          body.destroy();
          await closed;
        }
      }
      // Recorded only after the put resolves, so a failed upload leaves the file
      // pending and the next verify refuses to call the flush complete.
      this.#uploaded.set(rel, scanned.get(rel));
      bytes += scanned.get(rel).size;
    }
    return { files: pending.length, bytes };
  }

  // Re-scans rather than trusting the flush's own return value: a file written
  // while the flush ran is still outstanding, and saying otherwise is exactly the
  // false claim of durability this contract exists to prevent.
  async verify() {
    const scanned = await scanTree(this.root);
    this.#reportSkipped(scanned.skipped);
    const outstanding = pendingFiles(scanned, this.#uploaded);
    return { ok: outstanding.length === 0, outstanding, skipped: scanned.skipped };
  }

  // What the hooks call. Resolves with a reason rather than throwing, because the
  // caller's job is to turn the reason into a state and a status-doc field.
  async flushAndVerify(hook) {
    try {
      const flushed = await timed("sync.flush", { hook }, () => this.flush());
      const { ok, outstanding, skipped } = await this.verify();
      if (!ok) {
        return {
          ok: false,
          reason: `sync incomplete: ${outstanding.length} file(s) still outstanding`,
          outstanding
        };
      }
      return { ok: true, ...flushed, skipped };
    } catch (err) {
      return { ok: false, reason: `sync failed: ${err.message}` };
    }
  }

  // Restores the researcher's prefix, less the files planRestore finds unused, which are
  // returned for prune(). An empty prefix, a researcher's first session, is not an error.
  // `signal` ends it, as a rejection, between files and during one.
  async pullDown({ signal } = {}) {
    const listing = await abortable(this.backend.list({ signal }), signal, "listing the prefix");
    // Each dataset folder's manifest first: it decides what else in the folder is fetched.
    const manifests = new Map();
    for (const folder of datasetFolders(listing)) {
      const rel = `${folder}/manifest.json`;
      const dest = path.join(this.root, rel);
      await abortable(this.backend.get(rel, dest, { signal }), signal, `restoring ${rel}`);
      try {
        manifests.set(folder, JSON.parse(await readFile(dest, "utf8")));
      } catch (err) {
        manifests.set(folder, err);
      }
    }
    const plan = planRestore(listing, manifests);
    for (const { folder, reason } of plan.refused) log.warn("restore.refused", { dataset: folder, reason });
    log.info("restore.planned", {
      files: plan.restore.length,
      bytes: total(plan.restore),
      unused_files: plan.unused.length,
      unused_bytes: total(plan.unused)
    });
    const fetched = new Set([...manifests.keys()].map((folder) => `${folder}/manifest.json`));
    for (const obj of plan.restore) {
      if (fetched.has(obj.path)) continue;
      await abortable(this.backend.get(obj.path, path.join(this.root, obj.path), { signal }), signal, `restoring ${obj.path}`);
    }
    // A deadline that passes after the last download is not a failure: only local reads are
    // left, and refusing the runs then would throw away a complete restore.
    // Everything just pulled matches the remote by construction, so seed the
    // record from disk rather than re-uploading all of it on the first flush.
    this.#uploaded = await scanTree(this.root);
    return { files: plan.restore.length, bytes: total(plan.restore), unused: plan.unused };
  }

  // Removes unused files from the backend, one at a time until `signal` ends it. Never
  // throws: a file not removed is left for the next restore to find again.
  // One request per file is enough because a prune runs at every start, so it only meets what
  // built up since the last one, usually a handful of files. It runs before the VM is ready,
  // so thousands of files would hold every queued run for their deletes, up to the restore's
  // deadline. If that happens, batch them with S3's DeleteObjects (up to 1,000 keys a request,
  // authorized by the s3:DeleteObject the session already holds) behind a backend method that
  // reports per-key failures. Do not move the prune after ready: a sync tick could by then
  // have uploaded a new segment or temp file under a name the plan marked unused.
  async prune(unused, { signal } = {}) {
    let files = 0;
    let bytes = 0;
    let failed = 0;
    let error = null;
    for (const obj of unused) {
      if (signal?.aborted) break;
      try {
        await abortable(this.backend.remove(obj.path, { signal }), signal, `removing ${obj.path}`);
        files += 1;
        bytes += obj.size;
      } catch (err) {
        if (signal?.aborted) break;
        failed += 1;
        // One event, not one line per file: only the first failure's reason is kept.
        error ??= err.message;
      }
    }
    const result = { files, bytes, failed, left: unused.length - files - failed };
    (failed ? log.warn : log.info)("restore.pruned", { ...result, error });
    return result;
  }

  start() {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      this.flush().catch((err) => log.error("sync.failed", { hook: "tick", error: err.message }));
    }, this.intervalMs);
    // The timer must not hold the process open: the VM's lifetime is Lambda's to
    // decide, not the scheduler's.
    this.#timer.unref?.();
  }

  stop() {
    if (!this.#timer) return;
    clearInterval(this.#timer);
    this.#timer = null;
  }
}
