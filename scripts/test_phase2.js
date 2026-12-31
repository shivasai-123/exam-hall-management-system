/**
 * Phase 2 Automation & Academic Workflow test suite:
 * - Unit tests for utils/academicHelpers.js (grading, date/time normalization, XLSX templates)
 * - Integration tests for sample templates, bulk exam & result imports with auto-grading,
 *   audience-scoped notice board CRUD + RBAC, Duty Order PDF, and Invigilator Swap workflow
 *   with double-booking conflict protection.
 */
const http = require('http');
const assert = require('assert');
const xlsx = require('xlsx');
const app = require('../app');
const db = require('../database/db');
const {
    calculateGrade,
    normalizeSpreadsheetDate,
    normalizeSpreadsheetTime,
    buildSampleTemplateBuffer
} = require('../utils/academicHelpers');

function makeClient(baseUrl) {
    let cookie = '';
    return async function req(method, urlPath, body = null, isForm = false) {
        const headers = {};
        if (cookie) headers.Cookie = cookie;
        let payload;
        if (body !== null) {
            if (isForm) {
                payload = body;
            } else {
                headers['Content-Type'] = 'application/json';
                payload = JSON.stringify(body);
            }
        }
        const res = await fetch(baseUrl + urlPath, { method, headers, body: payload, redirect: 'manual' });
        const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
        if (setCookie.length) cookie = setCookie.map((c) => c.split(';')[0]).join('; ');
        const ct = res.headers.get('content-type') || '';
        let data;
        if (ct.includes('application/json')) data = await res.json();
        else if (ct.includes('application/pdf') || ct.includes('spreadsheetml')) data = Buffer.from(await res.arrayBuffer());
        else data = await res.text();
        return { status: res.status, headers: res.headers, data };
    };
}

function makeWorkbookBlob(sheetName, rows) {
    const wb = xlsx.utils.book_new();
    const ws = xlsx.utils.json_to_sheet(rows);
    xlsx.utils.book_append_sheet(wb, ws, sheetName);
    const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
    return new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

function runUnitTests() {
    assert.strictEqual(calculateGrade(95), 'O');
    assert.strictEqual(calculateGrade(80), 'A+');
    assert.strictEqual(calculateGrade(74), 'A');
    assert.strictEqual(calculateGrade(62), 'B+');
    assert.strictEqual(calculateGrade(50), 'B');
    assert.strictEqual(calculateGrade(41), 'C');
    assert.strictEqual(calculateGrade(32), 'F');

    assert.strictEqual(normalizeSpreadsheetDate('10/02/2027'), '2027-02-10');
    assert.match(normalizeSpreadsheetDate(46428), /^\d{4}-\d{2}-\d{2}$/);
    assert.strictEqual(normalizeSpreadsheetTime(0.4166667), '10:00');
    assert.strictEqual(normalizeSpreadsheetTime('9:05'), '09:05');

    for (const type of ['students', 'exams', 'results']) {
        const tpl = buildSampleTemplateBuffer(type);
        assert.ok(tpl && tpl.buffer.length > 100, `Template ${type} must generate valid buffer`);
    }
    assert.strictEqual(buildSampleTemplateBuffer('unknown'), null);
    console.log('Phase 2 unit tests PASSED (auto-grading, date/time normalization, XLSX templates).');
}

async function runIntegrationTests() {
    await new Promise((r) => setTimeout(r, 300));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const admin = makeClient(baseUrl);
    const student = makeClient(baseUrl);
    const invig1 = makeClient(baseUrl);

    const tag = `P2_${Date.now()}`;
    const created = { exams: [], halls: [], students: [], invigs: [], notices: [] };

    try {
        const adminLogin = await admin('POST', '/api/auth/login', {
            role: 'admin', username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'admin'
        });
        assert.strictEqual(adminLogin.status, 200, 'Admin login must succeed');

        // 1. Sample Excel templates
        for (const t of ['students', 'exams', 'results']) {
            const tplRes = await admin('GET', `/api/templates/${t}`);
            assert.strictEqual(tplRes.status, 200, `Template ${t} failed`);
            assert.ok(Buffer.isBuffer(tplRes.data) && tplRes.data.length > 100);
        }

        // 2. Bulk import exams (2 valid + 1 overlapping conflict)
        const examBlob = makeWorkbookBlob('Exams', [
            { 'Subject Code': `${tag}_E1`, 'Subject Name': 'Algorithms', 'Exam Date': '2027-03-10', 'Start Time': '10:00', 'End Time': '12:00', 'Target Departments': 'CSE' },
            { 'Subject Code': `${tag}_E2`, 'Subject Name': 'Signals', 'Exam Date': '2027-03-10', 'Start Time': '10:00', 'End Time': '12:00', 'Target Departments': 'ECE' },
            { 'Subject Code': `${tag}_E3`, 'Subject Name': 'CSE Conflict', 'Exam Date': '2027-03-10', 'Start Time': '11:00', 'End Time': '13:00', 'Target Departments': 'CSE' }
        ]);
        const examForm = new FormData();
        examForm.append('excel', examBlob, 'exams.xlsx');
        const impExams = await admin('POST', '/api/exams/bulk-import', examForm, true);
        assert.strictEqual(impExams.status, 200, JSON.stringify(impExams.data));
        assert.strictEqual(impExams.data.imported_count, 2, 'Should import 2 non-conflicting exams');
        assert.strictEqual(impExams.data.skipped_count, 1, 'Should skip the 1 conflicting exam');

        const allExams = await admin('GET', '/api/exams');
        const e1 = allExams.data.find((e) => e.subject_code === `${tag}_E1`);
        const e2 = allExams.data.find((e) => e.subject_code === `${tag}_E2`);
        created.exams.push(e1.id, e2.id);

        // 3. Create students (1 CSE, 1 ECE), halls (2), and invigilators (3)
        const s1 = await admin('POST', '/api/students', { roll_no: `${tag}_S1`, name: 'Student CSE', department: 'CSE', email: '' });
        const s2 = await admin('POST', '/api/students', { roll_no: `${tag}_S2`, name: 'Student ECE', department: 'ECE', email: '' });
        assert.strictEqual(s1.status, 201);
        assert.strictEqual(s2.status, 201);
        created.students.push(s1.data.id, s2.data.id);

        const h1 = await admin('POST', '/api/halls', { hall_name: `${tag}_H1`, capacity: 5 });
        const h2 = await admin('POST', '/api/halls', { hall_name: `${tag}_H2`, capacity: 5 });
        assert.strictEqual(h1.status, 201);
        assert.strictEqual(h2.status, 201);
        created.halls.push(h1.data.id, h2.data.id);

        const i1 = await admin('POST', '/api/invigilators', { username: `${tag}_I1`, name: 'Invig One', department: 'CSE', email: '' });
        const i2 = await admin('POST', '/api/invigilators', { username: `${tag}_I2`, name: 'Invig Two', department: 'ECE', email: '' });
        const i3 = await admin('POST', '/api/invigilators', { username: `${tag}_I3`, name: 'Invig Three', department: 'EEE', email: '' });
        created.invigs.push(i1.data.id, i2.data.id, i3.data.id);

        // 4. Bulk import results with auto-grade
        const resBlob = makeWorkbookBlob('Results', [
            { 'Roll No': `${tag}_S1`, 'Subject Code': `${tag}_E1`, Marks: 92, Grade: '', Remarks: 'Excellent' },
            { 'Roll No': `${tag}_S2`, 'Subject Code': `${tag}_E2`, Marks: 64, Grade: '', Remarks: '' }
        ]);
        const resForm = new FormData();
        resForm.append('excel', resBlob, 'results.xlsx');
        const impResults = await admin('POST', '/api/results/bulk-import', resForm, true);
        assert.strictEqual(impResults.status, 200, JSON.stringify(impResults.data));
        assert.strictEqual(impResults.data.imported_count, 2);

        // Student logs in & verifies auto-graded result + notices RBAC
        await student('POST', '/api/auth/login', { role: 'student', username: `${tag}_S1`, password: `${tag}_S1` });
        const stResults = await student('GET', '/api/results');
        assert.strictEqual(stResults.data.length, 1);
        assert.strictEqual(stResults.data[0].grade, 'O', '92 marks must auto-grade to O');
        assert.strictEqual((await student('GET', '/api/templates/students')).status, 403, 'Students cannot download admin templates');

        // 5. Notices CRUD & Audience RBAC
        const nSt = await admin('POST', '/api/notices', { title: `${tag} Student Urgent`, message: 'Bring calculator', audience: 'student', priority: 'Urgent' });
        const nInv = await admin('POST', '/api/notices', { title: `${tag} Staff Only`, message: 'Arrive early', audience: 'invigilator', priority: 'Important' });
        assert.strictEqual(nSt.status, 201);
        assert.strictEqual(nInv.status, 201);
        created.notices.push(nSt.data.id, nInv.data.id);

        const stNotices = await student('GET', '/api/notices');
        assert.ok(stNotices.data.some((n) => n.id === nSt.data.id), 'Student sees student notice');
        assert.ok(!stNotices.data.some((n) => n.id === nInv.data.id), 'Student must NOT see invigilator-only notice');
        assert.strictEqual((await student('POST', '/api/notices', { title: 'x', message: 'y' })).status, 403);

        // 6. Duty Order PDF + Swap Request + Conflict Protection
        const genE1 = await admin('POST', '/api/generate-seating', { exam_id: e1.id, mode: 'sequential', hall_ids: [h1.data.id] });
        const genE2 = await admin('POST', '/api/generate-seating', { exam_id: e2.id, mode: 'sequential', hall_ids: [h2.data.id] });
        assert.strictEqual(genE1.status, 200);
        assert.strictEqual(genE2.status, 200);

        const [a1Rows, a2Rows] = await Promise.all([
            admin('GET', `/api/assignments?exam_id=${e1.id}`),
            admin('GET', `/api/assignments?exam_id=${e2.id}`)
        ]);
        const assignE1 = a1Rows.data[0];
        const assignE2 = a2Rows.data[0];
        assert.ok(assignE1 && assignE2, 'Both exams must have saved assignments');
        assert.notStrictEqual(assignE1.invigilator_id, assignE2.invigilator_id, 'Overlapping exams must have distinct invigilators');

        // Pick an assignment held by one of our newly created test invigilators so we know their password
        const testInvigMeta = [
            { id: i1.data.id, username: `${tag}_I1` },
            { id: i2.data.id, username: `${tag}_I2` },
            { id: i3.data.id, username: `${tag}_I3` }
        ];
        const requesterAssign = created.invigs.includes(assignE1.invigilator_id) ? assignE1 : assignE2;
        const busyAssign = requesterAssign.id === assignE1.id ? assignE2 : assignE1;
        const requesterMeta = testInvigMeta.find((m) => m.id === requesterAssign.invigilator_id);
        const freePeer = testInvigMeta.find((m) => m.id !== assignE1.invigilator_id && m.id !== assignE2.invigilator_id);
        assert.ok(requesterMeta && freePeer, 'Must have a test requester and an unassigned test peer');

        // Requester invigilator logs in
        const iLogin = await invig1('POST', '/api/auth/login', { role: 'invigilator', username: requesterMeta.username, password: 'invigilator123' });
        assert.strictEqual(iLogin.status, 200);

        const invNotices = await invig1('GET', '/api/notices');
        assert.ok(invNotices.data.some((n) => n.id === nInv.data.id), 'Invigilator sees invigilator notice');
        assert.ok(!invNotices.data.some((n) => n.id === nSt.data.id), 'Invigilator must NOT see student-only notice');

        const dutyPdf = await invig1('GET', '/api/export-duty-order');
        assert.strictEqual(dutyPdf.status, 200);
        assert.ok(dutyPdf.data.toString('utf8', 0, 4) === '%PDF', 'Duty order must be valid PDF');

        const myAssigns = await invig1('GET', '/api/assignments');
        assert.ok(myAssigns.data.some((a) => a.id === requesterAssign.id));

        // Requester asks for swap suggesting freePeer
        const swapReq = await invig1('POST', '/api/duty-swaps', {
            assignment_id: requesterAssign.id,
            suggested_invigilator_id: freePeer.id,
            reason: 'Medical appointment'
        });
        assert.strictEqual(swapReq.status, 201);
        const swapId = swapReq.data.id;

        // Duplicate pending swap rejected
        const dupSwap = await invig1('POST', '/api/duty-swaps', {
            assignment_id: requesterAssign.id,
            reason: 'Duplicate'
        });
        assert.strictEqual(dupSwap.status, 409);

        // Admin loads candidates -> busyAssign.invigilator_id must be BUSY, freePeer must be AVAILABLE
        const candRes = await admin('GET', `/api/duty-swaps/${swapId}/candidates`);
        assert.strictEqual(candRes.status, 200);
        const candBusy = candRes.data.candidates.find((c) => c.id === busyAssign.invigilator_id);
        const candFree = candRes.data.candidates.find((c) => c.id === freePeer.id);
        assert.strictEqual(candBusy.busy, true, 'Overlapping invigilator must be marked busy');
        assert.strictEqual(candFree.busy, false, 'Unassigned peer must be available');

        // Approving with busy invigilator must fail with 409
        const badApprove = await admin('POST', `/api/duty-swaps/${swapId}/resolve`, {
            action: 'approve', replacement_invigilator_id: busyAssign.invigilator_id
        });
        assert.strictEqual(badApprove.status, 409, 'Double-booking busy invigilator on swap must return 409');

        // Approving with freePeer succeeds & updates assignment
        const goodApprove = await admin('POST', `/api/duty-swaps/${swapId}/resolve`, {
            action: 'approve', replacement_invigilator_id: freePeer.id, admin_note: 'Approved'
        });
        assert.strictEqual(goodApprove.status, 200);

        const updatedAssign = await db.getAsync('SELECT invigilator_id FROM assignments WHERE id = ?', [requesterAssign.id]);
        assert.strictEqual(updatedAssign.invigilator_id, freePeer.id, 'Assignment must now belong to freePeer');

        console.log('Phase 2 integration tests PASSED (templates, bulk exams & auto-grade results, notices RBAC, Duty Order PDF, swap workflow & conflict check).');
    } finally {
        for (const id of created.notices) await db.runAsync('DELETE FROM notices WHERE id = ?', [id]).catch(() => {});
        for (const id of created.exams) {
            await db.runAsync('DELETE FROM duty_swaps WHERE assignment_id IN (SELECT id FROM assignments WHERE exam_id = ?)', [id]).catch(() => {});
            await db.runAsync('DELETE FROM seating WHERE exam_id = ?', [id]).catch(() => {});
            await db.runAsync('DELETE FROM assignments WHERE exam_id = ?', [id]).catch(() => {});
            await db.runAsync('DELETE FROM results WHERE exam_id = ?', [id]).catch(() => {});
            await db.runAsync('DELETE FROM exams WHERE id = ?', [id]).catch(() => {});
        }
        for (const id of created.halls) {
            await db.runAsync('DELETE FROM seating WHERE hall_id = ?', [id]).catch(() => {});
            await db.runAsync('DELETE FROM assignments WHERE hall_id = ?', [id]).catch(() => {});
            await db.runAsync('DELETE FROM halls WHERE id = ?', [id]).catch(() => {});
        }
        for (const id of created.students) {
            await db.runAsync('DELETE FROM results WHERE student_id = ?', [id]).catch(() => {});
            await db.runAsync('DELETE FROM students WHERE id = ?', [id]).catch(() => {});
        }
        for (const id of created.invigs) {
            await db.runAsync('DELETE FROM duty_swaps WHERE requester_id = ?', [id]).catch(() => {});
            await db.runAsync('DELETE FROM assignments WHERE invigilator_id = ?', [id]).catch(() => {});
            await db.runAsync("DELETE FROM users WHERE id = ? AND role = 'invigilator'", [id]).catch(() => {});
        }
        await new Promise((resolve) => server.close(resolve));
        db.close();
    }
}

(async () => {
    runUnitTests();
    await runIntegrationTests();
    console.log('ALL PHASE 2 TESTS PASSED!');
})().catch((err) => {
    console.error('PHASE 2 TEST FAILED:', err);
    db.close();
    process.exit(1);
});
