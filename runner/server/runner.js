import { log, redact, setContext, timed } from "./log.js";
import { VM_LIFE_SECONDS, defaultChainState, parseRunHookPayload, researcherPrefix } from "./config.js";
import { verifySandbox } from "./sandbox.js";
import { STATES, VmState, canTransition } from "./state.js";
import { ClassDocuments, RunnerStatus, bounded } from "./status.js";
import { askApplies, revokeOwnToken } from "./report-server.js";
import { PackageProcessesSurvived } from "./steps.js";
import { CHECKSUM, declaresPatterns, IDENTITY, PACKAGE_DOC_ID, PackageFetchFailed, VERSION, packageDocId } from "./package-fetch.js";

const EIGHT_HOURS_MS = VM_LIFE_SECONDS * 1000;
// Kept back from the window for the last flush and the /terminate hook at the VM's cap.
export const WINDOW_RESERVE_MS = 5 * 60_000;
// The watchdog's margin on a declared duration, and the in-VM timeout's.
export const PACKAGE_TIMEOUT_MARGIN_MS = 10 * 60_000;
// /work refuses the VM until the function has recorded its launch, one transaction after
// RunMicrovm returns, so a 409 this soon after /run is retried.
export const LAUNCH_RECORD_WINDOW_MS = 60_000;
export const LAUNCH_RETRY_MS = 5_000;
export const CLAIM_ATTEMPTS = 3;
// The restore's real-time limit: far past any restore seen, far short of the VM's eight hours.
export const RESTORE_DEADLINE_MS = 15 * 60_000;
export const TOKEN_TIMEOUT_MS = 15_000;
// The report-server revocation in /terminate, and in a /suspend whose flush failed, inside
// the hook's 60 seconds.
export const REVOKE_TIMEOUT_MS = 10_000;
// Stopping the package in /suspend and /terminate, inside the hook's 60 seconds.
export const FREEZE_TIMEOUT_MS = 10_000;
// How long a package past its bound has, once killed, for its step to end.
export const PACKAGE_END_TIMEOUT_MS = 10_000;
// A claim's heartbeat_seconds and the interval its beats are written at, which the
// watchdog's lease is five of. report-service's rules allow 30 to 120.
export const HEARTBEAT_SECONDS = 60;
// What a queued package is refused with while an earlier package's processes outlive every kill.
export const PROCESSES_SURVIVED_REASON = "The machine's last package could not be stopped, so nothing more runs on it; run it again.";
// The reason every lost run is failed with, by this runner and by the watchdog alike.
export const LOST_RUN_REASON = "The machine running it stopped before the run finished; run it again.";

export class HookError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.());

const everyInterval = (ms, fn) => {
  const timer = setInterval(fn, ms);
  return () => clearInterval(timer);
};

// A package's bound, counted in the VM's awake time only. The VM's clock runs on while it
// is suspended, so /suspend pauses the bound and /resume arms it again with what was left.
class AwakeBound {
  #left;
  #armedAt = null;
  #timer = null;
  #ended = false;

  constructor(ms, onExpire, now) {
    this.#left = ms;
    this.onExpire = onExpire;
    this.now = now;
  }

  start() {
    if (this.#ended || this.#timer !== null) return;
    this.#armedAt = this.now();
    this.#timer = setTimeout(() => {
      this.#ended = true;
      this.#timer = null;
      this.onExpire();
    }, Math.max(0, this.#left));
  }

  pause() {
    if (this.#timer === null) return;
    clearTimeout(this.#timer);
    this.#timer = null;
    this.#left -= this.now() - this.#armedAt;
  }

  end() {
    this.#ended = true;
    clearTimeout(this.#timer);
    this.#timer = null;
  }
}

// Orchestrates the VM's lifecycle and its pull loop. Everything that touches the world is
// injected: the stores, the function, the storage credentials, the sync and package
// backends, the egress setup and the package steps. That is what lets the tests drive the
// real sequences without S3, Firestore, report-service or cc-data.
export class Runner {
  #vm = new VmState();
  // The package running now, and the class store it writes its result through.
  #run = null;
  // This request's session: the store the status document is written through.
  #session = null;
  // This request's class stores, by class hash. Replaced by the next adopted /work answer,
  // except one a running package still writes through.
  #classStores = new Map();
  // Each resume, and each hook that ends the VM, starts a new epoch; a loop or a call from
  // an earlier one stands down. A successful /suspend starts none: the loop's runner-document
  // writes are conditional on no suspend having begun, and a claim it makes waits for the resume.
  #epoch = 0;
  #loop = null;
  #expiresAt = null;
  #answeredAt = null;
  #ready = false;
  #suspendSeen = false;
  #terminating = false;
  // Set while /suspend has stopped the package's processes, until /resume continues them;
  // the stop itself, which can outlast the hook's wait for it.
  #frozen = false;
  #freezing = null;
  // Settled by the next /resume, or by the VM ending: a claim that lands while /suspend
  // runs waits on it before its package starts.
  #awake = null;
  #wake = null;
  // A hook's last runner-document write is made only while the document still records
  // this VM: a VM launched since owns it now.
  #ownDocument = (doc) => doc?.microvm_id === this.microvmId;
  // Failed claim attempts per queued entry, for this awake period: cleared once the entry
  // is claimed or written refused, and on every resume.
  #claimFailures = new Map();
  // Verified manifests, or the fetch under way, by identity, version and checksum, which
  // never change for the VM's life, so a re-plan does not fetch and unpack the archive again.
  #manifests = new Map();
  // The entries the last plan skipped, so each is logged once while it stays skipped, not on
  // every poll.
  #skippedLast = new Set();
  // report-server's yes for a class, identity and version, for this awake period.
  #applies = new Set();
  // Set when a package's processes outlive every kill, and cleared only by a kill that
  // succeeds: until then no package is claimed, since a survivor shares the next one's uid.
  #processesSurvived = false;
  // Set when the restore failed: every queued run is refused with it.
  #restoreFailure = null;
  // The last state the loop wrote, with the drained ready's queue, so an idle poll does not
  // rewrite an unchanged document.
  #lastWritten = null;

  constructor({ env, makeStore, makeSyncer, makePackageBackend, makeStorage = () => null, makeFunctionClient, steps, unzip, startEgress, netGuard = verifySandbox, revokeReportServerToken = revokeOwnToken, askAppliesRoute = askApplies, now = () => Date.now(), sleep = sleepFor, restoreDeadlineMs = RESTORE_DEADLINE_MS, startTimer = everyInterval, processEnv = process.env }) {
    this.env = env;
    this.processEnv = processEnv;
    // The store, the syncer and the function client are built in /run, not here: the
    // Firebase project, the bucket and the function's URL are per-VM values that arrive
    // in runHookPayload.
    this.makeStore = makeStore;
    this.makeSyncer = makeSyncer;
    this.makePackageBackend = makePackageBackend;
    this.makeStorage = makeStorage;
    this.makeFunctionClient = makeFunctionClient;
    this.unzip = unzip;
    // Builds the package namespace and starts the egress proxy. Injected so the tests
    // need neither root nor a network, and so DIR mode can skip it.
    this.startEgress = startEgress;
    this.steps = steps;
    this.netGuard = netGuard;
    this.revokeReportServerToken = revokeReportServerToken;
    this.askApplies = askAppliesRoute;
    this.now = now;
    this.sleep = sleep;
    this.restoreDeadlineMs = restoreDeadlineMs;
    // Separate from `sleep`, which the loop waits on: the heartbeat ticks beside it.
    this.startTimer = startTimer;
    this.payload = null;
    this.syncer = null;
    this.storage = null;
    this.status = null;
    this.microvmId = null;
  }

  get state() {
    return this.#vm.state;
  }

  get expiresAt() {
    return this.#expiresAt;
  }

  get currentRun() {
    return this.#run;
  }

  // The outstanding run as the runner document names it, or null.
  get currentPackage() {
    return this.#run ? { class_hash: this.#run.classHash, package_key: this.#run.docId } : null;
  }

  // Resolves when the work now running stops: the restore and the pull loop it starts, or a
  // resumed pull loop; drained and suspended, or stood down.
  get loop() {
    return this.#loop;
  }

  #requireStarted() {
    if (!this.#ready) throw new HookError(409, "VM is not ready");
  }

  // ---- /run ----------------------------------------------------------------------

  // Lambda's /run. The payload is the only per-VM configuration, so a bad one fails
  // here rather than letting the VM serve traffic it cannot attribute.
  async run({ microvmId, runHookPayload }) {
    // /work, /idle and a claimed result all need the VM's own id.
    // A VM that cannot take work is stopped now rather than left awake.
    if (typeof microvmId !== "string" || microvmId === "") {
      throw new Error("/run's body carries no microvmId, so this VM could take no work");
    }
    this.microvmId = microvmId;
    this.payload = parseRunHookPayload(runHookPayload);
    setContext({ researcher: this.payload.platform_user_id, microvm_id: this.microvmId });
    // The switch is made when the process starts, which is the image build, before the
    // snapshot; this is each VM's own record that it still holds.
    const chain = defaultChainState(this.processEnv);
    if (chain.disabled) log.info("aws.default_chain_disabled", {});
    else log.error("aws.default_chain_enabled", { present: chain.present });
    this.callFunction = this.makeFunctionClient({ baseUrl: this.payload.function_url });

    // Before anything else, and fatal if it fails: a package running as the package
    // user could otherwise read execution-role credentials straight from IMDS.
    if (this.startEgress) {
      this.proxyUrl = await timed("run.start_egress", {}, () => this.startEgress());
    }
    await timed("run.verify_sandbox", {}, () =>
      this.netGuard({ uid: this.env.packageUid, proxyUrl: this.proxyUrl })
    );

    // Before the first status write, which needs the session token's claims. The claims
    // Firebase verified must name this VM's researcher: the S3 prefix is built from it.
    const store = await timed("run.sign_in", {}, () => this.#signIn(this.payload.firebase_project, this.payload.session_token));
    this.#session = store;
    this.status = new RunnerStatus({
      store,
      portal: this.payload.portal,
      platformUserId: this.payload.platform_user_id,
      platformId: this.payload.platform_id
    });

    this.#expiresAt = this.now() + EIGHT_HOURS_MS;
    this.#vm.to(STATES.STARTING);
    await this.status.writeFromHook("run", {
      state: STATES.STARTING,
      microvm_id: this.microvmId,
      image_version: this.env.imageVersion,
      expires_at: store.timestamp(new Date(this.#expiresAt)),
      current_package: null,
      error: null
    });

    // Every S3 call from here on, the pull-down first, goes through the broker's
    // credentials, fetched with this session's ID token.
    const prefix = researcherPrefix(this.payload.platform_user_id);
    this.storage = this.makeStorage({
      bucket: this.payload.bucket,
      prefix,
      fetchCredentials: () => this.#call("storage-credentials", {})
    });
    this.packageBackend = this.makePackageBackend({ bucket: this.payload.bucket, storage: this.storage });
    this.syncer = this.makeSyncer({
      bucket: this.payload.bucket,
      prefix,
      root: this.env.dataRoot,
      storage: this.storage
    });
    if (this.storage) await timed("run.storage_credentials", {}, () => this.storage.client());

    await timed("run.install_credential", {}, () =>
      this.steps.installCredential({ token: this.payload.report_server_token, portal: this.payload.portal })
    );

    // The restore runs after /run answers, so it is not held to the hook's 60 seconds; the
    // VM stays starting, and refuses /suspend and /terminate, until it is done.
    this.#answeredAt = this.now();
    const epoch = this.#epoch;
    this.#loop = this.#restoreThenWork(epoch).catch((err) => log.error("work.loop_failed", { error: err.message }));
    return { state: this.#vm.state };
  }

  // A store signed in with `token`, whose Firebase-verified claims name this VM's
  // researcher and portal and carry the runner claim; and, for a class token, its class.
  async #signIn(projectId, token, classHash = null) {
    const store = this.makeStore({ projectId });
    try {
      await store.signIn(token);
      const claims = await store.claims();
      const refuse = (why) => { throw new Error(`the ${classHash ? `class ${classHash}` : "session"} token ${why}`); };
      if (claims.platform_user_id == null || String(claims.platform_user_id) !== String(this.payload.platform_user_id)) {
        refuse(`names researcher ${claims.platform_user_id}, not ${this.payload.platform_user_id}`);
      }
      if (claims.platform_id !== this.payload.platform_id) refuse(`names portal ${claims.platform_id}, not ${this.payload.platform_id}`);
      if (claims.researcher_dashboard_runner !== true) refuse("carries no runner claim");
      if (classHash && claims.class_hash !== classHash) refuse(`names class ${claims.class_hash}`);
      return store;
    } catch (err) {
      await store.close?.().catch(() => {});
      throw err;
    }
  }

  async #call(route, body, { force = false } = {}) {
    const idToken = await bounded(this.#session.idToken(force), TOKEN_TIMEOUT_MS, "an ID token");
    return this.callFunction(route, { idToken, body });
  }

  async #heldScopes(alsoHolding) {
    const held = await this.steps.heldClasses({ dataRoot: this.env.dataRoot });
    return [...new Set([...held, ...(alsoHolding ? [alsoHolding] : [])])].sort();
  }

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
      if (restoreBy.aborted) {
        return this.#failRestore(epoch, `The machine could not restore your saved data within ${Math.round(this.restoreDeadlineMs / 60_000)} minutes.`);
      }
      // Punctuated after redaction, whose token patterns would take a trailing period with them.
      const detail = redact(err.message);
      return this.#failRestore(epoch, `The machine could not restore your saved data: ${detail}${/[.!?]$/.test(detail) ? "" : "."}`);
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
  // The failure is written again once a /work has answered, since report-service records the
  // launch, as starting, before that answer and possibly after the first write; a write that
  // fails is tried again at the next answer.
  async #failRestore(epoch, reason) {
    log.error("restore.failed", { error: reason });
    this.#vm.to(STATES.FAILED);
    this.#restoreFailure = reason;
    const failed = { state: STATES.FAILED, error: reason };
    await this.status.writeFromHook("work", failed);
    let written = false;
    while (this.#current(epoch)) {
      let wait = this.env.idlePollMs;
      try {
        const request = await this.#adopt(await this.#call("work", { microvm_id: this.microvmId }), epoch);
        if (!request) return;
        if (!written) written = Boolean(await this.status.writeFromHook("work", failed));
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

  #launching(err) {
    return err.status === 409 && this.now() - this.#answeredAt < LAUNCH_RECORD_WINDOW_MS;
  }

  // ---- the pull loop -------------------------------------------------------------

  #startLoop() {
    const epoch = this.#epoch;
    this.#loop = this.#workLoop(epoch, true).catch((err) => log.error("work.loop_failed", { error: err.message }));
  }

  #current(epoch) {
    return epoch === this.#epoch && !this.#vm.isTerminal && !this.#terminating;
  }

  // A runner-document write from the loop, which commits only while its epoch is current and
  // no /suspend has begun: tested in the write's transaction, so one sent before the hook
  // cannot land over the hook's own.
  #loopWrite(epoch, fields) {
    return this.status.writeFromHook("work", fields, {
      onlyIf: () => this.#current(epoch) && this.#vm.state !== STATES.SUSPENDING && this.#vm.state !== STATES.SUSPENDED
    });
  }

  // Asks for work, runs it one package at a time, asking again after each, and once
  // nothing is left, keeps asking through the idle period before asking to be
  // suspended. A loop stands down once its epoch has passed.
  async #workLoop(epoch, afterResume) {
    let force = afterResume;
    let idleSince = null;
    let refreshed = !afterResume;
    // One poll that ran nothing, whether /work found nothing or a call failed: the idle
    // period counts both, so a failure that keeps repeating still reaches /idle. Answers
    // whether the loop ends.
    const idleTurn = async () => {
      // A run held across a suspend is not idle: the failure only waits, since /idle would
      // decline and a flush would race the package still writing.
      if (this.#run) {
        await this.sleep(this.env.idlePollMs);
        return false;
      }
      idleSince ??= this.now();
      if (this.now() - idleSince < this.env.idlePeriodMs) {
        await this.sleep(this.env.idlePollMs);
        return false;
      }
      // The flush the /suspend hook would make, made first, so no suspend depends on the
      // hook being delivered.
      const flushed = await this.syncer.flushAndVerify("idle");
      if (!this.#current(epoch)) return true;
      if (!flushed.ok) {
        log.error("sync.failed", { hook: "idle", error: flushed.reason });
        idleSince = this.now();
        return false;
      }
      let idle;
      try {
        idle = await this.#call("idle", { microvm_id: this.microvmId });
      } catch (err) {
        if (!this.#current(epoch)) return true;
        log.warn("idle.failed", { status: err.status ?? null, error: err.message });
        idleSince = this.now();
        return false;
      }
      if (!this.#current(epoch)) return true;
      if (idle.work_queued) {
        idleSince = null;
        return false;
      }
      if (idle.suspended) {
        log.info("idle.suspended", {});
        return true;
      }
      // Declined without work to hand out, most often a run still recorded as running
      // here: wait out another idle period rather than asking again at once.
      log.warn("idle.declined", { answer: idle });
      idleSince = this.now();
      return false;
    };
    while (this.#current(epoch)) {
      let answer;
      try {
        answer = await this.#call("work", { microvm_id: this.microvmId }, { force });
      } catch (err) {
        if (!this.#current(epoch)) return;
        const launching = this.#launching(err);
        log.warn("work.failed", { status: err.status ?? null, error: err.message, retry_in_ms: launching ? LAUNCH_RETRY_MS : this.env.idlePollMs });
        if (launching) await this.sleep(LAUNCH_RETRY_MS);
        else if (await idleTurn()) return;
        continue;
      }
      if (!this.#current(epoch)) return;
      force = false;

      let request;
      try {
        request = await this.#adopt(answer, epoch);
      } catch (err) {
        log.error("work.token_refused", { error: err.message });
        if (await idleTurn()) return;
        continue;
      }

      if (!request) return;

      // A run held across the suspend reads running again, unless its final write is under way.
      if (this.#run && !this.#run.finishing && this.#vm.state === STATES.READY) {
        this.#vm.to(STATES.RUNNING);
        await this.#loopWrite(epoch, { state: STATES.RUNNING, ...this.#runningPackage() });
        if (!this.#current(epoch)) return;
      }

      // After a resume: fresh credentials before the syncer ticks again, and nothing
      // claimed until a package the suspend interrupted has finished and /work has been
      // asked again.
      if (!refreshed) {
        try {
          this.storage?.markStale();
          if (this.storage) await this.storage.client();
        } catch (err) {
          log.error("storage.credentials_failed", { error: err.message });
          if (await idleTurn()) return;
          continue;
        }
        if (!this.#current(epoch)) return;
        this.syncer.start();
        refreshed = true;
      }
      if (this.#run) {
        await this.#run.done;
        if (!this.#current(epoch)) return;
        continue;
      }

      const plan = await this.#plan(request, epoch);
      if (!plan || !this.#current(epoch)) return;
      if (plan.next) {
        idleSince = null;
        // A claim that could not be written is tried again after one idle poll, not at once.
        if (!(await this.#runPackage(plan, epoch))) await this.sleep(this.env.idlePollMs);
        continue;
      }

      const ready = `${STATES.READY} ${JSON.stringify(plan.queue)}`;
      if (this.#lastWritten !== ready) {
        const written = await this.#loopWrite(epoch, { state: STATES.READY, current_package: null, queue: plan.queue, error: null });
        if (written && this.#current(epoch)) this.#lastWritten = ready;
      }
      if (this.#vm.state === STATES.RUNNING) this.#vm.to(STATES.READY);
      if (await idleTurn()) return;
    }
  }

  // Adopts a /work answer: a new session store and a new store per class, each signed
  // in with this answer's tokens and checked against this VM's researcher before its
  // first write. The last request's stores are closed, except one a package still uses.
  async #adopt(answer, epoch) {
    if (answer.firebase_project !== this.payload.firebase_project) {
      throw new Error(`/work names project ${answer.firebase_project}, not ${this.payload.firebase_project}`);
    }
    const session = await this.#signIn(this.payload.firebase_project, answer.session_token);
    const classStores = new Map();
    const scopes = answer.scopes ?? {};
    for (const [classHash, entry] of Object.entries(scopes)) {
      const token = entry?.class_tokens?.[this.payload.firebase_project];
      if (!token) {
        log.error("work.class_refused", { class_hash: classHash, error: `no class token for ${this.payload.firebase_project}` });
        continue;
      }
      try {
        classStores.set(classHash, await this.#signIn(this.payload.firebase_project, token, classHash));
      } catch (err) {
        log.error("work.class_refused", { class_hash: classHash, error: err.message });
      }
    }

    // A resume during the sign-ins has started a loop whose stores these must not replace.
    if (!this.#current(epoch)) {
      await Promise.all([session, ...classStores.values()].map((s) => s.close?.().catch(() => {})));
      return null;
    }
    const retiring = [this.#session, ...this.#classStores.values()].filter((s) => s && s !== this.#run?.store);
    this.#session = session;
    this.status.store = session;
    this.#classStores = classStores;
    await Promise.all(retiring.map((s) => s.close?.().catch(() => {})));
    return { packages: answer.packages ?? [], scopes, classStores };
  }

  #docs(classHash, store) {
    return new ClassDocuments({
      store,
      portal: this.payload.portal,
      classHash,
      platformUserId: this.payload.platform_user_id,
      platformId: this.payload.platform_id
    });
  }

  // Refuses, written failed and never running, every package the answer holds that cannot
  // run; an entry with no class store, no usable result id, or CLAIM_ATTEMPTS failed
  // attempts cannot be written and stays queued. After a failed restore the limit does not
  // apply: that VM can run nothing, and an entry left queued would keep it awake until its cap,
  // so the refusal is tried at every poll. Returns {next, queue}, or null once the epoch has
  // passed.
  async #plan(request, epoch) {
    const candidates = [];
    // Entries this plan wrote `failed`, which are no longer queued.
    const resolved = new Set();
    const skipped = new Set();
    const blocked = this.#restoreFailure ?? (request.packages.length > 0 && this.#processesSurvived && !(await this.#killSurvivors()) && PROCESSES_SURVIVED_REASON);
    if (!this.#current(epoch)) return null;
    const skip = (entry, error) => {
      const key = `${entry.class_hash}/${entry.identity}/${entry.package_key}`;
      if (!this.#skippedLast.has(key)) log.error("package.skipped", { scope: entry.class_hash, package: entry.identity, error });
      skipped.add(key);
    };
    for (const entry of request.packages) {
      // A resume stands this plan down: the new loop's plan decides, with its own stores.
      if (!this.#current(epoch)) return null;
      const store = request.classStores.get(entry.class_hash);
      if (!store) {
        skip(entry, "no class store for this class");
        continue;
      }
      if (!this.#restoreFailure && (this.#claimFailures.get(this.#claimKey(entry)) ?? 0) >= CLAIM_ATTEMPTS) continue;
      const docs = this.#docs(entry.class_hash, store);
      const pkg = { identity: entry.identity, version: entry.version, checksum: entry.checksum };
      const refuse = (error) => this.#refuse({ entry, docs, pkg, error, resolved, epoch });

      if (!IDENTITY.test(entry.identity ?? "") || !VERSION.test(entry.version ?? "") || !CHECKSUM.test(entry.checksum ?? "")
          || !Number.isInteger(entry.catalog_id) || entry.catalog_id < 1) {
        if (PACKAGE_DOC_ID.test(docIdOf(entry) ?? "")) await refuse("the queued package does not match the catalog's grammar");
        else skip(entry, `unusable identity ${entry.identity} and package key ${entry.package_key}`);
        continue;
      }
      const docId = packageDocId(entry.identity);
      if (entry.package_key !== undefined && entry.package_key !== docId) {
        await refuse(`/work named this package ${entry.package_key}, but its identity is ${docId}`);
        continue;
      }
      if (blocked) {
        await refuse(blocked);
        continue;
      }
      const scope = request.scopes[entry.class_hash]?.scope;
      const scopeProblem = checkScope(scope, entry.class_hash);
      if (scopeProblem) {
        await refuse(scopeProblem);
        continue;
      }

      const archiveKey = `${entry.identity}@${entry.version}@${entry.checksum}`;
      // The fetch in flight is shared, so a plan started by a resume never fetches the same
      // archive into the same directory beside it.
      if (!this.#manifests.has(archiveKey)) {
        const fetching = this.steps.resolvePackage({ pkg, backend: this.packageBackend, workRoot: this.env.workRoot, unzip: this.unzip });
        this.#manifests.set(archiveKey, fetching);
        fetching.catch(() => this.#manifests.delete(archiveKey));
      }
      let manifest;
      try {
        manifest = await this.#manifests.get(archiveKey);
      } catch (err) {
        if (!this.#current(epoch)) return null;
        // A failed fetch is tried again at the next poll, as a failed applies check is; an
        // archive refused for what it holds fails at once.
        if (err instanceof PackageFetchFailed) await this.#countOrRefuse({ entry, docs, pkg, resolved, epoch }, err, err.message);
        else await refuse(err.message);
        continue;
      }
      if (!this.#current(epoch)) return null;
      const declared = manifest.expected_duration_seconds;
      if (declared > this.env.packageMaxDurationSeconds) {
        await refuse(`the package declares ${declared}s, over the runner's ceiling of ${this.env.packageMaxDurationSeconds}s`);
        continue;
      }
      const appliesKey = `${entry.class_hash}/${entry.identity}@${entry.version}`;
      if (declaresPatterns(manifest.urls) && !this.#applies.has(appliesKey)) {
        let verdict;
        try {
          const profile = await docs.profile();
          if (!profile) {
            await refuse("this class's authored profile has not been derived yet; open the dashboard for it and run the package again");
            continue;
          }
          verdict = await this.askApplies({
            baseUrl: this.payload.report_server_url,
            token: this.payload.report_server_token,
            urls: manifest.urls,
            scopeUrls: [...(profile.assignment_urls ?? []), ...(profile.interactive_urls ?? [])]
          });
        } catch (err) {
          if (!this.#current(epoch)) return null;
          log.warn("report_server.refused", { call: "applies", scope: entry.class_hash, package: entry.identity, status: err.status ?? null, error: err.message });
          if (err.refusal) {
            await refuse(`report-server would not check this package against this class: ${err.message}`);
          } else {
            await this.#countOrRefuse({ entry, docs, pkg, resolved, epoch }, err, `report-server could not say whether the package applies to this class (${err.message})`);
          }
          continue;
        }
        if (!verdict.applies) {
          await refuse(`the package does not apply to this class: ${verdict.reason}`);
          continue;
        }
        if (this.#current(epoch)) this.#applies.add(appliesKey);
      }
      candidates.push({ entry, pkg, docId, docs, store, scope, manifest, declared });
    }

    // The window, up front: the answer's declared durations in order, against what the
    // VM has left; from the package the window runs out on, every one is failed.
    if (!this.#current(epoch)) return null;
    const left = this.#expiresAt - WINDOW_RESERVE_MS - this.now();
    let sum = 0;
    let runnable = null;
    for (const candidate of candidates) {
      if (!this.#current(epoch)) return null;
      sum += candidate.declared * 1000;
      if (sum > left) {
        await this.#refuse({
          entry: candidate.entry,
          docs: candidate.docs,
          pkg: candidate.pkg,
          error: `VM window exhausted: ${Math.max(0, Math.floor(left / 1000))}s left, and this package and the ones before it declare ${Math.floor(sum / 1000)}s`,
          resolved,
          epoch
        });
        continue;
      }
      runnable ??= candidate;
    }
    if (!this.#current(epoch)) return null;
    this.#skippedLast = skipped;
    // Still queued, as the runner document lists it: every entry this plan did not write refused.
    const queue = request.packages
      .filter((p) => !resolved.has(this.#claimKey(p)) && PACKAGE_DOC_ID.test(docIdOf(p) ?? ""))
      .map((p) => ({ class_hash: p.class_hash, package_key: docIdOf(p) }));
    return { next: runnable, queue };
  }

  // A package refused before any claim: logged, and written failed with the reason. A
  // write that fails counts as a claim attempt.
  async #refuse({ entry, docs, pkg, error, resolved, epoch }) {
    if (!this.#current(epoch)) return;
    log.warn("package.refused", { scope: entry.class_hash, package: entry.identity, error });
    try {
      await bounded(docs.refused(docIdOf(entry), { pkg, error }));
      this.#resolved(entry, resolved);
      // The function listed it in the status document's queue, so a drained VM writes
      // ready again to take it off.
      this.#lastWritten = null;
    } catch (err) {
      this.#noteClaimFailure(entry, err, epoch);
    }
  }

  // A failure that may pass counts as an attempt, and the last attempt writes the entry
  // refused: left queued, it would keep the VM awake until its cap, since /idle declines to
  // suspend while work is queued.
  async #countOrRefuse({ entry, docs, pkg, resolved, epoch }, err, reason) {
    if (this.#noteClaimFailure(entry, err, epoch) >= CLAIM_ATTEMPTS) {
      await this.#refuse({ entry, docs, pkg, error: `${reason}; run it again`, resolved, epoch });
    }
  }

  #claimKey(entry) {
    return `${entry.class_hash}/${entry.identity}`;
  }

  // The entry's result is written, so it starts again from no failed attempts if it is
  // queued again.
  #resolved(entry, resolved) {
    this.#claimFailures.delete(this.#claimKey(entry));
    resolved?.add(this.#claimKey(entry));
  }

  // A failure that settles after a resume belongs to the period the resume ended, whose
  // counts the resume cleared, so it is not charged to the new one.
  #noteClaimFailure(entry, err, epoch) {
    if (!this.#current(epoch)) return 0;
    const key = this.#claimKey(entry);
    const count = (this.#claimFailures.get(key) ?? 0) + 1;
    this.#claimFailures.set(key, count);
    log.error("package.claim_failed", { scope: entry.class_hash, package: entry.identity, attempt: count, error: err.message });
    return count;
  }

  // Beats every HEARTBEAT_SECONDS until stopped, skipping a tick while the last beat is
  // still unsettled. `settled` stops it and waits out a beat in flight.
  #startHeartbeat(docs, docId) {
    let inFlight = null;
    const cancel = this.startTimer(HEARTBEAT_SECONDS * 1000, () => {
      if (inFlight) return;
      inFlight = docs.beat(docId)
        .catch((err) => log.warn("heartbeat.failed", { error: err.message }))
        .finally(() => { inFlight = null; });
    });
    return { cancel, settled: async () => { cancel(); await inFlight; } };
  }

  // While a run is outstanding every runner-document write names it, so a write lost at
  // the claim is repaired by the next one and the document never names an earlier run.
  #runningPackage() {
    return this.#run ? { current_package: this.currentPackage } : {};
  }

  async #runPackage({ next, queue }, epoch) {
    const { entry, pkg, docId, docs, store, scope, manifest, declared } = next;
    let resolveDone;
    this.#run = { docId, classHash: entry.class_hash, store, docs, pkg, done: new Promise((r) => { resolveDone = r; }) };
    setContext({ scope: entry.class_hash, package: entry.identity });
    try {
      try {
        await docs.claim(docId, { pkg, imageVersion: this.env.imageVersion, microvmId: this.microvmId, expectedDurationSeconds: declared, heartbeatSeconds: HEARTBEAT_SECONDS });
      } catch (err) {
        await this.#countOrRefuse({ entry, docs, pkg, epoch }, err, `the runner could not record its claim on this package (${err.message})`);
        return false;
      }
      this.#resolved(entry);
      // The VM is ending: the hook writes this run failed and the runner document terminated,
      // which may by now name a newer VM, so nothing more is written or run.
      if (this.#terminating) return true;
      // A claim that lands while /suspend runs leaves the hook's state standing until the resume.
      if (this.#vm.state !== STATES.RUNNING && canTransition(this.#vm.state, STATES.RUNNING)) this.#vm.to(STATES.RUNNING);
      this.#lastWritten = STATES.RUNNING;
      // Skipped while /suspend runs: the hook's writes name this run, and the resume's
      // cycle writes it running.
      await this.#loopWrite(epoch, {
        state: STATES.RUNNING,
        current_package: this.currentPackage,
        error: null,
        queue: queue.filter((p) => p.class_hash !== entry.class_hash || p.package_key !== docId),
        scopes: await this.#heldScopes(entry.class_hash)
      });
      // A /terminate that arrived during that write leaves the run to the hook, unstarted.
      if (this.#terminating) return true;
      // A package started while /suspend flushes could fail its verify, so it starts after
      // the resume.
      if (this.#awake) {
        await this.#awake;
        if (this.#terminating) return true;
      }
      this.#run.heartbeat = this.#startHeartbeat(docs, docId);
      const heartbeat = this.#run.heartbeat;

      const timeoutMs = this.env.packageTimeoutMs ?? declared * 1000 + PACKAGE_TIMEOUT_MARGIN_MS;
      let timedOut = false;
      // The bound ends the sandboxed process too: a timeout of the process's own would count
      // the time the VM spent suspended.
      const abort = new AbortController();
      let bound;
      const timeout = new Promise((_, reject) => {
        bound = new AwakeBound(timeoutMs, () => {
          timedOut = true;
          abort.abort();
          reject(new Error(`the package ran past its ${Math.round(timeoutMs / 1000)}s bound`));
        }, this.now);
      });
      this.#run.bound = bound;
      bound.start();
      const running = this.#steps({ entry, docId, docs, scope, manifest, signal: abort.signal, cancelled: () => timedOut });
      try {
        const result = await Promise.race([running, timeout]).finally(() => { this.#run.finishing = true; });
        // /terminate's failure write is the last word on this run: what the package left
        // after the hook's flush was never synced.
        if (this.#terminating) return true;
        try {
          await docs.counts(result.counts);
        } catch (err) {
          log.error("status.write_failed", { write: "counts", error: err.message });
        }
        await heartbeat?.settled();
        if (this.#terminating) return true;
        await docs.done(docId, { pkg, imageVersion: this.env.imageVersion, summary: result.summary, display: result.display });
      } catch (err) {
        log.error("package.failed", { error: err.message });
        if (err instanceof PackageProcessesSurvived) this.#processesSurvived = true;
        if (timedOut) await this.#endTimedOutPackage(running);
        await heartbeat?.settled();
        if (this.#terminating) return true;
        await docs.failed(docId, { pkg, error: err.message })
          .catch((writeErr) => log.error("status.write_failed", { write: "result", error: writeErr.message }));
      } finally {
        bound.end();
      }
      return true;
    } finally {
      const run = this.#run;
      this.#run = null;
      setContext({ scope: null, package: null });
      if (this.#vm.state === STATES.RUNNING) this.#vm.to(STATES.READY);
      // A class store the adoption kept for this run goes now.
      if (run && ![...this.#classStores.values()].includes(run.store)) await run.store.close?.().catch(() => {});
      resolveDone();
    }
  }

  // A package past its bound may still be running as the uid the next package runs as, so
  // it is killed, and its step given time to end, before anything else happens.
  async #endTimedOutPackage(running) {
    try {
      await this.steps.killPackageProcesses({ uid: this.env.packageUid });
    } catch (err) {
      this.#processesSurvived = true;
      log.error("package.kill_failed", { error: err.message });
    }
    await bounded(running.catch(() => {}), PACKAGE_END_TIMEOUT_MS, "the timed-out package's end")
      .catch((err) => log.error("package.kill_failed", { error: err.message }));
  }

  // Tries the kill again before a plan; answers whether the uid is now clear.
  async #killSurvivors() {
    try {
      await this.steps.killPackageProcesses({ uid: this.env.packageUid });
    } catch (err) {
      log.error("package.kill_failed", { error: err.message });
      return false;
    }
    this.#processesSurvived = false;
    log.info("package.processes_stopped", {});
    return true;
  }

  async #steps({ entry, docId, docs, scope, manifest, signal, cancelled }) {
    const stage = async (name, fn) => {
      if (cancelled()) throw new Error("the package's run was ended before its next stage");
      await docs.stage(docId, name);
      return timed(`package.${name}`, {}, fn);
    };
    const prepared = await stage("prepare_package", () =>
      this.steps.preparePackage({
        workRoot: this.env.workRoot,
        dataRoot: this.env.dataRoot,
        classHash: entry.class_hash,
        docId,
        scope,
        catalogId: entry.catalog_id,
        portal: this.payload.portal,
        token: this.payload.report_server_token,
        reportServerUrl: this.payload.report_server_url,
        bucket: this.payload.bucket,
        storagePrefix: researcherPrefix(this.payload.platform_user_id),
        uid: this.env.packageUid,
        proxyUrl: this.proxyUrl
      })
    );

    // Diagnostic, not a gate: what the package's own uid sees of its data directory.
    try {
      const probe = await this.steps.probeWritable({ uid: this.env.packageUid, dir: prepared.paths.dataDir });
      log.info("package.write_probe", { output: String(probe?.stdout ?? probe ?? "").trim() });
    } catch (err) {
      log.warn("package.write_probe_failed", { error: err.message });
    }

    const written = await stage("run_package", () =>
      this.steps.runPackage({
        manifest,
        paths: prepared.paths,
        env: prepared.env,
        uid: this.env.packageUid,
        signal,
        proxyUrl: this.proxyUrl
      })
    );

    // The package made the pulls, so it is the one that knows the counts.
    const reported = await this.steps.readPackageCounts({ outputDir: prepared.paths.outputDir });
    return {
      summary: written.summary,
      display: written.display,
      counts: {
        answers: reported.answers,
        logs: reported.logs,
        logFreshnessAt: reported.log_freshness_at
      }
    };
  }

  // ---- the lifecycle hooks -------------------------------------------------------

  async suspend() {
    this.#requireStarted();
    this.#suspendSeen = true;
    this.#vm.to(STATES.SUSPENDING);
    this.#awake ??= new Promise((resolve) => { this.#wake = resolve; });
    this.#run?.bound?.pause();
    await this.status.writeFromHook("suspend", { state: STATES.SUSPENDING, ...this.#runningPackage() });
    // A package still writing would fail the verify, so it is stopped where it stands
    // until /resume.
    await this.#freezePackage();
    this.syncer.stop();

    // A suspend on a sync that cannot be proven is exactly what this contract exists to
    // refuse, so this hook answers 500 then, as /terminate does.
    const result = await this.syncer.flushAndVerify("suspend");
    if (!result.ok) {
      log.error("sync.failed", { hook: "suspend", error: result.reason });
      // Lambda terminates a VM whose /suspend fails, and delivers no /terminate, so this
      // hook does /terminate's work before it answers.
      this.#terminating = true;
      this.#epoch += 1;
      this.#wakeClaims();
      await this.#failOutstandingRun("suspend");
      await this.#revokeToken("suspend");
      this.#vm.to(STATES.FAILED);
      await this.status.writeFromHook("suspend", { state: STATES.FAILED, error: redact(result.reason), ...this.#runningPackage() }, { onlyIf: this.#ownDocument });
      throw new HookError(500, result.reason);
    }
    this.#vm.to(STATES.SUSPENDED);
    // queue is kept by not being written, and current_package is the outstanding run's or
    // left alone: together they tell "paused while idle" from "suspended mid-run".
    await this.status.writeFromHook("suspend", { state: STATES.SUSPENDED, ...this.#runningPackage() });
    return { state: this.#vm.state, ...result };
  }

  // Writes nothing and awaits nothing: the session is stale, and a write on it could hang
  // past the hook's 60 seconds. The loop that follows asks for work with a fresh ID
  // token, adopts new stores and fetches new credentials.
  resume() {
    this.#requireStarted();
    this.#epoch += 1;
    // /suspend wrote suspended, so the next drained answer writes ready again.
    this.#lastWritten = null;
    this.#claimFailures.clear();
    this.#applies.clear();
    if (!this.#suspendSeen) log.warn("lifecycle.resume_without_suspend", {});
    this.#suspendSeen = false;
    if (this.#frozen) {
      this.#frozen = false;
      // After the stop has ended, or a stop still under way would land after the continue.
      const freezing = this.#freezing;
      this.#freezing = null;
      freezing.catch(() => {})
        .then(() => this.steps.thawPackageProcesses({ uid: this.env.packageUid }))
        .catch((err) => log.error("package.thaw_failed", { error: err.message }));
    }
    this.storage?.markStale();
    this.syncer.stop();
    if (this.#vm.state === STATES.SUSPENDED) this.#vm.to(STATES.READY);
    this.#run?.bound?.start();
    this.#wakeClaims();
    this.#startLoop();
    return { state: this.#vm.state };
  }

  async terminate() {
    this.#requireStarted();
    this.#terminating = true;
    this.#epoch += 1;
    this.#wakeClaims();
    // First, and bounded, so it is sent before whatever the flush costs: a run outstanding
    // at termination was interrupted, whether or not the flush completes.
    await this.#failOutstandingRun("terminate");
    // Before the sync, because the sync can fail the hook and the credential should
    // stop working whether or not the data made it out.
    await this.#revokeToken("terminate");
    // The VM's last flush has no next scan to repair a file the package was still writing.
    await this.#freezePackage();

    this.syncer.stop();
    const result = await this.syncer.flushAndVerify("terminate");
    if (!result.ok) {
      if (this.#vm.state !== STATES.FAILED) this.#vm.to(STATES.FAILED);
      log.error("sync.failed", { hook: "terminate", error: result.reason });
      await this.status.writeFromHook("terminate", { state: STATES.FAILED, error: redact(result.reason), ...this.#runningPackage() }, { onlyIf: this.#ownDocument });
      throw new HookError(500, result.reason);
    }
    this.#vm.to(STATES.TERMINATED);
    await this.status.writeFromHook("terminate", { state: STATES.TERMINATED, ...this.#runningPackage() }, { onlyIf: this.#ownDocument });
    return { state: this.#vm.state, ...result };
  }

  // Stops the outstanding run's processes where they stand, until /resume continues them.
  // One that cannot be stopped is left to the verify.
  async #freezePackage() {
    if (!this.#run || this.#frozen) return;
    this.#frozen = true;
    this.#freezing = this.steps.freezePackageProcesses({ uid: this.env.packageUid });
    try {
      await bounded(this.#freezing, FREEZE_TIMEOUT_MS, "stopping the package");
    } catch (err) {
      log.error("package.freeze_failed", { error: err.message });
    }
  }

  #wakeClaims() {
    this.#wake?.();
    this.#awake = null;
    this.#wake = null;
  }

  async #failOutstandingRun(hook) {
    if (!this.#run) return;
    const { docs, docId, pkg } = this.#run;
    // No wait for a beat in flight: one store sends its writes in order.
    this.#run.heartbeat?.cancel();
    this.#run.bound?.end();
    try {
      await bounded(docs.failed(docId, { pkg, error: LOST_RUN_REASON }));
    } catch (err) {
      log.error("status.write_failed", { hook, write: "result", error: err.message });
    }
  }

  async #revokeToken(hook) {
    try {
      await bounded(this.revokeReportServerToken({
        baseUrl: this.payload.report_server_url,
        token: this.payload.report_server_token
      }), REVOKE_TIMEOUT_MS, "the revocation");
      log.info("report_server.revoked", { hook });
    } catch (err) {
      // An unrevoked token is a residual the design accepts: it expires after nine hours
      // and the researcher's next launch revokes it.
      log.warn("report_server.refused", { call: "revoke", hook, error: err.message });
    }
  }
}

// An entry's result document id: derived from its identity, or the one /work named when
// the identity is unusable.
function docIdOf(entry) {
  return IDENTITY.test(entry.identity ?? "") ? packageDocId(entry.identity) : entry.package_key;
}

// The scope block rigse sent and /work returns, as the runner writes it into scope.json.
function checkScope(scope, classHash) {
  if (!scope || scope.kind !== "class") return "the queued scope is not a class scope";
  if (scope.id !== classHash) return `the queued scope names ${scope.id}, not ${classHash}`;
  if (!Array.isArray(scope.classes) || scope.classes.length !== 1 || scope.classes[0]?.class_hash !== classHash
      || !Number.isInteger(scope.classes[0]?.class_id) || scope.classes[0].class_id < 1) {
    return "the queued scope's class list is not this class";
  }
  if (!Array.isArray(scope.assignments)) return "the queued scope carries no assignment list";
  return null;
}

