import test from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { createReportEmailDelivery } from "./evaluation2027.email.mjs";
const secret = "a".repeat(40);
const input = { studentId: "student", processId: "PV1", evaluationToken: "evaluation-token",
    scope: { institutionId: "institution", academicYearId: "year", gradeId: "grade" } };
const id = "00000000-0000-4000-8000-000000000001";
function fixture(rows, response = { status: 200, payload: { status: "ACCEPTED", providerId: "provider-test" } }) {
    const calls = [];
    const deliver = createReportEmailDelivery({ secret,
        pool: { async query(sql, params) {
            calls.push({ sql, params });
            assert.ok(rows.length, "Unexpected SQL query");
            return { rows: rows.shift() };
        } },
        async callCore(operation, body) {
            calls.push({ operation, body });
            return response;
        },
    });
    return { calls, deliver };
}
test("No email for an unpublished evaluation", async () => {
    const f = fixture([[]]);
    assert.deepEqual(await f.deliver(input), { status: "NOT_PUBLISHED" });
    assert.equal(f.calls.length, 1);
});
test("Published evaluation uses signed proof and stores acceptance", async () => {
    const f = fixture([[{ id }], [{ evaluation_id: id }], []]);
    assert.deepEqual(await f.deliver(input), { status: "ACCEPTED" });
    assert.deepEqual(f.calls[0].params, ["institution", "year", "grade", "student", "PV1"]);
    const request = f.calls.find(call => call.operation === "report-email");
    const proof = jwt.verify(request.body.proof, secret, { algorithms: ["HS256"], audience: "tizapp-report-email", issuer: "tizapp-coach-backend" });
    assert.equal(proof.reportId, id);
    assert.equal(proof.studentId, input.studentId);
    assert.equal(request.body.evaluationToken, input.evaluationToken);
    assert.deepEqual(f.calls.at(-1).params, [id, "provider-test"]);
});
test("Accepted notification never sends again", async () => {
    const f = fixture([[{ id }], [], [{ accepted_at: new Date(), state: "ACCEPTED" }]]);
    assert.deepEqual(await f.deliver(input), { status: "ACCEPTED" });
    assert.ok(!f.calls.some(call => call.operation));
});
test("Expired uncertain attempt needs manual review", async () => {
    const f = fixture([[{ id }], [], [{ accepted_at: null, too_old: true, state: "UNCERTAIN" }]]);
    assert.deepEqual(await f.deliver(input), { status: "REVIEW_REQUIRED" });
    assert.ok(!f.calls.some(call => call.operation));
});
