import {
    EvaluationError,
    createEvaluationDraftService
} from "./evaluation2027.persistence.mjs";

import {
    getEvaluationRubric
} from "./evaluation2027.rubrics.mjs";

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

function validateScope(scope) {
    if (
        !scope ||
        !scopeKeys.every(key => validId(scope[key]))
    ) {
        fail(400, "Salon requerido.");
    }

    return Object.fromEntries(
        scopeKeys.map(key => [key, scope[key]])
    );
}

export async function readEvaluationRequest(req) {
    const chunks = [];
    let size = 0;

    for await (
        const chunk of req.iterator({
            destroyOnReturn: false
        })
    ) {
        const buffer = Buffer.from(chunk);
        size += buffer.length;

        if (size > 65536) {
            fail(413, "Solicitud demasiado grande.");
        }

        chunks.push(buffer);
    }

    let body;

    try {
        body = JSON.parse(
            Buffer.concat(chunks).toString("utf8")
        );
    } catch {
        fail(400, "JSON invalido.");
    }

    if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body)
    ) {
        fail(400, "Solicitud invalida.");
    }

    return body;
}

export function createEvaluationHttpService({
    pool,
    callCore,
    getParticipation,
    notifyPublishedReport
}) {
    const denied = {
        status: 403,
        payload: {
            ok: false,
            error: "Contexto de evaluacion no autorizado."
        }
    };

    async function scopedCore(operation, body) {
        const result = await callCore(operation, body);

        if (
            operation !== "scope" ||
            !body.scope ||
            result?.status !== 200
        ) {
            return result;
        }

        const { classroom, students, staff } =
            result.payload ?? {};

        if (
            !classroom ||
            !scopeKeys.every(
                key => classroom[key] === body.scope[key]
            ) ||
            classroom.academicYear?.year !== 2027 ||
            !validId(staff?.id) ||
            !["teacher", "manager", "big_admin"]
                .includes(staff?.role) ||
            !Array.isArray(students)
        ) {
            return denied;
        }

        // Only the existing Transition rubric
        // is provisionally enabled.
        const gradeCode = String(
            classroom.grade?.code ?? ""
        ).trim().toUpperCase();

        if (gradeCode !== "TRA") {
            return denied;
        }

        return result;
    }

    const drafts = createEvaluationDraftService({
        pool,
        callCore: scopedCore,
        getRubric: getEvaluationRubric,
        getParticipation
    });

    const success = payload => ({
        status: 200,
        payload: { ok: true, ...payload }
    });

    async function sendNotification(input) {
        if (typeof notifyPublishedReport !== "function") {
            return { status: "NOT_CONFIGURED" };
        }
        try { return await notifyPublishedReport(input); }
        catch { return { status: "UNCERTAIN" }; }
    }

    async function handle(route, body) {
        try {
            if (route === "family/reports") {

                const fromEmail = body?.reportToken !== undefined;
                if (fromEmail ? (typeof body.reportToken !== "string" || !body.reportToken || body.reportToken.length > 4096 || body.launchToken !== undefined)
                    : (typeof body?.launchToken !== "string" || !body.launchToken)) {
                    fail(403, "Credencial familiar requerida.");
                }
                const authorization = await callCore("family-scope", fromEmail
                    ? { reportToken: body.reportToken }
                    : { launchToken: body.launchToken });

                if (authorization?.status !== 200) {
                    return authorization;
                }

                const context = authorization.payload;

                if (
                    !validId(context?.studentId) ||
                    context.academicYear !== 2027 ||
                    !context.scope ||
                    !scopeKeys.every(
                        key => validId(context.scope[key])
                    )
                ) {
                    fail(403, "Contexto familiar invalido.");
                }

                if (!pool) {
                    fail(503, "Boletines no disponibles.");
                }

                // Only Core determines the student and scope.
                const scope = context.scope;
                const direct = context.emailReport;
                if (fromEmail && (!direct || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(direct.reportId)) ||
                    !["PV1", "PV2", "PV3", "PV4"].includes(direct.processId) || context.pupil?.id !== context.studentId)) {
                    fail(403, "Contexto de boletin invalido.");
                }
                if (!fromEmail && direct) fail(403, "Contexto de boletin invalido.");

                const result = await pool.query(`
                    SELECT
                        process_id,
                        published_report,
                        published_at
                    FROM evaluations_2027
                    WHERE institution_id = $1
                      AND academic_year_id = $2
                      AND grade_id = $3
                      AND student_id = $4
                      AND academic_year = 2027
                      AND status = 'PUBLISHED'
                      AND published_report IS NOT NULL
                      AND published_at IS NOT NULL
                      ${fromEmail ? "AND id = $5::uuid AND process_id = $6" : ""}
                    ORDER BY process_id
                `, [
                    scope.institutionId,
                    scope.academicYearId,
                    scope.gradeId,
                    context.studentId,
                    ...(fromEmail ? [direct.reportId, direct.processId] : [])
                ]);
                if (fromEmail && (result.rows.length !== 1 || result.rows[0].process_id !== direct.processId)) {
                    fail(404, "Boletin no disponible.");
                }

                const processes = [
                    "PV1", "PV2", "PV3", "PV4"
                ];

                const byProcess = new Map();

                for (const row of result.rows) {

                    const report = row.published_report;

                    if (
                        !processes.includes(row.process_id) ||
                        byProcess.has(row.process_id) ||
                        !report ||
                        report.schemaVersion !== 1 ||
                        report.studentId !== context.studentId ||
                        report.academicYear !== 2027 ||
                        report.processId !== row.process_id ||
                        typeof report.overallScore !== "number" ||
                        !Number.isFinite(report.overallScore) ||
                        report.overallScore < 1 ||
                        report.overallScore > 5 ||
                        !row.published_at
                    ) {
                        fail(502, "Boletin inconsistente.");
                    }

                    byProcess.set(row.process_id, {
                        processId: row.process_id,
                        status: "PUBLISHED",
                        publishedAt: row.published_at,

                        report: {
                            schemaVersion:
                                report.schemaVersion,
                            studentId:
                                report.studentId,
                            academicYear:
                                report.academicYear,
                            processId:
                                report.processId,
                            rubricVersion:
                                report.rubricVersion,
                            scores:
                                report.scores,
                            areaScores:
                                report.areaScores,
                            overallScore:
                                report.overallScore,
                            observations:
                                report.observations,
                            myBookParticipation:
                                report.myBookParticipation,
                            finalizedAt:
                                report.finalizedAt
                        }
                    });
                }

                return success({
                    studentId: context.studentId,
                    academicYear: 2027,
                    ...(fromEmail ? { pupil: context.pupil, emailProcessId: direct.processId } : {}),
                    reports: processes.map(processId =>
                        byProcess.get(processId) ?? {
                            processId,
                            status: "NOT_PUBLISHED",
                            report: null
                        }
                    )
                });
            }

            if (route === "session") {
                if (
                    typeof body?.launchToken !== "string" ||
                    !body.launchToken
                ) {
                    fail(403, "Credencial requerida.");
                }

                return await callCore("session", {
                    launchToken: body.launchToken
                });
            }

            if (
                ![
                    "classrooms",
                    "students",
                    "draft/read",
                    "draft/save",
                    "results",
                    "finalize",
                    "publish",
                    "notify",
                    "participation"
                ].includes(route)
            ) {
                fail(404, "Operacion no disponible.");
            }

            if (
                typeof body?.evaluationToken !== "string" ||
                !body.evaluationToken
            ) {
                fail(403, "Credencial requerida.");
            }

            if (route === "classrooms") {
                return await callCore("scope", {
                    evaluationToken: body.evaluationToken
                });
            }

            const scope = validateScope(body.scope);

            const input = {
                ...body,
                scope
            };

            if (route === "students") {
                return await scopedCore("scope", {
                    evaluationToken: input.evaluationToken,
                    scope
                });
            }

            if (route === "results") {

                if (
                    !["PV1", "PV2", "PV3", "PV4"]
                        .includes(input.processId)
                ) {
                    fail(400, "Proceso invalido.");
                }

                const authorization = await scopedCore(
                    "scope",
                    {
                        evaluationToken: input.evaluationToken,
                        scope
                    }
                );

                if (authorization.status !== 200) {
                    return authorization;
                }

                const students =
                    authorization.payload.students;

                if (!students.every(student =>
                    validId(student?.id) &&
                    typeof student.firstName === "string" &&
                    typeof student.lastName === "string"
                )) {
                    fail(502, "Estudiantes invalidos.");
                }

                if (!pool) {
                    fail(503, "Resultados no disponibles.");
                }

                const ids = [...new Set(
                    students.map(student => student.id)
                )];

                if (ids.length !== students.length) {
                    fail(502, "Estudiantes duplicados.");
                }

                const result = ids.length
                    ? await pool.query(`
                        SELECT
                            student_id,
                            status,
                            overall_score,
                            version,
                            updated_at,
                            finalized_at,
                            published_at
                        FROM evaluations_2027
                        WHERE institution_id = $1
                          AND academic_year_id = $2
                          AND grade_id = $3
                          AND student_id = ANY($4::text[])
                          AND process_id = $5
                    `, [
                        scope.institutionId,
                        scope.academicYearId,
                        scope.gradeId,
                        ids,
                        input.processId
                    ])
                    : { rows: [] };

                const byStudent = new Map(
                    result.rows.map(row => [
                        row.student_id,
                        row
                    ])
                );

                const rows = students.map(student => {

                    const evaluation =
                        byStudent.get(student.id);

                    const status =
                        evaluation?.status ?? "NOT_STARTED";

                    const score =
                        evaluation?.overall_score;

                    return {
                        studentId: student.id,
                        firstName: student.firstName,
                        lastName: student.lastName,
                        status,

                        score:
                            ["FINALIZED", "PUBLISHED"]
                                .includes(status) &&
                            score !== null &&
                            score !== undefined
                                ? Number(score)
                                : null,

                        version: evaluation?.version ?? 0,
                        updatedAt:
                            evaluation?.updated_at ?? null,
                        finalizedAt:
                            evaluation?.finalized_at ?? null,
                        publishedAt:
                            evaluation?.published_at ?? null
                    };
                });

                return success({
                    scope,
                    processId: input.processId,
                    students: rows,

                    summary: {
                        total: rows.length,

                        notStarted: rows.filter(
                            row => row.status === "NOT_STARTED"
                        ).length,

                        drafts: rows.filter(
                            row => row.status === "DRAFT"
                        ).length,

                        finalized: rows.filter(
                            row => row.status === "FINALIZED"
                        ).length,

                        published: rows.filter(
                            row => row.status === "PUBLISHED"
                        ).length
                    }
                });
            }

            if (route === "draft/read") {
                return success({
                    evaluation: await drafts.readDraft(input)
                });
            }

            if (route === "draft/save") {
                return success({
                    evaluation: await drafts.saveDraft(input)
                });
            }

            if (route === "finalize") {
                return success({
                    evaluation:
                        await drafts.finalizeEvaluation(input)
                });
            }

            if (route === "publish") {
                const evaluation = await drafts.publishEvaluation(input);
                // Publication is committed before email is attempted.
                const delivery = await sendNotification({ ...input, qaResend: false });
                return success({ evaluation, delivery });
            }

            if (route === "notify") {
                if (!validId(input.studentId) ||
                    !["PV1", "PV2", "PV3", "PV4"].includes(input.processId)) {
                    fail(400, "Contexto de evaluacion invalido.");
                }
                const auth = await scopedCore("scope", {
                    evaluationToken: input.evaluationToken, scope,
                });
                if (auth.status !== 200) return auth;
                if (!auth.payload.students.some(student => student?.id === input.studentId)) {
                    return denied;
                }
                const qaStudent = auth.payload.students.find(student => student?.id === input.studentId);
                const qaName = [qaStudent?.firstName, qaStudent?.lastName].filter(Boolean).join(" ").trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
                const qaResend = input.processId === "PV1" && qaName === "sofia qa flow";
                return success({ delivery: await sendNotification({ ...input, qaResend }) });
            }

            if (route === "participation") {
                if (
                    !validId(input.studentId) ||
                    !["PV1", "PV2", "PV3", "PV4"]
                        .includes(input.processId)
                ) {
                    fail(400, "Contexto de evaluacion invalido.");
                }

                const authorization = await scopedCore(
                    "scope",
                    {
                        evaluationToken: input.evaluationToken,
                        scope
                    }
                );

                if (authorization.status !== 200) {
                    return authorization;
                }

                if (
                    !authorization.payload.students.some(
                        student => student?.id === input.studentId
                    )
                ) {
                    return denied;
                }

                return success({
                    participation: await getParticipation(input)
                });
            }

            fail(404, "Operacion no disponible.");

        } catch (error) {
            if (error instanceof EvaluationError) {
                return {
                    status: error.status,
                    payload: {
                        ok: false,
                        error: error.message
                    }
                };
            }

            return {
                status: 500,
                payload: {
                    ok: false,
                    error: "Servicio de evaluacion no disponible."
                }
            };
        }
    }

    return { handle };
}
