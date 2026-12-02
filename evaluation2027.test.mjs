import test from "node:test";
import assert from "node:assert/strict";

import {
    calculateParticipation,
    calculateAreaAverage,
    calculateOverallPreview,
    initEvaluations2027Table
} from "./evaluation2027.mjs";

test("My Book: maximum participation", () => {
    assert.equal(
        calculateParticipation({
            completedActivities: 10,
            totalActivities: 10,
            earnedTrophies: 10
        }).score,
        5
    );
});

test("My Book: no completed activities", () => {
    assert.equal(
        calculateParticipation({
            completedActivities: 0,
            totalActivities: 10,
            earnedTrophies: 0
        }).score,
        1
    );
});

test("My Book: original 80/20 formula", () => {
    assert.equal(
        calculateParticipation({
            completedActivities: 8,
            totalActivities: 10,
            earnedTrophies: 6
        }).score,
        4
    );
});

test("My Book: no published content", () => {
    assert.equal(
        calculateParticipation({
            completedActivities: 0,
            totalActivities: 0,
            earnedTrophies: 0
        }),
        null
    );
});

test("My Book: reject inconsistent trophies", () => {
    assert.throws(() =>
        calculateParticipation({
            completedActivities: 3,
            totalActivities: 10,
            earnedTrophies: 9
        })
    );
});

test("Area average", () => {
    assert.equal(
        calculateAreaAverage([3, 4, 5]),
        4
    );
});

test("PV1-PV3: original average", () => {
    for (const pv of ["PV1", "PV2", "PV3"]) {
        assert.equal(
            calculateOverallPreview(pv, {
                M: 3,
                T: 4,
                E: 5,
                myBook: 4
            }),
            4
        );
    }
});

test("PV4: 40% T and 60% E", () => {
    assert.equal(
        calculateOverallPreview("PV4", {
            M: 1,
            T: 3,
            E: 5,
            myBook: 1
        }),
        4.2
    );
});

test("PV4: missing area", () => {
    assert.equal(
        calculateOverallPreview("PV4", {
            T: 4,
            E: null
        }),
        null
    );
});

test("Reject invalid scores", () => {
    assert.throws(() =>
        calculateAreaAverage([4, 6])
    );
});

test("Empty draft has no score", () => {
    assert.equal(
        calculateAreaAverage([]),
        null
    );
});

test("PostgreSQL is mandatory", async () => {
    await assert.rejects(
        initEvaluations2027Table(null)
    );
});
