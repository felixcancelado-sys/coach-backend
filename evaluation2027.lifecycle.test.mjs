import test from "node:test";
import assert from "node:assert/strict";

import {
    createEvaluationHttpService
} from "./evaluation2027.http.mjs";

import {
    EVALUATION_RUBRICS
} from "./evaluation2027.rubrics.mjs";

const scope = {
    institutionId: "test-institution",
    academicYearId: "test-year",
    gradeId: "test-grade"
};

function fixture(options = {}) {

    const processId = options.processId ?? "PV1";
    const rubric = EVALUATION_RUBRICS[processId];

    const participation = {
        status: "READY",
        grade: { score: 4 }
    };

    const row = {
        student_id: "test-student",
        process_id: processId,
        rubric_version: rubric.version,
        scores: Object.fromEntries(
            rubric.items.map(item => [item.id, 4])
        ),
        observations: "Test",
        status: "DRAFT",
        version: 1,
        overall_score: null,
        my_book_participation: null,
        ...options.row
    };

    const calls = [];

    const service = createEvaluationHttpService({

        pool: {
            async query(sql, params) {
                calls.push({ type: "sql", sql, params });

                if (sql.includes("SELECT")) {
                    return { rows: [row] };
                }

                return {
                    rows: options.conflict
                        ? []
                        : [{ version: 2 }]
                };
            }
        },

        async callCore(operation, body) {
            calls.push({ type: "core" });

            return {
                status: options.denied ? 403 : 200,
                payload: {
                    classroom: {
                        ...scope,
                        academicYear: { year: 2027 },
                        grade: { code: "TRA" }
                    },
                    students: [{ id: "test-student" }],
                    staff: {
                        id: "test-teacher",
                        role: "teacher"
                    }
                }
            };
        },

        async getParticipation() {
            calls.push({ type: "mybook" });
            return options.participation ?? participation;
        }
    });

    const input = {
        scope,
        evaluationToken: "test-token",
        studentId: "test-student",
        processId,
        expectedVersion: 1
    };

    const run = (route, overrides = {}) =>
        service.handle(route, { ...input, ...overrides });

    const updates = () => calls.filter(
        c => c.type === "sql" && c.sql.includes("UPDATE")
    );

    return { run, calls, updates };
}

test("Finalize complete PV1 evaluation", async () => {
    const f = fixture();

    const result = await f.run("finalize");

    assert.equal(result.status, 200);
    assert.equal(f.updates().length, 1);
    assert.equal(f.updates()[0].params[6], 4);

    assert.equal(
        f.updates()[0].params[8],
        "test-teacher"
    );

    assert.equal(
        f.calls.filter(c => c.type === "mybook").length,
        1
    );

    assert.match(
        f.updates()[0].sql,
        /status = 'DRAFT'/
    );
});

test("Reject incomplete rubric", async () => {
    const f = fixture({
        row: { scores: { M1: 4 } }
    });

    assert.equal(
        (await f.run("finalize")).status,
        409
    );

    assert.equal(f.updates().length, 0);
    assert.ok(!f.calls.some(c => c.type === "mybook"));
});

test("Reject pending My Book participation", async () => {
    const f = fixture({
        participation: {
            status: "NOT_SYNCED",
            grade: null
        }
    });

    assert.equal(
        (await f.run("finalize")).status,
        409
    );

    assert.equal(f.updates().length, 0);
});

test("Finalize PV4 without My Book", async () => {
    const f = fixture({
        processId: "PV4",
        row: {
            scores: {
                T1: 3, T2: 3, T3: 3,
                E1: 5, E2: 5, E3: 5
            }
        }
    });

    assert.equal(
        (await f.run("finalize")).status,
        200
    );

    assert.equal(f.updates()[0].params[6], 4.2);
    assert.ok(!f.calls.some(c => c.type === "mybook"));
});

test("Reject unauthorized finalization", async () => {
    const f = fixture({ denied: true });

    assert.equal(
        (await f.run("finalize")).status,
        403
    );

    assert.ok(!f.calls.some(c => c.type === "sql"));
});

test("Reject concurrent finalization", async () => {
    const f = fixture({ conflict: true });

    assert.equal(
        (await f.run("finalize")).status,
        409
    );

    assert.match(
        f.updates()[0].sql,
        /AND version = \$6/
    );
});

test("Reject publication of draft", async () => {
    const f = fixture();

    assert.equal(
        (await f.run("publish")).status,
        409
    );

    assert.equal(f.updates().length, 0);
});

test("Publish finalized snapshot without My Book request", async () => {
    const f = fixture({
        row: {
            status: "FINALIZED",
            overall_score: "4.0",
            finalized_at: "2027-03-20T12:00:00Z",
            my_book_participation: {
                status: "READY",
                grade: { score: 4 }
            }
        }
    });

    const result = await f.run("publish");

    assert.equal(result.status, 200);
    assert.ok(!f.calls.some(c => c.type === "mybook"));

    const update = f.updates()[0];
    const report = JSON.parse(update.params[6]);

    assert.equal(report.overallScore, 4);
    assert.equal(report.studentId, "test-student");
    assert.equal(report.areaScores.M, 4);
    assert.equal(report.myBookParticipation.grade.score, 4);

    assert.match(update.sql, /status = 'FINALIZED'/);
});

test("Reject already published evaluation", async () => {
    const f = fixture({
        row: { status: "PUBLISHED" }
    });

    assert.equal(
        (await f.run("publish")).status,
        409
    );

    assert.equal(f.updates().length, 0);
});

test("Reject outdated rubric", async () => {
    const f = fixture({
        row: { rubric_version: "old-version" }
    });

    assert.equal(
        (await f.run("finalize")).status,
        409
    );

    assert.equal(f.updates().length, 0);
});
