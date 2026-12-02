import {
    calculateParticipation
} from "./evaluation2027.mjs";

import {
    EvaluationError
} from "./evaluation2027.persistence.mjs";

const fail = (status, message) => {
    throw new EvaluationError(status, message);
};

const scopeKeys = [
    "institutionId",
    "academicYearId",
    "gradeId"
];

const validId = value =>
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 200;

export function createMyBookParticipationClient({
    baseUrl,
    fetchImpl = globalThis.fetch
}) {
    const endpoint = new URL(
        "/book/staff/evaluation/participation",
        baseUrl
    );

    if (
        endpoint.protocol !== "https:" ||
        endpoint.username ||
        endpoint.password
    ) {
        throw new Error("Invalid My Book backend URL");
    }

    async function getParticipation(input) {

        if (
            typeof input?.evaluationToken !== "string" ||
            !input.evaluationToken
        ) {
            fail(403, "Credencial requerida.");
        }

        if (
            !validId(input.studentId) ||
            !input.scope ||
            !scopeKeys.every(
                key => validId(input.scope[key])
            )
        ) {
            fail(400, "Contexto academico requerido.");
        }

        if (input.processId === "PV4") {
            return {
                status: "NOT_APPLICABLE",
                grade: null
            };
        }

        if (
            !["PV1", "PV2", "PV3"]
                .includes(input.processId)
        ) {
            fail(400, "Proceso invalido.");
        }

        const scope = {
            institutionId: input.scope.institutionId,
            academicYearId: input.scope.academicYearId,
            gradeId: input.scope.gradeId
        };

        let response;

        try {
            response = await fetchImpl(endpoint.href, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Cache-Control": "no-store"
                },
                body: JSON.stringify({
                    evaluationToken: input.evaluationToken,
                    tizappStudentId: input.studentId,
                    periodCode: input.processId,
                    scope
                }),
                signal: AbortSignal.timeout(10000),
                redirect: "error"
            });
        } catch {
            fail(503, "My Book no disponible.");
        }

        if ([401, 403].includes(response.status)) {
            fail(403, "Acceso denegado en My Book.");
        }

        if (response.status === 409) {
            fail(409, "Progreso My Book inconsistente.");
        }

        if (!response.ok) {
            fail(503, "No pudimos consultar My Book.");
        }

        const data = await response.json()
            .catch(() => null);

        if (
            data?.ok !== true ||
            data.tizappStudentId !== input.studentId ||
            data.academicYear !== 2027 ||
            data.periodCode !== input.processId ||
            !scopeKeys.every(
                key => data.scope?.[key] === scope[key]
            ) ||
            typeof data.snapshotAt !== "string" ||
            !Number.isFinite(
                Date.parse(data.snapshotAt)
            )
        ) {
            fail(502, "Respuesta My Book invalida.");
        }

        const metadata = {
            tizappStudentId: input.studentId,
            academicYear: 2027,
            scope,
            periodCode: input.processId,
            snapshotAt: data.snapshotAt
        };

        if (
            ["NOT_SYNCED", "NO_CONTENT"]
                .includes(data.status)
        ) {
            if (data.grade !== null) {
                fail(502, "Participacion inconsistente.");
            }

            return {
                ...metadata,
                status: data.status,
                grade: null
            };
        }

        const grade = data.grade;

        if (
            data.status !== "READY" ||
            !grade ||
            grade.periodCode !== input.processId ||
            ![
                grade.completedActivities,
                grade.totalActivities,
                grade.earnedTrophies
            ].every(Number.isSafeInteger)
        ) {
            fail(502, "Calificacion My Book invalida.");
        }

        let calculated;

        try {
            calculated = calculateParticipation({
                completedActivities:
                    grade.completedActivities,
                totalActivities:
                    grade.totalActivities,
                earnedTrophies:
                    grade.earnedTrophies
            });
        } catch {
            fail(502, "Participacion inconsistente.");
        }

        if (
            !calculated ||
            calculated.score !== grade.score ||
            calculated.maxScore !== grade.maxScore ||
            calculated.maxTrophies !== grade.maxTrophies ||
            calculated.progressPercent !==
                grade.progressPercent
        ) {
            fail(502, "Calificacion My Book inconsistente.");
        }

        return {
            ...metadata,
            status: "READY",
            grade: {
                ...calculated,
                periodCode: input.processId
            }
        };
    }

    return { getParticipation };
}
