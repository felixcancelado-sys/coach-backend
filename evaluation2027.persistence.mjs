import {
    calculateAreaAverage,
    calculateOverallPreview
} from "./evaluation2027.mjs";

import { randomUUID } from "node:crypto";

export class EvaluationError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const fail = (status, message) => {
    throw new EvaluationError(status, message);
};

const validId = value =>
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 200;

const columns = `
    id,
    student_id,
    institution_id,
    academic_year_id,
    grade_id,
    academic_year,
    process_id,
    rubric_version,
    scores,
    observations,
    my_book_participation,
    overall_score,
    status,
    created_by_staff_id,
    updated_by_staff_id,
    version,
    created_at,
    updated_at,
    finalized_at,
    finalized_by_staff_id,
    published_at,
    published_by_staff_id,
    published_report
`;

export function createEvaluationDraftService({
    pool,
    callCore,
    getRubric,
    getParticipation
}) {
    async function authorize(input) {
        if (!pool) {
            fail(503, "Persistencia no disponible.");
        }

        if (!validId(input?.studentId)) {
            fail(400, "Estudiante requerido.");
        }

        if (
            typeof input?.evaluationToken !== "string" ||
            !input.evaluationToken
        ) {
            fail(403, "Credencial requerida.");
        }

        if (
            !["PV1", "PV2", "PV3", "PV4"]
                .includes(input.processId)
        ) {
            fail(400, "Proceso invalido.");
        }

        const scope = input.scope;

        if (
            !scope ||
            !["institutionId", "academicYearId", "gradeId"]
                .every(key => validId(scope[key]))
        ) {
            fail(400, "Salon requerido.");
        }

        const result = await callCore("scope", {
            evaluationToken: input.evaluationToken,
            scope: {
                institutionId: scope.institutionId,
                academicYearId: scope.academicYearId,
                gradeId: scope.gradeId
            }
        });

        if (result?.status !== 200) {
            if ([401, 403].includes(result?.status)) {
                fail(403, "Acceso denegado.");
            }

            fail(503, "Autorizacion no disponible.");
        }

        const {
            classroom,
            students,
            staff
        } = result.payload ?? {};

        if (
            !classroom ||
            classroom.institutionId !== scope.institutionId ||
            classroom.academicYearId !== scope.academicYearId ||
            classroom.gradeId !== scope.gradeId ||
            classroom.academicYear?.year !== 2027 ||
            !validId(staff?.id) ||
            !["teacher", "manager", "big_admin"]
                .includes(staff?.role) ||
            !Array.isArray(students)
        ) {
            fail(403, "Contexto institucional invalido.");
        }

        const student = students.find(
            item => item?.id === input.studentId
        );

        if (!student) {
            fail(403, "Estudiante no autorizado.");
        }

        return {
            student,
            classroom,
            staff
        };
    }

    function key(input) {
        return [
            input.scope.institutionId,
            input.scope.academicYearId,
            input.scope.gradeId,
            input.studentId,
            input.processId
        ];
    }

    async function readDraft(input) {
        await authorize(input);

        const result = await pool.query(`
            SELECT ${columns}
            FROM evaluations_2027
            WHERE institution_id = $1
              AND academic_year_id = $2
              AND grade_id = $3
              AND student_id = $4
              AND process_id = $5
            LIMIT 1
        `, key(input));

        return result.rows[0] ?? null;
    }

    async function saveDraft(input) {
        const context = await authorize(input);

        if (
            !Number.isSafeInteger(input.expectedVersion) ||
            input.expectedVersion < 0
        ) {
            fail(400, "Version requerida.");
        }

        const rubric = getRubric(
            input.processId,
            context.classroom
        );

        if (
            !validId(rubric?.version) ||
            !Array.isArray(rubric?.itemIds) ||
            !rubric.itemIds.length
        ) {
            fail(503, "Rubrica no disponible.");
        }

        const scores = input.scores;

        if (
            !scores ||
            typeof scores !== "object" ||
            Array.isArray(scores)
        ) {
            fail(400, "Calificaciones invalidas.");
        }

        const allowed = new Set(rubric.itemIds);
        const validated = Object.create(null);

        for (const [id, value] of Object.entries(scores)) {
            if (
                !allowed.has(id) ||
                !Number.isInteger(value) ||
                value < 1 ||
                value > 5
            ) {
                fail(400, "Item o calificacion invalida.");
            }

            validated[id] = value;
        }

        if (
            typeof input.observations !== "string" ||
            input.observations.length > 10000
        ) {
            fail(400, "Observaciones invalidas.");
        }

        const params = [
            ...key(input),
            rubric.version,
            JSON.stringify(validated),
            input.observations,
            context.staff.id
        ];

        let result;

        if (input.expectedVersion === 0) {
            result = await pool.query(`
                INSERT INTO evaluations_2027 (
                    institution_id,
                    academic_year_id,
                    grade_id,
                    student_id,
                    process_id,
                    rubric_version,
                    scores,
                    observations,
                    created_by_staff_id,
                    updated_by_staff_id,
                    id
                )
                VALUES (
                    $1,$2,$3,$4,$5,$6,
                    $7::jsonb,$8,$9,$9,$10
                )
                ON CONFLICT (
                    institution_id,
                    academic_year_id,
                    grade_id,
                    student_id,
                    process_id
                )
                DO NOTHING
                RETURNING ${columns}
            `, [...params, randomUUID()]);
        } else {
            result = await pool.query(`
                UPDATE evaluations_2027
                SET scores = $7::jsonb,
                    observations = $8,
                    updated_by_staff_id = $9,
                    updated_at = NOW(),
                    version = version + 1,
                    overall_score = NULL,
                    my_book_participation = NULL
                WHERE institution_id = $1
                  AND academic_year_id = $2
                  AND grade_id = $3
                  AND student_id = $4
                  AND process_id = $5
                  AND rubric_version = $6
                  AND version = $10
                  AND status = 'DRAFT'
                RETURNING ${columns}
            `, [...params, input.expectedVersion]);
        }

        if (!result.rows.length) {
            fail(
                409,
                "Evaluacion modificada o bloqueada. Recargar."
            );
        }

        return result.rows[0];
    }

    function completeAreas(row, rubric) {

        if (
            !rubric ||
            row.rubric_version !== rubric.version ||
            !Array.isArray(rubric.itemIds)
        ) {
            fail(409, "Version de rubrica incompatible.");
        }

        const scores = row.scores;

        if (
            !scores ||
            typeof scores !== "object" ||
            Array.isArray(scores) ||
            Object.keys(scores).length !== rubric.itemIds.length ||
            !rubric.itemIds.every(id =>
                Object.hasOwn(scores, id) &&
                Number.isInteger(scores[id]) &&
                scores[id] >= 1 &&
                scores[id] <= 5
            )
        ) {
            fail(409, "Complete todos los items de la rubrica.");
        }

        const areas = {};

        for (const area of ["M", "T", "E"]) {
            const ids = rubric.itemIds.filter(
                id => id.startsWith(area)
            );

            if (ids.length) {
                areas[area] = calculateAreaAverage(
                    ids.map(id => scores[id])
                );
            }
        }

        return areas;
    }

    async function loadForTransition(input, requiredStatus) {

        const context = await authorize(input);

        if (
            !Number.isSafeInteger(input.expectedVersion) ||
            input.expectedVersion < 1
        ) {
            fail(400, "Version requerida.");
        }

        const result = await pool.query(`
            SELECT ${columns}
            FROM evaluations_2027
            WHERE institution_id = $1
              AND academic_year_id = $2
              AND grade_id = $3
              AND student_id = $4
              AND process_id = $5
            LIMIT 1
        `, key(input));

        const row = result.rows[0];

        if (!row) {
            fail(404, "Evaluacion no encontrada.");
        }

        if (
            row.status !== requiredStatus ||
            row.version !== input.expectedVersion
        ) {
            fail(409, "Evaluacion modificada o bloqueada.");
        }

        const rubric = getRubric(
            input.processId,
            context.classroom
        );

        const areas = completeAreas(row, rubric);

        return { context, row, areas };
    }

    function calculateFinalScore(processId, areas, participation) {

        let myBook = null;

        if (processId !== "PV4") {
            if (
                participation?.status !== "READY" ||
                typeof participation.grade?.score !== "number" ||
                !Number.isFinite(participation.grade.score) ||
                participation.grade.score < 1 ||
                participation.grade.score > 5
            ) {
                fail(409, "Participacion My Book pendiente.");
            }

            myBook = participation.grade.score;
        }

        const score = calculateOverallPreview(
            processId,
            { ...areas, myBook }
        );

        if (
            typeof score !== "number" ||
            !Number.isFinite(score) ||
            score < 1 ||
            score > 5
        ) {
            fail(409, "Calificacion final invalida.");
        }

        return score;
    }

    async function finalizeEvaluation(input) {

        const {
            context,
            row,
            areas
        } = await loadForTransition(input, "DRAFT");

        let participation = null;

        if (input.processId !== "PV4") {

            if (typeof getParticipation !== "function") {
                fail(503, "Participacion My Book no disponible.");
            }

            participation = await getParticipation(input);
        }

        const score = calculateFinalScore(
            input.processId,
            areas,
            participation
        );

        const result = await pool.query(`
            UPDATE evaluations_2027
            SET status = 'FINALIZED',
                overall_score = $7,
                my_book_participation = $8::jsonb,
                finalized_at = NOW(),
                finalized_by_staff_id = $9,
                updated_by_staff_id = $9,
                updated_at = NOW(),
                version = version + 1
            WHERE institution_id = $1
              AND academic_year_id = $2
              AND grade_id = $3
              AND student_id = $4
              AND process_id = $5
              AND version = $6
              AND rubric_version = $10
              AND status = 'DRAFT'
            RETURNING ${columns}
        `, [
            ...key(input),
            input.expectedVersion,
            score,
            JSON.stringify(participation),
            context.staff.id,
            row.rubric_version
        ]);

        if (!result.rows.length) {
            fail(409, "Evaluacion modificada. Recargar.");
        }

        return result.rows[0];
    }

    async function publishEvaluation(input) {

        const {
            context,
            row,
            areas
        } = await loadForTransition(input, "FINALIZED");

        const score = calculateFinalScore(
            input.processId,
            areas,
            row.my_book_participation
        );

        if (
            row.overall_score === null ||
            Number(row.overall_score) !== score ||
            !row.finalized_at
        ) {
            fail(409, "Evaluacion finalizada inconsistente.");
        }

        // Use the finalized snapshot.
        // Never request a new My Book grade here.
        const report = {
            schemaVersion: 1,
            studentId: row.student_id,
            academicYear: 2027,
            processId: row.process_id,
            rubricVersion: row.rubric_version,
            scores: row.scores,
            areaScores: areas,
            overallScore: score,
            observations: row.observations,
            myBookParticipation: row.my_book_participation,
            finalizedAt: row.finalized_at
        };

        const result = await pool.query(`
            UPDATE evaluations_2027
            SET status = 'PUBLISHED',
                published_report = $7::jsonb,
                published_at = NOW(),
                published_by_staff_id = $8,
                updated_by_staff_id = $8,
                updated_at = NOW(),
                version = version + 1
            WHERE institution_id = $1
              AND academic_year_id = $2
              AND grade_id = $3
              AND student_id = $4
              AND process_id = $5
              AND version = $6
              AND rubric_version = $9
              AND status = 'FINALIZED'
            RETURNING ${columns}
        `, [
            ...key(input),
            input.expectedVersion,
            JSON.stringify(report),
            context.staff.id,
            row.rubric_version
        ]);

        if (!result.rows.length) {
            fail(409, "Evaluacion modificada. Recargar.");
        }

        return result.rows[0];
    }

    return {
        readDraft,
        saveDraft,
        finalizeEvaluation,
        publishEvaluation
    };
}
