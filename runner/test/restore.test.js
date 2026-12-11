import assert from "node:assert/strict";
import test from "node:test";
import { planRestore } from "../server/sync/restore.js";

const DS = "cc-data/learn.concord.org/datasets/pkg-2";
const at = (rel, size = 1) => ({ path: `${DS}/${rel}`, size });
const manifest = (over = {}) => ({
  version: 1,
  stores: { answers: { file: "answers.v57.jsonl" }, recent_logs: { file: "recent_logs.v9.jsonl" } },
  membership: { "answers/2502": { file: "members_answers_2502.v57.jsonl" } },
  downloads: [
    { type: "answers", run_id: 2502, complete: true, files: [] },
    { type: "answers", run_id: 2503, complete: false },
    { type: "recent_logs", run_id: 0, class_id: 91625, complete: true },
    { type: "report", run_id: 2415, complete: true, files: ["report_2415.csv", "extra_download.v1.jsonl"] }
  ],
  attachments: [{ file: "extra_attachment.v1.jsonl" }, { file: "attachments/ab_notes.tmp-2.png" }],
  materialized: { answers: { file: "extra_view.v1.jsonl" } },
  ...over
});
const live = ["manifest.json", "answers.v57.jsonl", "recent_logs.v9.jsonl", "members_answers_2502.v57.jsonl", "report_2415.csv",
  "extra_download.v1.jsonl", "extra_attachment.v1.jsonl", "extra_view.v1.jsonl", "attachments/ab_notes.tmp-2.png"];
const leftovers = {
  "answers.v56.jsonl": "superseded",
  "recent_logs.v8.jsonl": "superseded",
  "members_answers_2502.v56.jsonl": "superseded",
  "answers.v58.jsonl.tmp": "temp",
  "manifest.json.tmp-1234": "temp",
  "attachments/ab.bin.tmp-99": "temp",
  "segments/seg_answers_2502.jsonl": "finished segment",
  "segments/seg_answers_2502.cursor.json": "finished segment",
  "segments/seg_recent_logs_91625.jsonl": "finished segment",
  "segments/seg_recent_logs_91625.body.json": "finished segment"
};
const keptToo = ["segments/seg_answers_2503.jsonl", "segments/seg_answers_2503.cursor.json", "segments/seg_answers_9999.jsonl", "segments/seg_recent_logs_0.jsonl",
  "attachments/a.v2.jsonl", "attachments/seg_answers_2502.jsonl",
  "answers.v58.jsonl", "recent_logs.v10.jsonl", "members_answers_2502.v58.jsonl", "members_answers_2600.v3.jsonl"];

test("planRestore restores the manifest's files and unfinished segments, and finds the leftovers unused", () => {
  const listing = [...live, ...Object.keys(leftovers), ...keptToo].map((rel) => at(rel)).concat({ path: "classes/abc/answers.v1.jsonl", size: 1 });
  const plan = planRestore(listing, new Map([[DS, manifest()]]));
  assert.deepEqual(plan.refused, []);
  assert.deepEqual(plan.restore.map((o) => o.path).sort(), [...live, ...keptToo].map((r) => `${DS}/${r}`).concat("classes/abc/answers.v1.jsonl").sort());
  assert.deepEqual(Object.fromEntries(plan.unused.map((o) => [o.path.slice(DS.length + 1), o.reason])), leftovers);
});

for (const order of [[true, false], [false, true]]) {
  test(`an incomplete entry for a run keeps its segment, whichever order its entries are in (${order})`, () => {
    const m = manifest();
    m.downloads = [...m.downloads.filter((d) => d.run_id !== 2502), ...order.map((complete) => ({ type: "answers", run_id: 2502, complete }))];
    const plan = planRestore([...live.map((r) => at(r)), at("segments/seg_answers_2502.jsonl")], new Map([[DS, m]]));
    assert.deepEqual(plan.unused, []);
  });
}

test("a re-pulled class's recent-logs segment with its cursor is restored and kept while its entry stays complete", () => {
  const segment = ["segments/seg_recent_logs_91625.jsonl", "segments/seg_recent_logs_91625.cursor.json"];
  const plan = planRestore([...live, ...segment].map((r) => at(r)), new Map([[DS, manifest()]]));
  assert.deepEqual(plan.unused, []);
  assert.deepEqual(plan.restore.map((o) => o.path).filter((p) => p.includes("/segments/")), segment.map((r) => `${DS}/${r}`));
});

for (const [why, value, listing] of [
  ["names a missing store file", manifest(), live.filter((r) => r !== "recent_logs.v9.jsonl")],
  ["names a missing membership file", manifest(), live.filter((r) => r !== "members_answers_2502.v57.jsonl")],
  ["names a missing download file", manifest(), live.filter((r) => r !== "report_2415.csv")],
  ["names a missing attachment", manifest(), live.filter((r) => r !== "extra_attachment.v1.jsonl")],
  ["names a missing materialized file", manifest(), live.filter((r) => r !== "extra_view.v1.jsonl")],
  ["has a store entry with no file", manifest({ stores: { answers: {} } }), live],
  ["does not parse", new SyntaxError("Unexpected token"), live],
  ["is a newer version", manifest({ version: 2 }), live],
  ["has no membership", manifest({ membership: undefined }), live],
  ["is not an object", [], live]
]) {
  test(`a dataset whose manifest ${why} is restored whole`, () => {
    const all = [...listing, "answers.v56.jsonl", "x.tmp", "segments/seg_answers_2502.jsonl"].map((r) => at(r));
    const plan = planRestore(all, new Map([[DS, value]]));
    assert.equal(plan.refused.length, 1);
    assert.deepEqual(plan.unused, []);
    assert.equal(plan.restore.length, all.length);
  });
}

test("files outside a dataset folder are never unused", () => {
  const listing = [{ path: "classes/abc/x.tmp", size: 1 }, { path: "cc-data/learn.concord.org/other/answers.v1.jsonl", size: 1 }];
  const plan = planRestore(listing, new Map());
  assert.deepEqual(plan.unused, []);
  assert.equal(plan.restore.length, 2);
});
