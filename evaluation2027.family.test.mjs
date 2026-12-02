import test from "node:test";
import assert from "node:assert/strict";

import {
    createEvaluationHttpService
} from "./evaluation2027.http.mjs";

const scope = {
    institutionId: "test-institution",
    academicYearId: "test-year",
    gradeId: "test-grade"
};

function fixture(options = {}) {

    const calls = [];

    const report = {
        schemaVersion: 1,
        studentId: "family-student",
        academicYear: 2027,
        processId: "PV1",
        rubricVersion: "test-rubric",
        overallScore: 4.5,
        observations: "Test",
        internalStaffId: "must-not-be-returned",
        ...options.report
    };

    const service = createEvaluationHttpService({

        pool: options.noPool ? null : {
            async query(sql, params) {

                calls.push({
                    type: "sql",
                    sql,
                    params
                });

                return {
                    rows: options.empty ? [] : [{
                        process_id: "PV1",
                        published_report: report,
                        published_at: "2027-03-31T12:00:00Z"
                    }]
                };
            }
        },

        async callCore(operation, body) {

            calls.push({
                type: "core",
                operation,
                body
            });

            return {
                status: options.denied ? 403 : 200,

                payload: {
                    studentId: "family-student",
                    academicYear: 2027,
                    scope,
                    ...options.context
                }
            };
        },

        async getParticipation() {
            throw new Error("Unexpected My Book request");
        }
    });

    const run = (overrides = {}) =>
        service.handle("family/reports", {
            launchToken: "family-token",
            ...overrides
        });

    return { run, calls };
}

test("Return only published family reports", async () => {

    const f = fixture();

    const result = await f.run({
        studentId: "another-student",
        scope: {
            institutionId: "another-institution"
        }
    });

    assert.equal(result.status, 200);
    assert.equal(result.payload.studentId, "family-student");
    assert.equal(result.payload.reports.length, 4);

    assert.deepEqual(
        result.payload.reports.map(item => item.status),
        [
            "PUBLISHED",
            "NOT_PUBLISHED",
            "NOT_PUBLISHED",
            "NOT_PUBLISHED"
        ]
    );

    const report = result.payload.reports[0].report;

    assert.equal(report.overallScore, 4.5);
    assert.equal(report.internalStaffId, undefined);

    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[0].operation, "family-scope");

    assert.deepEqual(f.calls[0].body, {
        launchToken: "family-token"
    });

    const sql = f.calls[1];

    assert.deepEqual(sql.params, [
        "test-institution",
        "test-year",
        "test-grade",
        "family-student"
    ]);

    assert.match(sql.sql, /status = 'PUBLISHED'/);
    assert.match(sql.sql, /student_id = \$4/);
    assert.match(sql.sql, /academic_year = 2027/);
});

test("Reject missing family credential", async () => {

    const f = fixture();

    const result = await f.run({
        launchToken: undefined,
        evaluationToken: "staff-token"
    });

    assert.equal(result.status, 403);
    assert.equal(f.calls.length, 0);
});

test("Reject denied or expired family credential", async () => {

    const f = fixture({ denied: true });

    assert.equal((await f.run()).status, 403);
    assert.equal(f.calls.length, 1);
});

test("Reject invalid academic year", async () => {

    const f = fixture({
        context: { academicYear: 2026 }
    });

    assert.equal((await f.run()).status, 403);
    assert.equal(f.calls.length, 1);
});

test("Reject invalid family scope", async () => {

    const f = fixture({
        context: {
            scope: { institutionId: "test" }
        }
    });

    assert.equal((await f.run()).status, 403);
    assert.equal(f.calls.length, 1);
});

test("Return pending states when no reports exist", async () => {

    const f = fixture({ empty: true });

    const result = await f.run();

    assert.equal(result.status, 200);

    assert.ok(result.payload.reports.every(
        item =>
            item.status === "NOT_PUBLISHED" &&
            item.report === null
    ));
});

test("Reject inconsistent published student identity", async () => {

    const f = fixture({
        report: {
            studentId: "different-student"
        }
    });

    assert.equal((await f.run()).status, 502);
});

test("Fail safely without PostgreSQL", async () => {

    const f = fixture({ noPool: true });

    assert.equal((await f.run()).status, 503);
    assert.equal(f.calls.length, 1);
});
