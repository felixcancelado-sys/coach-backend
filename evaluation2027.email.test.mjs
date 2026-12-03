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
    const firstAttempt = new Date();
    const f = fixture([[{ id }], [{ evaluation_id: id, first_attempt_at: firstAttempt }], []]);
    assert.deepEqual(await f.deliver(input), { status: "ACCEPTED" });
    assert.deepEqual(f.calls[0].params, ["institution", "year", "grade", "student", "PV1"]);
    const request = f.calls.find(call => call.operation === "report-email");
    const proof = jwt.verify(request.body.proof, secret, { algorithms: ["HS256"], audience: "tizapp-report-email", issuer: "tizapp-coach-backend" });
    assert.equal(proof.reportId, id);
    assert.equal(proof.firstAttemptAt, Math.floor(firstAttempt.getTime() / 1000));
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


test("Direct report link queries only the authorized published report", async () => {
    const { createEvaluationHttpService } = await import("./evaluation2027.http.mjs");
    const scope = input.scope;
    const studentId = input.studentId;
    const pupil = { id: studentId, name: "Test student", institution: "Test school", grade: "Transition" };
    const calls = [];
    const api = createEvaluationHttpService({
        async callCore(operation, body) {
            assert.equal(operation, "family-scope");
            assert.deepEqual(body, { reportToken: "valid-test-token" });
            return { status: 200, payload: { studentId, academicYear: 2027, scope, pupil,
                emailReport: { reportId: id, processId: "PV1" } } };
        },
        pool: { async query(sql, params) {
            calls.push({ sql, params });
            return { rows: [{ process_id: "PV1", published_at: new Date(), published_report: {
                schemaVersion: 1, studentId, academicYear: 2027, processId: "PV1", overallScore: 3,
                rubricVersion: "test", scores: {}, areaScores: {}, observations: "", myBookParticipation: null,
            } }] };
        } },
    });
    const result = await api.handle("family/reports", { reportToken: "valid-test-token", studentId: "other-student", processId: "PV4" });
    assert.equal(result.status, 200);
    assert.deepEqual(calls[0].params, [scope.institutionId, scope.academicYearId, scope.gradeId, studentId, id, "PV1"]);
    assert.match(calls[0].sql, /id = \$5::uuid AND process_id = \$6/);
    assert.equal(result.payload.reports.filter(row => row.status === "PUBLISHED").length, 1);
    assert.equal(result.payload.emailProcessId, "PV1");
    assert.equal((await api.handle("family/reports", { reportToken: "valid-test-token", launchToken: "other" })).status, 403);
    assert.equal(calls.length, 1);
});

test("Status lookup never sends", async () => {
    const f = fixture([[{ id }], [{ accepted_at: new Date(), state: "ACCEPTED" }]]);
    assert.deepEqual(await f.deliver({ ...input, emailAction: "status" }), { status: "ACCEPTED", resendStatus: null });
    assert.ok(!f.calls.some(call => call.operation));
});
test("Explicit resend has separate stable proof and preserves original acceptance", async () => {
    const started = new Date();
    const f = fixture([[{ id }], [{ resend_sequence: 2, resend_started_at: started, attempt_marker: started.toISOString() }], [{ evaluation_id: id }]]);
    assert.deepEqual(await f.deliver({ ...input, emailAction: "resend" }), { status: "ACCEPTED", resendStatus: "RESENT" });
    const req = f.calls.find(call => call.operation === "report-email");
    const proof = jwt.verify(req.body.proof, secret, { algorithms: ["HS256"], audience: "tizapp-report-email", issuer: "tizapp-coach-backend" });
    assert.equal(proof.purpose, "published-report-resend");
    assert.equal(proof.resendId, 2);
    assert.equal(proof.reportId, id);
    assert.equal(proof.firstAttemptAt, Math.floor(started.getTime() / 1000));
    assert.match(f.calls[1].sql, /accepted_at IS NOT NULL/);
    assert.match(f.calls[1].sql, /INTERVAL '5 minutes'/);
    assert.match(f.calls[1].sql, /resend_state = 'UNCERTAIN'/);
    assert.match(f.calls.at(-1).sql, /resend_last_attempt_at =/);
});
test("Cooldown blocks duplicate resend", async () => {
    const f = fixture([[{ id }], [], [{ accepted_at: new Date(), state: "ACCEPTED", resend_state: "ACCEPTED" }]]);
    assert.deepEqual(await f.deliver({ ...input, emailAction: "resend" }), { status: "ACCEPTED", resendStatus: "RETRY_LATER" });
    assert.ok(!f.calls.some(call => call.operation));
});
test("Expired uncertain resend requires review, not a new delivery", async () => {
    const f = fixture([[{ id }], [], [{ accepted_at: new Date(), state: "ACCEPTED", resend_state: "UNCERTAIN", resend_too_old: true }]]);
    assert.deepEqual(await f.deliver({ ...input, emailAction: "resend" }), { status: "ACCEPTED", resendStatus: "REVIEW_REQUIRED" });
    assert.ok(!f.calls.some(call => call.operation));
});
