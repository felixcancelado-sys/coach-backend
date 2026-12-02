export const EVALUATION_2027_SCHEMA = `
CREATE TABLE IF NOT EXISTS evaluations_2027 (
    id UUID PRIMARY KEY,

    student_id TEXT NOT NULL,
    institution_id TEXT NOT NULL,
    academic_year_id TEXT NOT NULL,
    grade_id TEXT NOT NULL,

    academic_year INTEGER NOT NULL DEFAULT 2027
        CHECK (academic_year = 2027),

    process_id TEXT NOT NULL
        CHECK (process_id IN ('PV1','PV2','PV3','PV4')),

    rubric_version TEXT NOT NULL,

    scores JSONB NOT NULL DEFAULT '{}'::jsonb,
    observations TEXT NOT NULL DEFAULT '',

    my_book_participation JSONB,
    overall_score NUMERIC(2,1)
        CHECK (overall_score BETWEEN 1 AND 5),

    status TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN (
            'DRAFT',
            'FINALIZED',
            'PUBLISHED'
        )),

    created_by_staff_id TEXT NOT NULL,
    updated_by_staff_id TEXT NOT NULL,

    version INTEGER NOT NULL DEFAULT 1
        CHECK (version >= 1),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finalized_at TIMESTAMPTZ,
    finalized_by_staff_id TEXT,
    published_by_staff_id TEXT,
    published_at TIMESTAMPTZ,

    published_report JSONB,

    UNIQUE (
        institution_id,
        academic_year_id,
        grade_id,
        student_id,
        process_id
    ),

    CHECK (jsonb_typeof(scores) = 'object')
);
`;

export async function initEvaluations2027Table(pool) {
    if (!pool) {
        throw new Error("PostgreSQL is required");
    }

    await pool.query(EVALUATION_2027_SCHEMA);
}

const round1 = value => Math.round(value * 10) / 10;

function validateScore(value) {
    if (value === null || value === undefined) {
        return null;
    }

    if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < 1 ||
        value > 5
    ) {
        throw new Error("Invalid evaluation score");
    }

    return value;
}

export function calculateParticipation({
    completedActivities,
    totalActivities,
    earnedTrophies
}) {
    const counts = [
        completedActivities,
        totalActivities,
        earnedTrophies
    ];

    if (!counts.every(
        value => Number.isInteger(value) && value >= 0
    )) {
        throw new Error("Invalid participation counts");
    }

    if (
        completedActivities > totalActivities ||
        earnedTrophies > completedActivities
    ) {
        throw new Error("Inconsistent participation counts");
    }

    if (totalActivities === 0) {
        return null;
    }

    const completionRatio =
        completedActivities / totalActivities;

    const trophyRatio =
        earnedTrophies / totalActivities;

    const weightedProgress =
        0.8 * completionRatio +
        0.2 * trophyRatio;

    return {
        score: round1(1 + 4 * weightedProgress),
        maxScore: 5,
        completedActivities,
        totalActivities,
        earnedTrophies,
        maxTrophies: totalActivities,
        progressPercent: Math.round(weightedProgress * 100)
    };
}

export function calculateAreaAverage(scores) {
    if (!Array.isArray(scores)) {
        throw new Error("Invalid area scores");
    }

    const values = scores
        .map(validateScore)
        .filter(value => value !== null);

    if (!values.length) {
        return null;
    }

    return round1(
        values.reduce((sum, value) => sum + value, 0) /
        values.length
    );
}

export function calculateOverallPreview(
    processId,
    areas
) {
    if (!["PV1", "PV2", "PV3", "PV4"].includes(processId)) {
        throw new Error("Invalid evaluation process");
    }

    const T = validateScore(areas.T);
    const E = validateScore(areas.E);

    if (processId === "PV4") {
        if (T === null || E === null) {
            return null;
        }

        return round1(T * 0.4 + E * 0.6);
    }

    const M = validateScore(areas.M);
    const myBook = validateScore(areas.myBook);

    return calculateAreaAverage([
        M,
        T,
        E,
        myBook
    ]);
}
