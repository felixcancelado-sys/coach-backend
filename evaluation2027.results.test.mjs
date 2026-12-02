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

const students = ["a", "b", "c", "d"].map(id => ({
    id,
    firstName: "Test",
    lastName: id
}));

function fixture(options = {}) {

    const calls = [];

    const service = createEvaluationHttpService({

        pool: {
            async query(sql, params) {
                calls.push({ type: "sql", sql, params });

                return {
                    rows: [
                        {
                            student_id: "a",
                            status: "PUBLISHED",
                            overall_score: "4.5",
                            version: 3
                        },
                        {
                            student_id: "b",
                            status: "FINALIZED",
                            overall_score: "3.8",
                            version: 2
                        },
                        {
                            student_id: "c",
                            status: "DRAFT",
                            overall_score: null,
                            version: 1
                        }
                    ]
                };
            }
        },

        async callCore(operation, body) {
            calls.push({ type: "core", operation, body });

            return {
                status: options.denied ? 403 : 200,
                payload: {
                    classroom: {
                        ...scope,
                        academicYear: { year: 2027 },
                        grade: {
                            code: options.gradeCode ?? "TRA"
                        },
                        ...options.classroom
                    },

                    students: options.students ?? students,

                    staff: {
                        id: "test-teacher",
                        role: "teacher"
                    }
                }
            };
        },

        async getParticipation() {
            calls.push({ type: "mybook" });
            throw new Error("Unexpected My Book request");
        }
    });

    const run = (overrides = {}) =>
        service.handle("results", {
            evaluationToken: "test-token",
            processId: "PV1",
            scope,
            ...overrides
        });

    return { run, calls };
}

test("Return results and classroom summary", async () => {
    const f = fixture();

    const result = await f.run();

    assert.equal(result.status, 200);

    assert.deepEqual(
        result.payload.students.map(row => [
            row.status,
            row.score
        ]),
        [
            ["PUBLISHED", 4.5],
            ["FINALIZED", 3.8],
            ["DRAFT", null],
            ["NOT_STARTED", null]
        ]
    );

    assert.deepEqual(result.payload.summary, {
        total: 4,
        notStarted: 1,
        drafts: 1,
        finalized: 1,
        published: 1
    });

    assert.equal(
        f.calls.filter(c => c.type === "core").length,
        1
    );

    assert.equal(
        f.calls.filter(c => c.type === "sql").length,
        1
    );

    assert.ok(
        !f.calls.some(c => c.type === "mybook")
    );
});

test("Query only authorized student IDs and scope", async () => {
    const f = fixture();

    await f.run();

    const sql = f.calls.find(c => c.type === "sql");

    assert.deepEqual(sql.params, [
        scope.institutionId,
        scope.academicYearId,
        scope.gradeId,
        ["a", "b", "c", "d"],
        "PV1"
    ]);

    assert.match(sql.sql, /institution_id = \$1/);
    assert.match(sql.sql, /academic_year_id = \$2/);
    assert.match(sql.sql, /grade_id = \$3/);
    assert.match(sql.sql, /student_id = ANY/);
    assert.match(sql.sql, /process_id = \$5/);
});

test("Reject unauthorized evaluator", async () => {
    const f = fixture({ denied: true });

    assert.equal((await f.run()).status, 403);

    assert.ok(
        !f.calls.some(c => c.type === "sql")
    );
});

test("Reject unauthorized classroom", async () => {
    const f = fixture({
        classroom: {
            institutionId: "another-institution"
        }
    });

    assert.equal((await f.run()).status, 403);

    assert.ok(
        !f.calls.some(c => c.type === "sql")
    );
});

test("Reject grade without configured rubric", async () => {
    const f = fixture({ gradeCode: "JAR" });

    assert.equal((await f.run()).status, 403);

    assert.ok(
        !f.calls.some(c => c.type === "sql")
    );
});

test("Reject invalid period", async () => {
    const f = fixture();

    assert.equal(
        (await f.run({ processId: "PV5" })).status,
        400
    );

    assert.equal(f.calls.length, 0);
});

test("Empty classroom does not query PostgreSQL", async () => {
    const f = fixture({ students: [] });

    const result = await f.run();

    assert.equal(result.status, 200);
    assert.equal(result.payload.summary.total, 0);

    assert.ok(
        !f.calls.some(c => c.type === "sql")
    );
});
