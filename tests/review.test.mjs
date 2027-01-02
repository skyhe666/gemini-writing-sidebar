import assert from "node:assert/strict";
import test from "node:test";
import { draftText, readReview } from "../review.js";

const request = { id: "11111111-1111-4111-8111-111111111111", targets: [] };
const paragraph = { original: "团队将开展试验，记录结果。", edits: null, notes: [] };

test("imports Gemini's JSON Tree rows and tolerates a stray space in the source anchor", () => {
  const tree = `JSON
Tree
代码
{
  id : "${request.id}"
  edits : [
    0 : {
      before : "开展试验， "
      after : "开展对照试验， "
      reason : "明确试验类型。"
    }
  ]
  notes : [
    0 : "核对对照组。"
    1 : "原文中的 \\"试验\\" 仍然保留。"
  ]
  end : "${request.id}"
}`;
  const result = readReview(tree, request, paragraph);
  assert.deepEqual(result.notes, ["核对对照组。", '原文中的 "试验" 仍然保留。']);
  assert.equal(result.edits.length, 1);
  const [edit] = result.edits;
  assert.equal(edit.before, "开展试验，");
  assert.equal(edit.after, "开展对照试验，");
  assert.equal(draftText({ ...paragraph, edits: [{ ...edit, decision: "accept" }] }),
    "团队将开展对照试验，记录结果。");
});

test("accepts a complete plain text block after an unrelated or incomplete candidate", () => {
  const reply = {
    id: request.id,
    edits: [{ before: "记录结果", after: "记录观测结果", reason: "明确记录内容" }],
    notes: [],
    end: request.id,
  };
  const partial = JSON.stringify({ ...reply, end: null });
  const formatted = "\x60\x60\x60text\nPARAGRAPH_REVIEW\n" + JSON.stringify(reply) + "\n\x60\x60\x60";
  assert.equal(readReview([partial, formatted], request, paragraph).edits[0].after, "记录观测结果");
  assert.equal(readReview(partial, request, paragraph), null);
  assert.equal(readReview(formatted, { ...request, id: "another-request" }, paragraph), null);
});

test("rejects an ambiguous anchor even after trimming", () => {
  const reply = JSON.stringify({
    id: request.id,
    edits: [{ before: "试验 ", after: "对照试验 ", reason: "范围更明确" }],
    notes: [],
    end: request.id,
  });
  assert.throws(() => readReview(reply, request, { ...paragraph, original: "试验包括对照试验。" }), /无法在原文唯一定位/);
});

test("preserves accepted edits during a targeted revision", () => {
  const original = "采集样本，分析结果。";
  const accepted = {
    id: "accepted", start: 0, before: "采集样本", after: "采集有效样本", decision: "accept", comment: "",
  };
  const pending = {
    id: "pending", start: 5, before: "分析结果", after: "汇总结果", decision: "pending", comment: "强调复核",
  };
  const payload = JSON.stringify({
    id: request.id,
    edits: [{ id: pending.id, before: "分析结果 ", after: "复核结果 ", reason: "根据批注调整" }],
    notes: [],
    end: request.id,
  });
  const result = readReview(payload, { ...request, targets: [pending] },
    { original, notes: [], edits: [accepted, pending] });
  assert.deepEqual(result.edits[0], accepted);
  assert.equal(result.edits[1].after, "复核结果");
  assert.equal(result.edits[1].comment, "");
});
