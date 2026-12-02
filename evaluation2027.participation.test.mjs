import test from "node:test";
import assert from "node:assert/strict";

import {
    createMyBookParticipationClient
} from "./evaluation2027.participation.mjs";

const scope = {
    institutionId: "test-institution",
    academicYearId: "test-year",
    gradeId: "test-grade"
};

const input = {
    evaluationToken: "test-token",
    studentId: "test-student",
    processId: "PV1",
    scope
};

const validGrade = {
    periodCode: "PV1",
    score: 4,
    maxScore: 5,
    completedActivities: 8,
    totalActivities: 10,
    earnedTrophies: 6,
    maxTrophies: 10,
    progressPercent: 76
};

function fixture(options = {}) {
    const calls = [];

    const client = createMyBookParticipationClient({
        baseUrl: "https://mybook.example.com",

        async fetchImpl(url, request) {
            calls.push({
                url,
                request
            });

            if (options.networkError) {
                throw new Error("Network error");
            }

            const status = options.status ?? 200;

            return {
                status,
                ok: status === 200,
                async json() {
                    return {
                        ok: true,
                        status: "READY",
                        academicYear: 2027,
                        tizappStudentId: "test-student",
                        periodCode: "PV1",
                        snapshotAt:
                            "2027-03-20T12:00:00.000Z",
                        scope,
                        grade: validGrade,
                        ...options.payload
                    };
                }
            };
        }
    });

    return { client, calls };
}

test("Retrieve and verify My Book grade", async () => {
    const { client, calls } = fixture();

    const result = await client.getParticipation(input);

    assert.equal(result.status, "READY");
    assert.equal(result.grade.score, 4);

    assert.equal(
        calls[0].url,
        "https://mybook.example.com/book/staff/evaluation/participation"
    );

    assert.deepEqual(
        JSON.parse(calls[0].request.body),
        {
            evaluationToken: "test-token",
            tizappStudentId: "test-student",
            periodCode: "PV1",
            scope
        }
    );

    assert.equal(
        calls[0].request.redirect,
        "error"
    );
});

test("Unsynchronized student remains ungraded", async () => {
    const { client } = fixture({
        payload: {
            status: "NOT_SYNCED",
            grade: null
        }
    });

    const result = await client.getParticipation(input);

    assert.equal(result.status, "NOT_SYNCED");
    assert.equal(result.grade, null);
});

test("Missing content remains ungraded", async () => {
    const { client } = fixture({
        payload: {
            status: "NO_CONTENT",
            grade: null
        }
    });

    const result = await client.getParticipation(input);

    assert.equal(result.status, "NO_CONTENT");
    assert.equal(result.grade, null);
});

test("PV4 does not consult My Book", async () => {
    const { client, calls } = fixture();

    const result = await client.getParticipation({
        ...input,
        processId: "PV4"
    });

    assert.equal(result.status, "NOT_APPLICABLE");
    assert.equal(result.grade, null);
    assert.equal(calls.length, 0);
});

test("Reject unauthorized request", async () => {
    const { client } = fixture({
        status: 403
    });

    await assert.rejects(
        client.getParticipation(input),
        { status: 403 }
    );
});

test("Handle unavailable My Book backend", async () => {
    const { client } = fixture({
        status: 503
    });

    await assert.rejects(
        client.getParticipation(input),
        { status: 503 }
    );
});

test("Reject another student", async () => {
    const { client } = fixture({
        payload: {
            tizappStudentId: "other-student"
        }
    });

    await assert.rejects(
        client.getParticipation(input),
        { status: 502 }
    );
});

test("Reject another classroom", async () => {
    const { client } = fixture({
        payload: {
            scope: {
                ...scope,
                gradeId: "other-grade"
            }
        }
    });

    await assert.rejects(
        client.getParticipation(input),
        { status: 502 }
    );
});

test("Reject wrong academic year", async () => {
    const { client } = fixture({
        payload: {
            academicYear: 2026
        }
    });

    await assert.rejects(
        client.getParticipation(input),
        { status: 502 }
    );
});

test("Reject wrong evaluation period", async () => {
    const { client } = fixture({
        payload: {
            periodCode: "PV2"
        }
    });

    await assert.rejects(
        client.getParticipation(input),
        { status: 502 }
    );
});

test("Reject inconsistent grade", async () => {
    const { client } = fixture({
        payload: {
            grade: {
                ...validGrade,
                score: 5
            }
        }
    });

    await assert.rejects(
        client.getParticipation(input),
        { status: 502 }
    );
});

test("Reject invalid trophy counts", async () => {
    const { client } = fixture({
        payload: {
            grade: {
                ...validGrade,
                earnedTrophies: 11
            }
        }
    });

    await assert.rejects(
        client.getParticipation(input),
        { status: 502 }
    );
});

test("Handle network error without assigning grade", async () => {
    const { client } = fixture({
        networkError: true
    });

    await assert.rejects(
        client.getParticipation(input),
        { status: 503 }
    );
});

test("Reject missing credentials", async () => {
    const { client, calls } = fixture();

    await assert.rejects(
        client.getParticipation({
            ...input,
            evaluationToken: ""
        }),
        { status: 403 }
    );

    assert.equal(calls.length, 0);
});

test("Reject legacy progress credential for participation", async () => {
    const { client, calls } = fixture();

    await assert.rejects(
        client.getParticipation({
            ...input,
            evaluationToken: undefined,
            progressToken: "legacy-progress-token"
        }),
        { status: 403 }
    );

    assert.equal(calls.length, 0);
});
