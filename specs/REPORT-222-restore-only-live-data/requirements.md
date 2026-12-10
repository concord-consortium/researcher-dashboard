# researcher-dashboard: restore a researcher's live data after /run, and prune the rest

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-222
**Repo**: https://github.com/concord-consortium/researcher-dashboard
**Implementation Spec**: [implementation.md](implementation.md)
**Status**: **In Development**

## Overview

A runner VM's `/run` hook downloads the researcher's whole S3 prefix before the VM is ready, inside Lambda's 60-second hook cap. The prefix only grows, because cc-data's superseded files stay in S3, so once it took over a minute to download every VM was destroyed mid-restore and the researcher's runs stayed queued. The restore now runs after `/run` answers, so it has no 60-second cap; it fetches only what each dataset's manifest still uses and deletes the leftovers from S3. A restore that fails marks the runner document and every queued run `failed` with the reason.

## Project Owner Overview

From 2026-12-07 one researcher's runs on production stopped starting. Each run needs a fresh machine, and every such machine was shut down while it was still restoring her saved data, which had grown to almost 5 GB, nearly all of it old copies the analysis no longer uses. It was cleared by hand on 2026-12-09. Without a fix, any researcher who re-runs often on a large class hits it again.

After this change the machine answers Lambda's start-up call at once and restores the data afterward, however long that takes, and it restores only the data the analysis still uses. The old copies are deleted from storage the next time the researcher's machine starts, including the ones already there. If a restore fails, the page says the machine stopped with an error and each queued run fails with the reason, instead of "Starting up for your runs..." for hours.

## Background

Production incident (from the Jira story's AI instructions, checked against the repo and cc-data below): researcher 2919's prefix held 360 objects, 4.88 GB, of which the dataset `pkg-2`'s manifest referenced 13 files; 326 others were superseded `.vN.jsonl` copies (52 `recent_logs` versions at up to 265 MB each), and 4 were segments of finished downloads. Researcher 154964's prefix held 3.94 GB of unused files out of 5.30 GB: a superseded `clue_history.v1.jsonl`, two `clue_history.vN.jsonl.tmp` files, and a segment with its cursor for a download the manifest marks `complete`. Both were cleaned by hand on 2026-12-09. Every launch for 2919 from 2026-12-07 20:24 UTC logged `run.sign_in`, `status.runner state=starting`, `run.storage_credentials`, and never `run.pull_down`.

Production timings of `run.pull_down` (read-only CloudWatch Logs Insights, 2026-11-15 to 2026-12-09, 12 completed restores): 2919's restore took 47.7 s on 2026-12-04, and 7.5 s on 2026-12-09 after the cleanup, with 0.60 GB, about 80 MB/s including the listing. Everything else `/run` does before and after the restore took at most about 6 s (`run.storage_credentials` up to 4.4 s; `run.start_egress`, `run.verify_sandbox`, `run.sign_in`, `run.install_credential` under 1 s each). At that rate 154964's live 1.36 GB restores in about 17 s; selective restore alone would bring every researcher seen so far inside the cap, but one researcher's live data near 3 GB would reach it again, which is why the restore also leaves `/run` (Doug, 2026-12-09).

Why the prefix grows: `Syncer` (`runner/server/sync/index.js`) only ever `put`s; neither backend's `remove()` has a caller. cc-data (`cc-data-cli`, the image builds `v0.3.0-pre.2`) writes a new `<store>.vN.jsonl` on every merge and deletes the old one locally; writes temp files beside the target (`<file>.tmp` for a merge and a report CSV, `<file>.tmp-<random>` from `os.CreateTemp` for the manifest, attachments and materialized Parquet); and keeps `segments/seg_<type>_<key>.{jsonl,cursor.json,body.json}` only while a download is under way. A sync tick that lands mid-write or mid-download uploads those, and they stay. `review-resolutions.md` item 10 recorded the accumulation as a storage cost; nothing recorded that it also blocks startup.

The neighbors: REPORT-217 makes the periodic sync delete remote files it uploaded that are no longer on disk, which stops new leftovers on a VM that saw them deleted but cannot remove files that were never on this VM's disk; REPORT-223 makes the watchdog fail a researcher's runs still queued once their VM is gone, appending the runner document's `error` when the document names that VM and reads `failed`, and has the app say "The run could not start." for that text; it stays the backstop for a VM that dies before this story's failure path runs. This story depends on neither.

## Requirements

### Which files a restore skips and prunes

- **R1.** A *dataset folder* is a folder of the prefix holding a `manifest.json` at `cc-data/<portal>/datasets/<name>/manifest.json` (the layout `CC_DATA_ROOT=<dataRoot>/cc-data` gives, `runner/server/package-env.js`). Nothing outside a dataset folder is skipped or pruned.
- **R2.** Within a dataset folder, a file is *unused*, and is neither restored nor kept in S3, when it is one of:
  - **a superseded version**: a file directly in the dataset folder whose name ends `.v<N>.jsonl` and that the manifest does not name (R3);
  - **a temp file**: any file in the dataset folder whose name ends `.tmp` or contains `.tmp-`;
  - **a finished download's segment**: a file in its `segments/` folder named `seg_<type>_<key>.<rest>`, where the manifest's `downloads` holds an entry with that `type`, whose key is `<key>`, with `complete: true`, and no entry with that `type` and key with `complete: false`. An entry's key is its `class_id` when `type` is `recent_logs` (cc-data's only class-keyed store type) and its `run_id` otherwise.
- **R3.** The files a manifest *names* are every `file` of its `stores` and `membership` entries, every entry of each `downloads[].files`, every `attachments[].file` and every `materialized[].file`, each relative to the dataset folder.
- **R4.** Every other file under the prefix is restored as now: the files the manifest names, the manifest itself, report CSVs, attachments, materialized views, segments of downloads not marked complete, segments with no matching download entry, and everything outside the dataset folders (per-class `classes/<hash>/` data included).
- **R5.** A dataset folder is restored whole, and nothing in it is pruned, when its manifest is not valid JSON, is not a JSON object, has a `version` above 1 (cc-data's `CurrentManifestVersion`), lacks a `stores` or `membership` object, or names in `stores` or `membership` a file the listing does not hold. The reason is logged with the dataset folder. A manifest that cannot be downloaded is a failed restore (R10), as any other download is.

### Pruning

- **R6.** Each unused file is removed from the backend (`remove()`, an S3 `DeleteObject`, which the broker's credentials allow on the researcher's prefix; the bucket is versioned, so a removed object stays recoverable as a noncurrent version). Files already in S3 are pruned this way the next time the researcher's VM starts.
- **R7.** Pruning never fails the start. A removal that fails is logged and left for the next start. Pruning runs after the restore succeeds and before the syncer starts, so no tick can upload a file of a name it is deleting, and it stops at the restore's deadline (R9), so a delete that stalls cannot keep the VM from becoming ready.

### When the restore runs

- **R8.** `/run` answers once the VM is signed in, has its storage credentials and has installed the report-server credential, without restoring anything; the runner document reads `starting`. The restore then runs, and only once it is done does the VM prune (R6), start the syncer, read `ready` (with the classes it holds) and start the pull loop. Until then `/suspend` and `/terminate` are refused as they are before `/run` today (409), so no hook flushes a partly restored tree over the prefix.
- **R9.** The restore has a deadline in real time, far past any restore seen, so a download that stops moving does not hold the researcher's runs queued for the VM's eight hours.

### When the restore fails

- **R10.** A restore that misses its deadline, or fails (a listing, manifest or download error), leaves the VM `failed` and the runner document `failed` with an `error` saying the researcher's saved data could not be restored and why (ran out of time, or the error's message), redacted. Nothing is flushed afterward: the tree holds a partial restore.
- **R11.** The failed VM then asks for its work and writes every queued run it can write `failed` with the same reason, through the path that already refuses queued runs when an earlier package's processes survive. It then asks `/idle`, which suspends a VM with nothing queued; the VM refuses `/suspend` (409), so Lambda destroys it. A queued run it cannot write (no class token) stays queued, as in the pull loop today (REPORT-188); the VM asks again every idle poll until it is suspended or its eight hours end.

### Tests

- **R12.** A prefix holding superseded `.vN` files, temp files and finished segments restores only the manifest's files and unfinished segments, and the unused files are removed from the backend.
- **R13.** Segments of a download not marked `complete` are restored and kept; a `recent_logs` segment is matched by its class id.
- **R14.** A manifest naming a missing store or membership file, and an unparsable manifest, leave their dataset restored whole with nothing pruned.
- **R15.** `/run` answers `starting` before the restore finishes; `/suspend` and `/terminate` during the restore are refused with 409; the VM reaches `ready` once it is done.
- **R16.** A restore that misses its deadline, and one whose download fails, leave the runner document and every queued run `failed` with the reason, never write `ready`, and end with `/idle` asked.
- **R17.** A pruning removal that fails does not stop the VM becoming ready.

## Technical Notes

- `Runner.run()` (`runner/server/runner.js`) calls `this.syncer.pullDown()` under `timed("run.pull_down")` after writing `starting` and fetching storage credentials, and before `installCredential`, `syncer.start()` and the `ready` write; it then starts the pull loop without waiting on it. `/suspend`, `/resume` and `/terminate` refuse with 409 until `#ready` is set (`#requireStarted`).
- report-service's `/idle` (`functions/src/researcher-dashboard/vm-routes.ts`) suspends the VM only when none of the researcher's runs is still queued (`withStanding(q, "queued")`), so a failed VM has to fail its queued runs before `/idle` will end it. A `/suspend` hook that answers non-200 makes Lambda destroy the VM (`final-design.md`, the `/suspend` flush exception, criterion 13).
- `#plan` already refuses every queued package with one reason while an earlier package's processes survive (`PROCESSES_SURVIVED_REASON`); a restore failure is the same kind of VM-wide refusal. `pullDown()` lists the prefix and gets each object in turn, then seeds `#uploaded` from a scan of the data root, so nothing restored is uploaded again.
- `timed()` logs only on completion, so a hook Lambda killed mid-restore logs nothing for it: why the incident's logs stop at `run.storage_credentials`.
- `S3Backend.list()` returns `{path, size}` relative to the prefix; `DirBackend.list()` does the same, so the tests can drive the restore with `DirBackend`.
- The app already renders a `failed` runner document as "Stopped with an error: <error>" (`app/src/shell/runs.ts` `sessionLines`) and marks the header line as an error, and a `failed` result row with its error; a long restore reads "Starting up for your runs...". Nothing in `app/` changes.
- The state machine (`runner/server/state.js`) already allows `starting -> failed`.
- cc-data manifest shape: `cc-data-cli` `internal/dataset/manifest.go`; file naming: `internal/dataset/storefiles.go`, `internal/store/segment.go`; the class-keyed segment: `internal/fetch/recentlogs.go`.
- Sync uploads a flush's pending files in sorted path order, so a flush cut short can leave a `manifest.json` in S3 naming a `recent_logs.vN.jsonl` (sorted after it) that never uploaded; R5's missing-file refusal covers that case.
- R2's segment rule leans on cc-data writing a download's entry with `complete: false` before its first segment page (`internal/fetch/paged.go` `startEntry`, an upsert on the same type and run, so a re-fetch of a finished run flips its entry back), and `manifest.json` sorting before `segments/`, so S3 never holds an in-progress segment beside a manifest that still says its download is complete, unless a later flush uploaded the segment and not the manifest. Then pruning the segment makes cc-data start that download again rather than resume it, which is safe, and is what REPORT-217's stale cursor needed.
- The manifest is written by package code the runner does not trust (the package runs as the package uid with `CC_DATA_ROOT` writable). A crafted manifest can only make the next start prune files in its own dataset folder that match R2's name patterns, which the package could already delete locally; names in it only ever protect files, and every key pruned comes from the backend's own listing of the researcher's prefix. The bucket's versioning keeps every pruned object recoverable.

## Out of Scope

- The sync deleting remote files no longer on disk, and report-service's 410 for a swept cursor: REPORT-217.
- Failing the queued runs once the VM is gone, and the app's wording for that failure: REPORT-223. This story fails the queued runs itself when the VM lives long enough to; REPORT-223 covers a VM that dies first, and can read the runner document's `error` this story writes.
- Queued runs the VM cannot write (no class token), which stay queued: REPORT-188.
- Letting `/terminate` end a VM still restoring; it is refused, and Lambda destroys the VM, as before `/run` today.
- A sweep of researchers who never start a VM again, deleting noncurrent S3 versions, and any retention policy (`review-resolutions.md` item 10 stands).
- Skipping or pruning anything outside cc-data dataset folders.

## Open Questions

### RESOLVED: Judgment call: restore everything but the unused files, or fetch only the files the manifest names?
**Context**: The Jira suggests fetching only what each manifest references plus unfinished segments.
**Options considered**:
- A) Restore every file except those R2 calls unused.
- B) Restore only the files the manifest names, the manifest, and unfinished segments.

**Decision**: A. The Jira's "what to prune" rules keep "everything else", and B would drop files cc-data reads that the manifest does not list (a segment with no download entry, a CSV from a download whose entry was reindexed away). A restores the same live set for every manifest seen in the incident and fails safe.

### RESOLVED: Judgment call: temp files: only `*.tmp`, or also `*.tmp-<random>`?
**Context**: The Jira names `*.tmp`; cc-data also writes `os.CreateTemp` files named `<file>.tmp-<random>` for the manifest, attachments and Parquet, which a tick can upload the same way.
**Options considered**:
- A) Both forms.
- B) `*.tmp` only.

**Decision**: A. Both are cc-data temp files renamed or removed once written, so neither is ever read back; the rule only applies inside a dataset folder.

### RESOLVED: Judgment call: how files already in S3 get pruned
**Context**: The Jira wants the old copies gone "including the ones already there".
**Options considered**:
- A) Each researcher's prefix is pruned at their next VM start.
- B) A one-off sweep of every prefix as well.

**Decision**: A. The two large prefixes were cleaned by hand on 2026-12-09; a prefix that is never restored again costs storage only, which item 10 already accepts.

### RESOLVED: Move the restore out of `/run` too, or leave that to a follow-up?
**Context**: Selective restore alone keeps every researcher seen so far far inside 60 s (154964's live 1.36 GB is about 17 s at the measured rate), but one researcher's live data near 3 GB would reach the cap again, and the Jira says "doing both is best". Moving it means `/run` answering while the VM is still `starting`, the syncer and `ready` waiting on the loop, and a VM whose loop restore fails having to end itself: report-service's `/idle` suspends only once no run is queued (`withStanding(q, "queued")`, `vm-routes.ts`), so the runner would first have to ask `/work` and fail every queued run, then ask `/idle`, and refuse the `/suspend` hook so Lambda destroys it. That is more than this story's 2 points.
**Options considered**:
- A) Selective restore, prune and the deadline here; a follow-up story moves the restore out of `/run`.
- B) Both in this story.

**Decision**: B (Doug, 2026-12-09: "don't worry about the point size"). R8 to R11.

### RESOLVED: Is the runner document's error enough here, leaving the queued run's own failure to REPORT-223?
**Context**: The Jira's expected behavior says a machine that cannot restore "reports an error on the run rather than leaving it queued". This story writes the runner document `failed` with the reason, which the page shows at once as "Stopped with an error: ..."; the run's own row stays queued until REPORT-223's watchdog fails it with that reason. The runner cannot fail the run itself from `/run`: it learns the queued packages only from `/work`, after `/run`.
**Options considered**:
- A) Yes: the runner document's `error` is this story's half, and REPORT-223 carries it onto the queued runs.
- B) No: this story also fails the queued runs, which means moving the restore after the first `/work` (the open question above, option B).

**Decision**: B, which follows from the decision above: once the restore runs after `/run`, the VM can ask `/work`, and has to fail its queued runs before `/idle` will suspend it (R11).

## Self-Review

Roles: senior engineer (runner lifecycle), data-integrity reviewer (cc-data's files), security engineer, operator. Each finding was checked against `runner/` and `cc-data-cli` at `v0.3.0-pre.2` before it was written.

### Data-integrity reviewer

#### RESOLVED: Could an in-progress re-fetch's segment be pruned while its entry still reads complete?
cc-data upserts the entry `complete: false` before writing the segment, and the manifest sorts before `segments/` in a flush, so only a flush that uploaded the segment without the later manifest can show that state; pruning then restarts the download, which is safe. Recorded in Technical Notes.

### Security engineer

#### RESOLVED: The manifest that decides pruning is written by untrusted package code
Bounded: a crafted manifest can only cause pruning of pattern-matched files in its own dataset folder, which the package can delete anyway, and the bucket is versioned. Recorded in Technical Notes.

### Self-review round 1 (Doug): scope against the Jira

#### RESOLVED: A logging requirement the Jira never asked for
The requirements listed which log events the restore writes. The Jira asks for none, so that was a new requirement. It is now a plan detail in implementation.md (the `restore.planned`, `restore.refused` and `restore.pruned` events), and the later requirements were renumbered.

#### RESOLVED: Every other requirement traces to the Jira, a decision, or existing code
R1 to R5 are the Jira's "What to prune" rules. Three refinements are grounded in cc-data's code: the `recent_logs` key, the `.tmp-` form, and the wider set of named files, which only protects files. The other refusal conditions (bad JSON, a newer version, missing maps) are the Jira's "refuse to prune" applied to manifests the rule cannot read. R6 and R7 are the Jira's prune. R8 and R11 follow from Doug's decision to move the restore out of `/run`. R9 and R10 are the Jira's "fails or runs out of time". R12 to R17 are its tests.
