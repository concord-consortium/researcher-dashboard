# Implementation Plan: restore a researcher's live data after /run, and prune the rest

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-222
**Requirements Spec**: [requirements.md](requirements.md)
**Status**: **In Development**

Base: `main`. All changes are in `runner/`; nothing in `app/`, `cloudformation/` or `package.json` changes, so there is no dependency or lockfile commit. Every step below was built in a throwaway copy of the worktree during speccing and run under Node 24 (`npm test`, the version `runner.yml` uses): the whole suite plus the new tests passed, and the copy was reverted.

## Implementation Plan

### Plan which stored files a restore fetches and which it prunes

**Summary**: A pure function, `planRestore(listing, manifests)`, that applies R1 to R5 to a backend listing and each dataset folder's parsed manifest. Its own commit because it is the whole rule set and is tested without a backend.

**Files affected**:
- `runner/server/sync/restore.js` (new): `datasetFolders`, `planRestore`.
- `runner/test/restore.test.js` (new): the rule tests.

**Estimated diff size**: ~170 lines.

```js
import path from "node:path";

// Which stored files a restore fetches and which it prunes: cc-data's superseded store
// versions, temp files and finished downloads' segments, which a sync tick uploaded and cc-data
// never reads again, judged per dataset folder against its manifest. Anything else, or a
// folder whose manifest cannot be trusted, is fetched as it is.

// <portal>/datasets/<name>/ under CC_DATA_ROOT, which package-env.js puts at cc-data/.
const DATASET_MANIFEST = /^cc-data\/[^/]+\/datasets\/[^/]+\/manifest\.json$/;
// cc-data's CurrentManifestVersion: a newer manifest may name files in fields this cannot read.
const MANIFEST_VERSION = 1;
// cc-data's only class-keyed store type, whose segments and entries are keyed by class.
const CLASS_KEYED = new Set(["recent_logs"]);

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function datasetFolders(listing) {
  return listing.filter((obj) => DATASET_MANIFEST.test(obj.path)).map((obj) => path.posix.dirname(obj.path));
}

// Why `manifest` cannot be used to judge its folder's files, or null when it can. `files`
// are the folder's own paths, relative to it.
function refusal(manifest, files) {
  if (!isObject(manifest)) return "the manifest is not a JSON object";
  if ((manifest.version ?? 0) > MANIFEST_VERSION) return `the manifest is version ${manifest.version}`;
  if (!isObject(manifest.stores) || !isObject(manifest.membership)) return "the manifest has no stores or membership";
  const missing = [...Object.values(manifest.stores), ...Object.values(manifest.membership)]
    .map((entry) => entry?.file)
    .filter((file) => typeof file !== "string" || !files.has(file));
  return missing.length ? `the manifest names ${missing.length} file(s) the prefix does not hold` : null;
}

function named(manifest) {
  const downloads = Array.isArray(manifest.downloads) ? manifest.downloads : [];
  const attachments = Array.isArray(manifest.attachments) ? manifest.attachments : [];
  return new Set([
    ...Object.values(manifest.stores).map((entry) => entry.file),
    ...Object.values(manifest.membership).map((entry) => entry.file),
    ...downloads.flatMap((d) => (Array.isArray(d?.files) ? d.files : [])),
    ...attachments.map((a) => a?.file),
    ...Object.values(isObject(manifest.materialized) ? manifest.materialized : {}).map((m) => m?.file)
  ].filter((file) => typeof file === "string"));
}

// Whether each download key's segments are finished: complete, with no entry still under way
// (cc-data marks an entry incomplete before its first segment page).
function finishedSegments(manifest) {
  const state = new Map();
  for (const d of Array.isArray(manifest.downloads) ? manifest.downloads : []) {
    if (!isObject(d) || typeof d.type !== "string") continue;
    const key = `${d.type}_${CLASS_KEYED.has(d.type) ? d.class_id : d.run_id}`;
    state.set(key, d.complete === true && state.get(key) !== false);
  }
  return state;
}

function unusedReason(rel, keep, finished) {
  const base = path.posix.basename(rel);
  if (base.endsWith(".tmp") || base.includes(".tmp-")) return "temp";
  if (!rel.includes("/") && /\.v\d+\.jsonl$/.test(rel) && !keep.has(rel)) return "superseded";
  const segment = rel.match(/^segments\/seg_(.+_\d+)\.[^/]+$/);
  if (segment && finished.get(segment[1]) === true) return "finished segment";
  return null;
}

// `listing` is the backend's [{path, size}]; `manifests` maps each dataset folder to its
// parsed manifest, or to an Error when it did not parse. Returns the files to restore, the
// unused ones to prune, and each folder refused with its reason.
export function planRestore(listing, manifests) {
  const folders = datasetFolders(listing);
  const judged = new Map();
  const refused = [];
  for (const folder of folders) {
    const files = new Set(listing.filter((obj) => obj.path.startsWith(`${folder}/`)).map((obj) => obj.path.slice(folder.length + 1)));
    const manifest = manifests.get(folder);
    const why = manifest instanceof Error ? `the manifest is not valid JSON: ${manifest.message}` : refusal(manifest, files);
    if (why) {
      refused.push({ folder, reason: why });
      continue;
    }
    judged.set(folder, { keep: named(manifest), finished: finishedSegments(manifest) });
  }

  const restore = [];
  const unused = [];
  for (const obj of listing) {
    const folder = folders.find((f) => obj.path.startsWith(`${f}/`));
    const judge = folder && judged.get(folder);
    const reason = judge ? unusedReason(obj.path.slice(folder.length + 1), judge.keep, judge.finished) : null;
    if (reason) unused.push({ ...obj, reason });
    else restore.push(obj);
  }
  return { restore, unused, refused };
}
```

Notes on the rules as coded:

- The temp test runs before the superseded test, so `answers.v58.jsonl.tmp` is reported as `temp`; both are unused either way.
- `finishedSegments` folds every entry for a type and key, so one incomplete entry keeps the segment however many complete ones there are (cc-data upserts, so there is normally one).
- The segment pattern is anchored to files directly in `segments/`; `seg_(.+_\d+)\.` is greedy on the type, so `seg_recent_logs_91625.cursor.json` yields `recent_logs_91625`.
- `CLASS_KEYED` and `MANIFEST_VERSION` copy two facts from cc-data (`store.IsClassKeyed`, `CurrentManifestVersion`). They cannot be imported from a Go binary; the tests pin both with a real `recent_logs` entry shape (`run_id: 0`, `class_id` set, as a real dataset on this machine has) and a version-2 manifest.

Tests (`runner/test/restore.test.js`), each against one manifest in the shape cc-data `v0.3.0-pre.2` writes:

- The listing of a dataset with its live files (`manifest.json`, `answers.v57.jsonl`, `recent_logs.v9.jsonl`, `members_answers_2502.v57.jsonl`, `report_2415.csv`), superseded store and membership versions, the three temp forms (`answers.v58.jsonl.tmp`, `manifest.json.tmp-1234`, `attachments/ab.bin.tmp-99`), finished segments (`seg_answers_2502.{jsonl,cursor.json}`, `seg_recent_logs_91625.body.json`), unfinished and unmatched segments (`seg_answers_2503.*` with its entry `complete: false`, `seg_answers_9999.jsonl` with no entry, `seg_recent_logs_0.jsonl`, which a `run_id` key would wrongly match), a `.vN.jsonl` and a `seg_*` file in a dataset subfolder (`attachments/`), top-level `.vN.jsonl` files named only by `downloads[].files`, `attachments[].file` and `materialized[].file`, and a `classes/abc/answers.v1.jsonl` outside any dataset folder: `restore` is exactly the live, unfinished, unmatched and outside files; `unused` maps exactly to the expected reason per file. (R2, R3, R4, R12, R13)
- A run with one complete and one incomplete entry keeps its segment, in either order. (R2)
- A manifest that names a missing store file, does not parse, has `version: 2`, has no `membership`, or is an array: the folder is refused with a reason, `unused` is empty and every file is restored. (R5, R14)
- Files outside a dataset folder, including a `.tmp` under `classes/` and `.vN.jsonl` under a non-`datasets` path, are restored. (R1)

Each test fails if its rule is deleted: the exact-equality assertions on `restore` and `unused` catch both a rule that stops matching and one that matches too much.

---

### Restore only the plan's files, and prune the rest from the backend

**Summary**: `Syncer.pullDown()` fetches each dataset folder's manifest first, plans, and fetches only `plan.restore`; it takes an `AbortSignal` that ends it between files and during one. A new `Syncer.prune(unused, {signal})` removes the unused files, stops when the signal aborts, and never throws. `S3Backend` passes the signal to the SDK and to the body's pipeline. `Runner.run()` still calls `pullDown()` with no signal and does not prune yet, so this step stands alone.

**Files affected**:
- `runner/server/sync/index.js`: `pullDown({signal})`, `prune()`, and two module helpers.
- `runner/server/sync/backend-s3.js`: `get(rel, dest, {signal})`, `list({signal})`.
- `runner/test/sync.test.js`: new tests; the empty-prefix test's expected value.

**Estimated diff size**: ~170 lines.

`runner/server/sync/index.js`, the helpers placed above the existing comment block that introduces `Syncer` (so that comment stays attached to the class):

```js
import { readFile } from "node:fs/promises";
import { datasetFolders, planRestore } from "./restore.js";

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
```

`pullDown()` replaced, and `prune()` added after it:

```js
  // Restores the researcher's prefix, less the files planRestore finds unused, which are
  // returned for prune(). Used by /run, where an empty prefix is the normal first-session
  // case rather than an error. `signal` ends it, as a rejection, between files and during one.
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
    // Everything just pulled matches the remote by construction, so seed the
    // record from disk rather than re-uploading all of it on the first flush.
    this.#uploaded = await scanTree(this.root);
    return { files: plan.restore.length, bytes: total(plan.restore), unused: plan.unused };
  }

  // Removes unused files from the backend, one at a time until `signal` ends it. Never
  // throws: a file not removed is left for the next restore to find again.
  async prune(unused, { signal } = {}) {
    let files = 0;
    let bytes = 0;
    let failed = 0;
    let error = null;
    for (const obj of unused) {
      if (signal?.aborted) break;
      try {
        await abortable(this.backend.remove(obj.path), signal, `removing ${obj.path}`);
        files += 1;
        bytes += obj.size;
      } catch (err) {
        if (signal?.aborted) break;
        failed += 1;
        // One reason, not one line per file: a refused delete is refused for every file.
        error ??= err.message;
      }
    }
    const result = { files, bytes, failed, left: unused.length - files - failed };
    (failed ? log.warn : log.info)("restore.pruned", { ...result, error });
    return result;
  }
```

`runner/server/sync/backend-s3.js`: `#send(command, { signal } = {})` passes `signal ? { abortSignal: signal } : undefined` as `send`'s second argument (the SDK's `HttpHandlerOptions.abortSignal`); `list({ signal } = {})` and `get(relPath, destPath, { signal } = {})` pass it on, and `get` hands it to `pipeline(res.Body, createWriteStream(destPath), ...(signal ? [{ signal }] : []))`, so an abort also stops a body already streaming. `DirBackend` ignores the extra argument: `copyFile` cannot be stopped, which is why `abortable` races every backend call rather than trusting the backend to honor the signal.

Tests (`runner/test/sync.test.js`):

- A remote prefix with a dataset (`manifest.json` naming `answers.v2.jsonl`; `answers.v1.jsonl`, `answers.v3.jsonl.tmp`, `seg_answers_7.jsonl` of a complete download, `seg_answers_8.jsonl` of an incomplete one): `pullDown()` leaves exactly the manifest, `answers.v2.jsonl` and `seg_answers_8.jsonl` on disk; `prune(pulled.unused)` answers `{files: 3, bytes: 5, failed: 0, left: 0}`; the remote then lists exactly those three; and the next `flush()` uploads nothing. (R6, R12, R13)
- A backend whose `get` never settles: `pullDown({signal: AbortSignal.timeout(20)})` rejects with `restoring a.bin:`. (R9)
- `prune` with a backend whose `remove` throws for two files answers `failed: 2`, logs one `restore.pruned` warning carrying the first failure's error, and removes the rest; with a signal already aborted it removes nothing and answers `left` equal to the count; a removal the signal cuts off counts as `left`, not `failed`. (R7)
- A deadline that passes between two manifest downloads (the backend rejects at once on an ended signal, as the S3 SDK does) rejects `pullDown` naming the second manifest, with no unhandled rejection: `abortable` handles the backend's promise even when the signal ended before the call. (R9)
- `S3Backend` passes `{ abortSignal }` to `send` for `list` and `get` only when given a signal, and an abort during a streaming body rejects `get` with an `AbortError`. (R9)
- `restore.planned` and `restore.refused` are logged with the counts and reason (`captureLog`).
- "pullDown on an empty prefix is the normal first session" expects `{ files: 0, bytes: 0, unused: [] }`.

---

### Restore after /run answers, and fail the VM and its queued runs when the restore fails

**Summary**: `/run` stops before the restore and answers `starting`. A new `#restoreThenWork(epoch)` restores under a real-time deadline, prunes, starts the syncer, writes `ready` and enters the pull loop. On a failed restore, `#failRestore(epoch, reason)` writes the VM and runner document `failed`, then refuses every queued run with the reason through `#plan`'s existing VM-wide refusal, and asks `/idle` until it is suspended. Without that refusal, `/idle` would never suspend the VM.

**Files affected**:
- `runner/server/runner.js`: `RESTORE_DEADLINE_MS`, the `restoreDeadlineMs` constructor option, `#answeredAt` in place of `#readyAt`, `#restoreFailure`, `run()`'s tail, `#restoreThenWork`, `#failRestore`, and `#plan`'s `blocked`.
- `runner/server/steps.js`: the `heldClasses` comment, which says `/run` syncs the tree down.
- `runner/server/sync/backend-dir.js`: the `list()` comment, which says `/run` walks the listing.
- `runner/server/sync/index.js`: the `pullDown` comment, which says `/run` uses it.
- `runner/test/runner.test.js`: `build()` takes `restoreDeadlineMs` and `makeSyncer`; `until()` gives up after 5 s of real time rather than 1000 turns, since the restore's file I/O now runs while a test waits; the S3-mode credentials test waits for the loop before `terminate()`; new tests.

**Estimated diff size**: ~140 lines.

```js
// How long the restore of the researcher's data may take, in real time, before the VM gives
// up: far past any restore seen, and short of leaving the researcher's runs queued for hours
// behind a download that has stopped moving.
export const RESTORE_DEADLINE_MS = 15 * 60_000;
```

The constructor takes `restoreDeadlineMs = RESTORE_DEADLINE_MS` beside `now` and `sleep` and keeps it as `this.restoreDeadlineMs`. The VM gets a new field:

```js
  // Set when the restore failed: every queued run is refused with it.
  #restoreFailure = null;
```

`#readyAt` becomes `#answeredAt`, set when `/run` answers, and the pull loop's 409 test moves into `#launching(err)`, which `#failRestore` uses too, so a failed VM that reaches `/work` before its launch is recorded retries after `LAUNCH_RETRY_MS` rather than an idle poll. The pull loop's one reader is the 409 retry: `/work` refuses a VM until the function has recorded its launch, which happens once `RunMicrovm` returns. That is the moment `/run` answers, and no longer the moment the VM becomes ready, which can now be minutes later.

`run()`, from the `run.pull_down` line to its `return`, becomes:

```js
    await timed("run.install_credential", {}, () =>
      this.steps.installCredential({ token: this.payload.report_server_token, portal: this.payload.portal })
    );

    // The restore runs after /run answers, so it is not held to the hook's 60 seconds; the
    // VM stays starting, and refuses /suspend and /terminate, until it is done.
    this.#answeredAt = this.now();
    const epoch = this.#epoch;
    this.#loop = this.#restoreThenWork(epoch).catch((err) => log.error("work.loop_failed", { error: err.message }));
    return { state: this.#vm.state };
```

A new section before the pull loop's:

```js
  // ---- the restore ---------------------------------------------------------------

  // Restores the researcher's data, then becomes ready and starts the pull loop. A restore
  // that fails leaves the VM failed: it refuses every queued run with the reason, so /idle
  // will suspend it, and Lambda then destroys it when /suspend is refused.
  async #restoreThenWork(epoch) {
    const restoreBy = AbortSignal.timeout(this.restoreDeadlineMs);
    let restored;
    try {
      restored = await timed("run.pull_down", {}, () => this.syncer.pullDown({ signal: restoreBy }));
    } catch (err) {
      const reason = restoreBy.aborted
        ? `The machine could not restore your saved data within ${Math.round(this.restoreDeadlineMs / 60_000)} minutes`
        : `The machine could not restore your saved data: ${err.message}`;
      return this.#failRestore(epoch, redact(reason));
    }
    if (!this.#current(epoch)) return;
    await this.syncer.prune(restored.unused, { signal: restoreBy });
    // Started only once the VM can serve, so a tick can never race the pull that is
    // still writing the tree it would scan.
    this.syncer.start();
    this.#vm.to(STATES.READY);
    this.#ready = true;
    await this.#loopWrite(epoch, { state: STATES.READY, scopes: await this.#heldScopes() });
    return this.#workLoop(epoch, false);
  }

  // Nothing is flushed: the tree holds a partial restore that must never overwrite the prefix.
  async #failRestore(epoch, reason) {
    log.error("restore.failed", { error: reason });
    this.#vm.to(STATES.FAILED);
    this.#restoreFailure = reason;
    await this.status.writeFromHook("work", { state: STATES.FAILED, error: reason });
    while (this.#current(epoch)) {
      let wait = this.env.idlePollMs;
      try {
        const request = await this.#adopt(await this.#call("work", { microvm_id: this.microvmId }), epoch);
        if (!request) return;
        await this.#plan(request, epoch);
        const idle = await this.#call("idle", { microvm_id: this.microvmId });
        if (idle.suspended) return;
      } catch (err) {
        if (this.#launching(err)) wait = LAUNCH_RETRY_MS;
        log.warn("restore.refuse_failed", { status: err.status ?? null, error: err.message, retry_in_ms: wait });
      }
      await this.sleep(wait);
    }
  }

  // /work refuses a VM with a 409 until the function has recorded its launch, which it does
  // once RunMicrovm returns, as /run answers.
  #launching(err) {
    return err.status === 409 && this.now() - this.#answeredAt < LAUNCH_RECORD_WINDOW_MS;
  }
```

In `#plan`, `blocked` changes from a boolean to the refusal reason, or `false`:

```js
    const blocked = this.#restoreFailure ?? (request.packages.length > 0 && this.#processesSurvived && !(await this.#killSurvivors()) && PROCESSES_SURVIVED_REASON);
```

and its use changes from `await refuse(PROCESSES_SURVIVED_REASON)` to `await refuse(blocked)`. The refusal comes after the grammar and package-key checks and before the scope check, the package fetch and the applies check, so a failed VM fetches no package archive and asks report-server nothing. An entry with no class store is skipped and stays queued, as in the pull loop today; that is REPORT-188's gap, so the failed VM asks again every `idlePollMs` until Lambda's eight hours end it.

`#startLoop` loses its `afterResume` option, since `/resume` is now its only caller; `#requireStarted()`'s 409 reads "VM has not finished starting", and the `loop` getter's comment covers the restore. Why the hooks need no other change: `/suspend`, `/resume` and `/terminate` call `#requireStarted()`, which refuses with 409 until `#ready`, which `#restoreThenWork` sets only after the restore. So no hook flushes a partly restored tree. A refused `/suspend` makes Lambda destroy the VM, which is how the failed VM ends once `/idle` has asked for it to be suspended. A refused `/terminate` during a restore ends the VM as it does before `/run` today, with the runner document still `starting`, for REPORT-223's watchdog to resolve.

Why real time and not `this.now()`: the tests inject `now` as a clock that jumps (the S3-mode test advances it 60 s per call), and a stalled download is a wall-clock fact. Why 15 minutes: at the measured 80 MB/s, that is about 70 GB, fifty times the largest current data seen, while still failing a stalled restore long before the VM's eight hours. The page then reads "Stopped with an error: The machine could not restore your saved data within 15 minutes.", and each queued run fails with the same text.

`runner/server/steps.js`, the `heldClasses` comment's "the tree is what `/run` syncs down from the researcher's prefix" becomes "the tree is what the VM restores from the researcher's prefix". `runner/server/sync/backend-dir.js`, the `list()` comment's "which /run walks to pull the researcher's prefix down" becomes "which the restore walks".

Tests (`runner/test/runner.test.js`):

- A syncer whose `pullDown` waits on a gate: `run()` resolves `{ state: "starting" }`; `suspend()` and `terminate()` reject with a 409 `HookError`; once the gate opens, the state reaches `ready`. (R8, R15)
- With two queued runs, a backend whose `get` never settles and `restoreDeadlineMs: 30`, and separately a backend whose `get` throws `AccessDenied Bearer abc.def`: after `runner.loop` settles, the state is `failed`; the runner document is `failed` with the error `The machine could not restore your saved data within 0 minutes`, or `... saved data: restoring a: AccessDenied Bearer [redacted]`; both runs are `failed` with the same error; no runner-document write was `ready`; `/idle` was called; and `suspend()` still rejects with 409. (R9, R10, R11, R16)
- A remote with one dataset holding a superseded file and a backend whose `remove` throws: the state still reaches `ready`. (R7, R17)
- A remote with two superseded files, a backend whose `remove` never settles and `restoreDeadlineMs: 50`: the state reaches `ready`, and `restore.pruned` reports `files: 0, failed: 0, left: 2`. Without the signal passed to `prune`, the VM never reaches `ready`. (R7)
- A remote with one superseded file and a working backend: once the state is `ready`, the remote no longer lists it. (R6)
- A restore held past `LAUNCH_RECORD_WINDOW_MS` of injected time, then a 409 from the first `/work`: the loop waits `idlePollMs`, since the window runs from `/run`'s answer. A failed restore whose first `/work` is a 409 retries after 5 s. A restore whose second download fails uploads and removes nothing. (R8, R10, R11)
- "in S3 mode /run fetches the broker's credentials before its first S3 call" awaits `runner.loop` before `terminate()`, since the listing it checks now happens after `/run` answers, and `terminate()` before `ready` is refused.

Every other existing `runner.test.js` test passed unchanged against the throwaway build, because they already wait on `runner.loop` or on a state.

---


## Open Questions

### RESOLVED: Judgment call: race every backend call, or rely on the SDK's abort?
**Context**: The S3 SDK and `pipeline` both take a signal; `DirBackend`'s `copyFile` does not.
**Options considered**:
- A) Pass the signal down and also race each call (`abortable`).
- B) Pass it down only.

**Decision**: A. The deadline is the requirement, so it cannot depend on each backend honoring the signal; the race costs a few lines and makes the test backend's hanging `get` testable.

### RESOLVED: Judgment call: prune before the VM is ready, or beside the pull loop?
**Context**: Pruning beside the loop would make the VM ready sooner, but would run beside the syncer's ticks, which could upload a file of the same name that the prune then deletes (a re-fetch of a finished run writes `seg_<type>_<run>` again).
**Options considered**:
- A) After the restore, before the syncer starts.
- B) In the background once the VM is ready.

**Decision**: A. Nothing else touches the prefix yet. Hundreds of deletes take seconds, against a start that no longer has a 60-second cap, and the restore's deadline bounds them, since the runner's `S3Client` sets no request timeout.

### RESOLVED: Judgment call: one log event for the restore, or several?
**Context**: `timed("run.pull_down")` logs only the duration, and only once the restore ends, so a restore Lambda killed never logged its size.
**Options considered**:
- A) `restore.planned` before downloading, `restore.refused` per dataset, `restore.pruned` after.
- B) Fields added to `run.pull_down`.

**Decision**: A. The size is logged before the download that may overrun, which is when an operator needs it.

## Self-Review

Roles: commit reviewer, test writer, operator, senior engineer. Each claim below was checked against the throwaway build of these steps (whole suite and the new tests green under Node 24) or the code on `main`.

### Commit reviewer

#### RESOLVED: Does each step stand alone?
Yes. The first step adds an unused module; the second changes `pullDown()`'s return value, which `Runner.run()` ignores, and its own test's expectation; the third uses both. No step touches `package.json` or the lockfile.

### Operator

#### RESOLVED: A refused delete would log one line per unused file
With the broker's `s3:DeleteObject` ever withdrawn, the first draft logged `restore.prune_failed` for each of hundreds of files on every start. `prune()` now logs one `restore.pruned` event, a warning when anything failed, carrying the first failure's reason.

### Senior engineer

#### RESOLVED: Prose elsewhere that describes the restore
`steps.js` `heldClasses` says the tree is what "`/run` syncs down", which the third step makes untrue; it is reworded there. `backend-dir.js` `list()` ("which /run walks to pull the researcher's prefix down") is changed to say "which the restore walks". The comment above `/run`'s storage setup ("Every S3 call from here on, the pull-down first, goes through the broker's credentials") stays true. No README describes the restore. The closed `RD-4-pass-2-pull-loop.md` spec is history and is not edited.

### Senior engineer (after Doug's decision to move the restore out of /run)

#### RESOLVED: Could a hook flush a partly restored tree?
No. `#requireStarted()` refuses `/suspend`, `/resume` and `/terminate` until `#ready`, which is set only after the restore; and `#failRestore` never flushes. Checked in the throwaway build: `suspend()` and `terminate()` during a gated restore both rejected with 409.

#### RESOLVED: Does `/idle` suspend a VM whose queued runs it has refused?
Yes. report-service's `/idle` suspends when no result is still `queued` (`withStanding(q, "queued")`), and a refused run is written `failed`. The test's fake function answers `/idle` the same way, and the failure tests reach `suspended`.

### Self-review round 1 (Doug)

#### RESOLVED: A stalled delete could keep the VM from ever becoming ready
`prune()` ran before the VM was ready with no bound, and the runner's `S3Client` (`storage.js`) sets no request timeout, so one `DeleteObject` that never answered would leave the VM `starting` with its runs queued until its eight hours end. `prune()` now takes the restore's signal and races each removal; `#restoreThenWork` passes `restoreBy`. Checked in a throwaway build: with a `remove` that never settles and a 50 ms deadline, the VM reaches `ready` and `restore.pruned` reports `failed: 0, left: 2`; with the signal removed, the same test never reaches `ready`.

#### RESOLVED: A VM suspended and then destroyed is replaced on the next run
After `#failRestore`'s `/idle`, Lambda destroys the VM when it refuses `/suspend`. report-service's `ensure-vm.ts` reads the VM's real state from Lambda before choosing to resume, hold or launch, so the next run launches a new VM rather than waiting on one recorded as suspended. Nothing to change.

### Self-review round 2 (Doug)

No finding survived checking; what was checked, against report-service `master` and the runner on `main`:

- **The watchdog does not cut a long restore short.** Its idle sweep (`watchdog.ts`) suspends a running VM only when nothing is queued and nothing has happened for its idle period. A restoring VM always has the run that launched it queued, and REPORT-223's new pass acts only on a VM that is gone. So the minutes of a large restore are safe. Once a failed VM has refused every queued run, the same sweep is a second way it gets suspended.
- **Firestore lets a failed VM write its refusals.** `firestore.rules` checks a result write's researcher, class, runner claim, platform and server time, never the runner document's state, so `#failRestore`'s refusals are accepted while the document reads `failed`.
- **The page and the function treat a long restore as a VM at work.** The app's `sessionTakes` counts `starting` as taking work, so a second click queues rather than relaunching. `ensure-vm.ts` sees the VM as running in Lambda and does not launch another.
- **`#plan`'s `blocked` keeps its old meaning when the restore succeeded.** With `#restoreFailure` null it evaluates to `false`, or to `PROCESSES_SURVIVED_REASON` exactly when it was true before, so the survivor tests pass unchanged, as the throwaway build showed.
- **Scope.** No requirement was added this round. R11's REPORT-188 gap (a run with no class token stays queued on a failed VM until its eight hours end) is the pull loop's existing behavior, stated rather than fixed.
