import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";

import {
    createEvaluationHttpService,
    readEvaluationRequest
} from "./evaluation2027.http.mjs";

const scope = {
    institutionId: "test-institution",
    academicYearId: "test-year",
    gradeId: "test-grade"
};

const input = {
    evaluationToken: "test-token",
    studentId: "test-student",
    processId: "PV1",
    scope,
    expectedVersion: 0,
    scores: { M1: 4 },
    observations: ""
};

function fixture(options = {}) {
    const calls = [];

    const service = createEvaluationHttpService({
        pool: {
            async query(sql, params) {
                calls.push({
                    type: "database",
                    sql,
                    params
                });

                return {
                    rows: options.rows ?? []
                };
            }
        },

        async callCore(operation, body) {
            calls.push({
                type: "core",
                operation,
                body
            });

            if (options.denied) {
                return {
                    status: 403,
                    payload: { ok: false }
                };
            }

            if (operation === "session") {
                return {
                    status: 200,
                    payload: {
                        evaluationToken: "test-token"
                    }
                };
            }

            return {
                status: 200,
                payload: {
                    classroom: {
                        ...scope,
                        academicYear: { year: 2027 },
                        grade: {
                            code: options.gradeCode ?? "TRA"
                        }
                    },
                    students: [{ id: "test-student" }],
                    staff: {
                        id: "test-teacher",
                        role: "teacher"
                    }
                }
            };
        },

        async getParticipation(body) {
            calls.push({
                type: "mybook",
                body
            });

            return {
                status: "NOT_SYNCED",
                grade: null
            };
        }
    });

    return { service, calls };
}

test("Evaluation session", async () => {
    const { service } = fixture();

    const result = await service.handle(
        "session",
        { launchToken: "test-launch" }
    );

    assert.equal(result.status, 200);
    assert.equal(
        result.payload.evaluationToken,
        "test-token"
    );
});

test("Authorized classroom discovery", async () => {
    const { service, calls } = fixture();

    const result = await service.handle(
        "classrooms",
        input
    );

    assert.equal(result.status, 200);
    assert.equal(calls[0].operation, "scope");
    assert.equal(calls[0].body.scope, undefined);
});

test("Authorized Transition students", async () => {
    const { service } = fixture();

    const result = await service.handle(
        "students",
        input
    );

    assert.equal(result.status, 200);
    assert.equal(result.payload.students.length, 1);
});

test("Reject unconfigured grade", async () => {
    const { service, calls } = fixture({
        gradeCode: "JAR"
    });

    const result = await service.handle(
        "draft/save",
        input
    );

    assert.equal(result.status, 403);

    assert.ok(
        !calls.some(c => c.type === "database")
    );
});

test("Read authorized draft", async () => {
    const { service, calls } = fixture();

    const result = await service.handle(
        "draft/read",
        input
    );

    assert.equal(result.status, 200);
    assert.equal(result.payload.evaluation, null);
    assert.equal(calls[1].type, "database");
});

test("Save authorized draft", async () => {
    const { service, calls } = fixture({
        rows: [{ version: 1 }]
    });

    const result = await service.handle(
        "draft/save",
        input
    );

    assert.equal(result.status, 200);
    assert.equal(
        result.payload.evaluation.version,
        1
    );
    assert.match(
        calls[1].sql,
        /INSERT INTO evaluations_2027/
    );
});

test("Reject missing evaluation credential", async () => {
    const { service, calls } = fixture();

    const result = await service.handle(
        "draft/save",
        {
            ...input,
            evaluationToken: undefined,
            progressToken: "test-progress"
        }
    );

    assert.equal(result.status, 403);
    assert.equal(calls.length, 0);
});

test("Reject denied institutional access", async () => {
    const { service, calls } = fixture({
        denied: true
    });

    const result = await service.handle(
        "draft/read",
        input
    );

    assert.equal(result.status, 403);

    assert.ok(
        !calls.some(c => c.type === "database")
    );
});

test("Participation requires student authorization", async () => {
    const { service, calls } = fixture();

    const result = await service.handle(
        "participation",
        {
            ...input,
            studentId: "other-student"
        }
    );

    assert.equal(result.status, 403);

    assert.ok(
        !calls.some(c => c.type === "mybook")
    );
});

test("Participation without synchronization", async () => {
    const { service } = fixture();

    const result = await service.handle(
        "participation",
        input
    );

    assert.equal(result.status, 200);
    assert.equal(
        result.payload.participation.grade,
        null
    );
});

test("Reject invalid JSON", async () => {
    await assert.rejects(
        readEvaluationRequest(
            Readable.from(["invalid-json"])
        ),
        { status: 400 }
    );
});

test("Reject oversized request", async () => {
    await assert.rejects(
        readEvaluationRequest(
            Readable.from(["x".repeat(65537)])
        ),
        { status: 413 }
    );
});
