import path from "node:path";

// Which stored files a restore fetches and which it prunes: cc-data's superseded store
// versions, temp files and finished downloads' segments, which a sync tick uploaded and cc-data
// never reads again, judged per dataset folder against its manifest. Anything else, or a
// folder whose manifest cannot be trusted, is fetched as it is. The manifest is the package's
// to write, so a crafted one can only make a restore prune its own folder's files that match
// these name patterns; every path pruned comes from the backend's own listing.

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

// Whether each download key's segments are finished: complete, with no entry still under way
// (cc-data marks an entry incomplete before its first segment page). A segment pruned while a
// later flush had uploaded it but not the manifest only makes cc-data restart that download.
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
  if (keep.has(rel)) return null;
  const base = path.posix.basename(rel);
  if (base.endsWith(".tmp") || base.includes(".tmp-")) return "temp";
  if (!rel.includes("/") && /\.v\d+\.jsonl$/.test(rel)) return "superseded";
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
