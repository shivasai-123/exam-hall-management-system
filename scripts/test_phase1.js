/**
 * Phase 1 Core Exam Engine test suite:
 * - Unit tests for utils/seatingAlgorithm.js
 * - Integration tests for eligibility mapping, conflict detection,
 *   multi-mode seating generation, hall/invigilator double-booking prevention,
 *   and the visual seat grid endpoint.
 * Cleans up every record it creates.
 */
const http = require('http');
const assert = require('assert');
const app = require('../app');
const db = require('../database/db');
const {
    isTimeOverlap,
    filterEligibleStudents,
    computeHallDimensions,
    allocateHallSeats
} = require('../utils/seatingAlgorithm');

function makeClient(baseUrl) {
    let cookie = '';
    return async function req(method, urlPath, body = null) {
        const headers = {};
        if (cookie) headers.Cookie = cookie;
        let payload;
        if (body !== null) {
            headers['Content-Type'] = 'application/json';
            payload = JSON.stringify(body);
        }
        const res = await fetch(baseUrl + urlPath, { method, headers, body: payload, redirect: 'manual' });
        const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
        if (setCookie.length) cookie = setCookie.map((c) => c.split(';')[0]).join('; ');
        const ct = res.headers.get('content-type') || '';
        const data = ct.includes('application/json') ? await res.json() : await res.text();
        return { status: res.status, data };
    };
}

function runUnitTests() {
    // Time overlap checks
    assert.strictEqual(isTimeOverlap(
        { exam_date: '2026-05-01', start_time: '09:00', end_time: '11:00' },
        { exam_date: '2026-05-01', start_time: '11:00', end_time: '13:00' }
    ), false, 'Adjacent slots should NOT overlap');

    assert.strictEqual(isTimeOverlap(
        { exam_date: '2026-05-01', start_time: '09:00', end_time: '11:00' },
        { exam_date: '2026-05-01', start_time: '10:30', end_time: '12:00' }
    ), true, 'Overlapping slots MUST overlap');

    // Eligibility filtering
    const sample = [
        { id: 1, roll_no: 'C1', department: 'CSE', year_semester: 'II-II', section: 'A' },
        { id: 2, roll_no: 'E1', department: 'ECE', year_semester: 'II-II', section: 'B' },
        { id: 3, roll_no: 'C2', department: 'CSE', year_semester: 'III-I', section: 'A' }
    ];
    const elig = filterEligibleStudents(sample, { target_departments: 'CSE, ECE', target_year: 'II-II', target_section: '' });
    assert.strictEqual(elig.length, 2, 'Should match CSE & ECE in II-II across sections');

    // Hall dimensions
    assert.deepStrictEqual(computeHallDimensions({ capacity: 12, rows: 3, cols: 4 }), { rows: 3, cols: 4, capacity: 12 });
    const autoDims = computeHallDimensions({ capacity: 30 });
    assert.ok(autoDims.rows * autoDims.cols >= 30, 'Auto grid must fit full capacity');

    // Smart seating modes
    const mixed = [];
    for (let i = 1; i <= 4; i++) {
        mixed.push({ id: i, roll_no: `CSE0${i}`, department: 'CSE', name: `CSE ${i}` });
        mixed.push({ id: i + 4, roll_no: `ECE0${i}`, department: 'ECE', name: `ECE ${i}` });
        mixed.push({ id: i + 8, roll_no: `EEE0${i}`, department: 'EEE', name: `EEE ${i}` });
    }
    const hall = [{ id: 1, hall_name: 'H1', capacity: 12, rows: 3, cols: 4 }];

    const alt = allocateHallSeats(mixed, hall, 'alternate_branch');
    assert.strictEqual(alt.placements.length, 12);
    assert.strictEqual(alt.adjacentConflicts, 0, 'Alternate branch must produce 0 same-branch conflicts on balanced 4/4/4 in 3x4');

    const seq = allocateHallSeats(mixed, hall, 'sequential');
    assert.ok(seq.adjacentConflicts > 0, 'Sequential roll ordering should have same-branch neighbors');

    const zig = allocateHallSeats(mixed.slice(0, 6), [{ id: 1, hall_name: 'H1', capacity: 6, rows: 2, cols: 3 }], 'zigzag');
    assert.strictEqual(zig.placements[3].seat_col, 3, 'Zig-zag row 2 should start from rightmost col');
    assert.strictEqual(zig.placements[5].seat_col, 1, 'Zig-zag row 2 should end at col 1');

    const rnd = allocateHallSeats(mixed, hall, 'random');
    assert.strictEqual(new Set(rnd.placements.map((p) => p.student.id)).size, 12, 'Random must seat every unique student once');

    console.log('Unit tests PASSED (overlap, eligibility, dimensions, alternate_branch=0 conflicts, zigzag, random).');
}

async function runIntegrationTests() {
    await new Promise((r) => setTimeout(r, 300));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const admin = makeClient(baseUrl);
    const anon = makeClient(baseUrl);

    const tag = `P1_${Date.now()}`;
    const created = { exams: [], halls: [], students: [], invigs: [] };

    try {
        const login = await admin('POST', '/api/auth/login', {
            role: 'admin', username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'admin'
        });
        assert.strictEqual(login.status, 200, 'Admin login must succeed for integration tests');

        // Unauth checks on new endpoints
        assert.strictEqual((await anon('GET', '/api/seating/grid?exam_id=1')).status, 401);
        assert.strictEqual((await anon('GET', '/api/exams/1/readiness')).status, 401);

        // 1. Hall grid validation
        const badHall = await admin('POST', '/api/halls', { hall_name: `${tag}_BAD`, capacity: 20, rows: 3, cols: 4 });
        assert.strictEqual(badHall.status, 400, 'rows*cols < capacity must be rejected');

        const h1 = await admin('POST', '/api/halls', { hall_name: `${tag}_H1`, capacity: 8, rows: 2, cols: 4, location: 'Block A' });
        const h2 = await admin('POST', '/api/halls', { hall_name: `${tag}_H2`, capacity: 6, rows: 2, cols: 3, location: 'Block B' });
        assert.strictEqual(h1.status, 201);
        assert.strictEqual(h2.status, 201);
        created.halls.push(h1.data.id, h2.data.id);

        // 2. Create 2 invigilators
        const inv1 = await admin('POST', '/api/invigilators', { username: `${tag}_INV1`, name: 'Prof Alpha', department: 'CSE', email: '' });
        const inv2 = await admin('POST', '/api/invigilators', { username: `${tag}_INV2`, name: 'Prof Beta', department: 'ECE', email: '' });
        assert.strictEqual(inv1.status, 201);
        assert.strictEqual(inv2.status, 201);
        created.invigs.push(inv1.data.id, inv2.data.id);

        // 3. Create students: 4 CSE II-II, 4 ECE II-II, 2 EEE II-II, 2 CSE III-I
        const studentSpecs = [
            ...['1', '2', '3', '4'].map((i) => ({ roll_no: `${tag}_CSE2_${i}`, name: `CSE ${i}`, department: 'CSE', section: 'A', year_semester: 'II-II' })),
            ...['1', '2', '3', '4'].map((i) => ({ roll_no: `${tag}_ECE2_${i}`, name: `ECE ${i}`, department: 'ECE', section: 'A', year_semester: 'II-II' })),
            ...['1', '2'].map((i) => ({ roll_no: `${tag}_EEE2_${i}`, name: `EEE ${i}`, department: 'EEE', section: 'A', year_semester: 'II-II' })),
            ...['1', '2'].map((i) => ({ roll_no: `${tag}_CSE3_${i}`, name: `CSE3 ${i}`, department: 'CSE', section: 'A', year_semester: 'III-I' }))
        ];
        for (const spec of studentSpecs) {
            const res = await admin('POST', '/api/students', spec);
            assert.strictEqual(res.status, 201, `Add student failed: ${JSON.stringify(res.data)}`);
            created.students.push(res.data.id);
        }

        // 4. Exam A: CSE, ECE | II-II on 2027-01-10 10:00-12:00
        const examA = await admin('POST', '/api/exams', {
            subject_code: `${tag}_A`, subject_name: 'Operating Systems', exam_date: '2027-01-10',
            start_time: '10:00', end_time: '12:00', target_departments: 'CSE, ECE', target_year: 'II-II'
        });
        assert.strictEqual(examA.status, 201);
        created.exams.push(examA.data.id);

        // Overlapping cohort + time must be rejected with 409
        const examConflict = await admin('POST', '/api/exams', {
            subject_code: `${tag}_X`, subject_name: 'DBMS Conflict', exam_date: '2027-01-10',
            start_time: '11:00', end_time: '13:00', target_departments: 'CSE', target_year: 'II-II'
        });
        assert.strictEqual(examConflict.status, 409, 'Overlapping exam for CSE II-II must return 409');

        // Different branch (EEE II-II) at same time MUST succeed
        const examC = await admin('POST', '/api/exams', {
            subject_code: `${tag}_C`, subject_name: 'Circuits', exam_date: '2027-01-10',
            start_time: '10:00', end_time: '12:00', target_departments: 'EEE', target_year: 'II-II'
        });
        assert.strictEqual(examC.status, 201, 'Non-overlapping cohort exam should succeed');
        created.exams.push(examC.data.id);

        // 5. Readiness check for Exam A: should count ONLY 8 eligible students (4 CSE + 4 ECE II-II)
        const readyA = await admin('GET', `/api/exams/${examA.data.id}/readiness`);
        assert.strictEqual(readyA.status, 200);
        assert.strictEqual(readyA.data.eligible_count, 8, 'Only CSE & ECE II-II should be eligible');

        // 6. Generate seating for Exam A explicitly in H1 (2x4) using alternate_branch
        const genA = await admin('POST', '/api/generate-seating', {
            exam_id: examA.data.id, mode: 'alternate_branch', hall_ids: [h1.data.id]
        });
        assert.strictEqual(genA.status, 200, JSON.stringify(genA.data));
        assert.strictEqual(genA.data.data.length, 8);
        assert.strictEqual(genA.data.adjacent_conflicts, 0, 'CSE+ECE 4/4 in 2x4 alternate_branch must have 0 conflicts');

        // 7. Readiness check for Exam C: H1 MUST be booked, invigilator 1 busy
        const readyC = await admin('GET', `/api/exams/${examC.data.id}/readiness`);
        assert.strictEqual(readyC.status, 200);
        const h1Info = readyC.data.halls.find((h) => h.id === h1.data.id);
        assert.strictEqual(h1Info.booked, true, 'H1 must be flagged as booked during overlapping Exam C');
        assert.ok(readyC.data.busy_invigilators.length >= 1, 'Exam A invigilator must be flagged busy');

        // Trying to force Exam C into booked H1 must return 409
        const forceBooked = await admin('POST', '/api/generate-seating', {
            exam_id: examC.data.id, mode: 'sequential', hall_ids: [h1.data.id]
        });
        assert.strictEqual(forceBooked.status, 409, 'Booking an occupied hall must return 409');

        // Generating Exam C in H2 must succeed and pick the OTHER invigilator
        const genC = await admin('POST', '/api/generate-seating', {
            exam_id: examC.data.id, mode: 'sequential', hall_ids: [h2.data.id]
        });
        assert.strictEqual(genC.status, 200);
        assert.strictEqual(genC.data.data.length, 2);
        assert.notStrictEqual(
            genC.data.data[0].teacher_name,
            genA.data.data[0].teacher_name,
            'Overlapping exams must not double-book the same invigilator'
        );

        // 8. Visual seat grid endpoint for Exam A
        const gridA = await admin('GET', `/api/seating/grid?exam_id=${examA.data.id}`);
        assert.strictEqual(gridA.status, 200);
        assert.strictEqual(gridA.data.total_seated, 8);
        assert.strictEqual(gridA.data.total_adjacent_conflicts, 0);
        assert.strictEqual(gridA.data.halls[0].rows, 2);
        assert.strictEqual(gridA.data.halls[0].cols, 4);

        // 9. Clear seating endpoint
        const clr = await admin('DELETE', `/api/seating/${examA.data.id}`);
        assert.strictEqual(clr.status, 200);
        const gridAfterClear = await admin('GET', `/api/seating/grid?exam_id=${examA.data.id}`);
        assert.strictEqual(gridAfterClear.data.total_seated, 0);

        console.log('Integration tests PASSED (eligibility, exam/hall/invigilator conflicts, alternate_branch=0, seat grid, clear).');
    } finally {
        for (const id of created.exams) {
            await db.runAsync('DELETE FROM seating WHERE exam_id = ?', [id]).catch((e) => console.error('cleanup seating:', e.message));
            await db.runAsync('DELETE FROM assignments WHERE exam_id = ?', [id]).catch((e) => console.error('cleanup assignments:', e.message));
            await db.runAsync('DELETE FROM results WHERE exam_id = ?', [id]).catch((e) => console.error('cleanup results:', e.message));
            await db.runAsync('DELETE FROM exams WHERE id = ?', [id]).catch((e) => console.error('cleanup exam:', e.message));
        }
        for (const id of created.halls) {
            await db.runAsync('DELETE FROM seating WHERE hall_id = ?', [id]).catch((e) => console.error('cleanup hall seating:', e.message));
            await db.runAsync('DELETE FROM assignments WHERE hall_id = ?', [id]).catch((e) => console.error('cleanup hall assignments:', e.message));
            await db.runAsync('DELETE FROM halls WHERE id = ?', [id]).catch((e) => console.error('cleanup hall:', e.message));
        }
        for (const id of created.students) {
            await db.runAsync('DELETE FROM seating WHERE student_id = ?', [id]).catch((e) => console.error('cleanup student seating:', e.message));
            await db.runAsync('DELETE FROM results WHERE student_id = ?', [id]).catch((e) => console.error('cleanup student results:', e.message));
            await db.runAsync('DELETE FROM queries WHERE student_id = ?', [id]).catch((e) => console.error('cleanup student queries:', e.message));
            await db.runAsync('DELETE FROM students WHERE id = ?', [id]).catch((e) => console.error('cleanup student:', e.message));
        }
        for (const id of created.invigs) {
            await db.runAsync('DELETE FROM assignments WHERE invigilator_id = ?', [id]).catch((e) => console.error('cleanup invig assignments:', e.message));
            await db.runAsync("DELETE FROM users WHERE id = ? AND role = 'invigilator'", [id]).catch((e) => console.error('cleanup invig:', e.message));
        }
        await new Promise((resolve) => server.close(resolve));
        db.close();
    }
}

(async () => {
    runUnitTests();
    await runIntegrationTests();
    console.log('ALL PHASE 1 TESTS PASSED!');
})().catch((err) => {
    console.error('PHASE 1 TEST FAILED:', err);
    db.close();
    process.exit(1);
});
