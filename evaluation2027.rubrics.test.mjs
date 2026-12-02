import test from "node:test";
import assert from "node:assert/strict";

import {
    EVALUATION_RUBRICS,
    getEvaluationRubric
} from "./evaluation2027.rubrics.mjs";

for (const pv of ["PV1", "PV2", "PV3", "PV4"]) {
    test(pv + ": exact rubric structure", () => {
        const rubric = EVALUATION_RUBRICS[pv];

        const expectedAreas = pv === "PV4"
            ? ["T", "E"]
            : ["M", "T", "E"];

        const expectedIds = expectedAreas.flatMap(
            area => [1, 2, 3].map(n => area + n)
        );

        assert.deepEqual(
            rubric.items.map(item => item.id),
            expectedIds
        );

        assert.deepEqual(
            getEvaluationRubric(pv).itemIds,
            expectedIds
        );

        assert.ok(rubric.version);

        assert.ok(rubric.items.every(
            item =>
                item.label.length > 0 &&
                item.area === item.id[0]
        ));
    });
}

test("Total of 33 original items", () => {
    const total = Object.values(EVALUATION_RUBRICS)
        .reduce((sum, rubric) => sum + rubric.items.length, 0);

    assert.equal(total, 33);
});

test("Reject unknown evaluation processes", () => {
    for (const pv of ["PV5", "", "__proto__", "constructor"]) {
        assert.equal(getEvaluationRubric(pv), null);
    }
});
