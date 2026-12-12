import path from "node:path";

// Which stored files a restore fetches and which it prunes: cc-data's superseded store and
// membership versions, temp files and finished downloads' segments, which a sync tick uploaded
// and cc-data never reads again, judged per dataset folder against its manifest. Anything else,
// or a folder whose manifest cannot be trusted, is fetched as it is. The manifest is the
// package's to write, so a crafted one can only make a restore prune its own folder's files
// that match these name patterns; every path pruned comes from the backend's own listing.

// <portal>/datasets/<name>/ under CC_DATA_ROOT, which package-env.js puts at cc-data/.
const DATASET_MANIFEST = /^cc-data\/[^/]+\/datasets\/[^/]+\/manifest\.json$/;
// cc-data's CurrentManifestVersion: a newer manifest may name files in fields this cannot read.
const MANIFEST_VERSION = 1;
// cc-data's only class-keyed store type, whose segments and entries are keyed by class.
const CLASS_KEYED = new Set(["recent_logs"]);
// A store or membership version in the folder itself: its name without the version, and the version.
const VERSIONED = /^([^/]+)\.v(\d+)\.jsonl$/;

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
  if ([...Object.values(manifest.stores), ...Object.values(manifest.membership)].some((entry) => typeof entry?.file !== "string")) {
    return "a store or membership entry names no file";
  }
  // A flush uploads in sorted path order, so one cut short can leave manifest.json naming a
  // file sorted after it that never reached the prefix.
  const missing = [...named(manifest)].filter((file) => !files.has(file));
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

// The version the manifest names for each store or membership file name, keyed by the name
// without its `.vN.jsonl`.
function namedVersions(manifest) {
  const versions = new Map();
  for (const { file } of [...Object.values(manifest.stores), ...Object.values(manifest.membership)]) {
    const m = file.match(VERSIONED);
    if (m) versions.set(m[1], Number(m[2]));
  }
  return versions;
}

// Whether each download key's segments are finished. A paged download's entry is marked
// incomplete before its first segment page, so a complete entry with no other entry under way
// means its segments are done. A class's recent logs keep their complete entry while a
// re-pull writes its segment, and cc-data merges that segment at the next pull when a cursor
// sits beside it, so a class-keyed segment is finished only with no cursor in `files`.
// A segment pruned while a later flush had uploaded it but not the manifest only makes
// cc-data restart that download.
function finishedSegments(manifest, files) {
  const state = new Map();
  for (const d of Array.isArray(manifest.downloads) ? manifest.downloads : []) {
    if (!isObject(d) || typeof d.type !== "string") continue;
    const key = `${d.type}_${CLASS_KEYED.has(d.type) ? d.class_id : d.run_id}`;
    const merging = CLASS_KEYED.has(d.type) && files.has(`segments/seg_${key}.cursor.json`);
    state.set(key, d.complete === true && !merging && state.get(key) !== false);
  }
  return state;
}

// A store or membership version newer than the one the manifest names is kept: cc-data's
// reindex adopts it when a merge wrote it but stopped before rewriting the manifest.
function unusedReason(rel, keep, versions, finished) {
  if (keep.has(rel)) return null;
  const base = path.posix.basename(rel);
  if (base.endsWith(".tmp") || base.includes(".tmp-")) return "temp";
  const version = rel.match(VERSIONED);
  if (version && versions.has(version[1]) && Number(version[2]) < versions.get(version[1])) return "superseded";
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
    judged.set(folder, { keep: named(manifest), versions: namedVersions(manifest), finished: finishedSegments(manifest, files) });
  }

  const restore = [];
  const unused = [];
  for (const obj of listing) {
    const folder = folders.find((f) => obj.path.startsWith(`${f}/`));
    const judge = folder && judged.get(folder);
    const reason = judge ? unusedReason(obj.path.slice(folder.length + 1), judge.keep, judge.versions, judge.finished) : null;
    if (reason) unused.push({ ...obj, reason });
    else restore.push(obj);
  }
  return { restore, unused, refused };
}
