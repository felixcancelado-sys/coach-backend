import test from "node:test";
import assert from "node:assert/strict";

import {
    createEvaluationDraftService
} from "./evaluation2027.persistence.mjs";

const scope = {
    institutionId: "test-institution",
    academicYearId: "test-year",
    gradeId: "test-grade"
};

const input = {
    evaluationToken: "mock-token",
    scope,
    studentId: "test-student",
    processId: "PV1",
    expectedVersion: 0,
    scores: { M1: 4 },
    observations: "Test"
};

function fixture(options = {}) {
    const calls = [];

    const payload = {
        classroom: {
            ...scope,
            academicYear: { year: 2027 }
        },
        students: [
            { id: "test-student" }
        ],
        staff: {
            id: "authenticated-teacher",
            role: "teacher"
        },
        ...options.payload
    };

    const service = createEvaluationDraftService({
        pool: {
            async query(sql, params) {
                calls.push({ sql, params });

                return {
                    rows: options.rows ?? [{ version: 1 }]
                };
            }
        },
        callCore: async () => ({
            status: options.status ?? 200,
            payload
        }),
        getRubric: () => ({
            version: "test-rubric",
            itemIds: ["M1", "T1", "E1"]
        })
    });

    return { service, calls };
}

test("Read authorized evaluation", async () => {
    const { service, calls } = fixture();

    await service.readDraft(input);

    assert.equal(calls.length, 1);
    assert.match(calls[0].sql, /SELECT/);
});

test("Reject missing token", async () => {
    const { service, calls } = fixture();

    await assert.rejects(
        service.saveDraft({
            ...input,
            evaluationToken: ""
        }),
        { status: 403 }
    );

    assert.equal(calls.length, 0);
});

test("Reject unauthorized classroom", async () => {
    const { service, calls } = fixture({ status: 403 });

    await assert.rejects(
        service.saveDraft(input),
        { status: 403 }
    );

    assert.equal(calls.length, 0);
});

test("Reject unauthorized student", async () => {
    const { service, calls } = fixture();

    await assert.rejects(
        service.saveDraft({
            ...input,
            studentId: "other-student"
        }),
        { status: 403 }
    );

    assert.equal(calls.length, 0);
});

test("Reject wrong academic year", async () => {
    const { service, calls } = fixture({
        payload: {
            classroom: {
                ...scope,
                academicYear: { year: 2026 }
            }
        }
    });

    await assert.rejects(
        service.saveDraft(input),
        { status: 403 }
    );

    assert.equal(calls.length, 0);
});

test("Reject family role", async () => {
    const { service, calls } = fixture({
        payload: {
            staff: {
                id: "guardian",
                role: "student"
            }
        }
    });

    await assert.rejects(
        service.saveDraft(input),
        { status: 403 }
    );

    assert.equal(calls.length, 0);
});

test("Use authenticated evaluator identity", async () => {
    const { service, calls } = fixture();

    await service.saveDraft({
        ...input,
        staffId: "forged-staff"
    });

    assert.equal(
        calls[0].params[8],
        "authenticated-teacher"
    );

    assert.match(calls[0].sql, /ON CONFLICT/);
});

test("Reject unknown rubric item", async () => {
    const { service, calls } = fixture();

    await assert.rejects(
        service.saveDraft({
            ...input,
            scores: { INVALID: 5 }
        }),
        { status: 400 }
    );

    assert.equal(calls.length, 0);
});

test("Reject invalid score", async () => {
    const { service, calls } = fixture();

    await assert.rejects(
        service.saveDraft({
            ...input,
            scores: { M1: 6 }
        }),
        { status: 400 }
    );

    assert.equal(calls.length, 0);
});

test("Update checks version and draft status", async () => {
    const { service, calls } = fixture({
        rows: [{ version: 3 }]
    });

    const result = await service.saveDraft({
        ...input,
        expectedVersion: 2
    });

    assert.equal(result.version, 3);
    assert.equal(calls[0].params[9], 2);
    assert.match(calls[0].sql, /AND version = \$10/);
    assert.match(calls[0].sql, /status = 'DRAFT'/);
});

test("Reject concurrent overwrite", async () => {
    const { service } = fixture({ rows: [] });

    await assert.rejects(
        service.saveDraft({
            ...input,
            expectedVersion: 1
        }),
        { status: 409 }
    );
});

test("Reject duplicate creation", async () => {
    const { service } = fixture({ rows: [] });

    await assert.rejects(
        service.saveDraft(input),
        { status: 409 }
    );
});

test("Reject legacy progress credential for evaluation", async () => {
    const { service, calls } = fixture();

    await assert.rejects(
        service.saveDraft({
            ...input,
            evaluationToken: undefined,
            progressToken: "legacy-progress-token"
        }),
        { status: 403 }
    );

    assert.equal(calls.length, 0);
});

test("Send evaluation credential to institutional authorization", async () => {
    let authorizationCalls = 0;

    const service = createEvaluationDraftService({
        pool: {
            async query() {
                return { rows: [] };
            }
        },

        async callCore(operation, body) {
            authorizationCalls++;

            assert.equal(operation, "scope");
            assert.equal(
                body.evaluationToken,
                input.evaluationToken
            );
            assert.equal(body.progressToken, undefined);
            assert.deepEqual(body.scope, scope);

            return {
                status: 200,
                payload: {
                    classroom: {
                        ...scope,
                        academicYear: { year: 2027 }
                    },
                    students: [{ id: "test-student" }],
                    staff: {
                        id: "authenticated-teacher",
                        role: "teacher"
                    }
                }
            };
        },

        getRubric: () => ({
            version: "test-rubric",
            itemIds: ["M1", "T1", "E1"]
        })
    });

    assert.equal(await service.readDraft(input), null);
    assert.equal(authorizationCalls, 1);
});
