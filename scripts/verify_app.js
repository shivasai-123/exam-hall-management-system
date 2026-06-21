const http = require('http');

// Simple helper to make requests with session cookie persistence
let sessionCookie = null;

function request(path, method, body, cookie = null) {
    return new Promise((resolve, reject) => {
        const options = {
            hostname: 'localhost',
            port: 3000,
            path: path,
            method: method,
            headers: {
                'Content-Type': 'application/json',
            }
        };

        if (cookie) options.headers['Cookie'] = cookie;
        if (sessionCookie && !cookie) options.headers['Cookie'] = sessionCookie;

        const req = http.request(options, (res) => {
            let data = '';

            // Capture set-cookie
            const setCookie = res.headers['set-cookie'];
            if (setCookie) {
                sessionCookie = setCookie.map(c => c.split(';')[0]).join('; ');
            }

            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try {
                    const json = JSON.parse(data);
                    resolve({ status: res.statusCode, body: json });
                } catch (e) {
                    resolve({ status: res.statusCode, body: data });
                }
            });
        });

        req.on('error', reject);
        if (body) req.write(JSON.stringify(body));
        req.end();
    });
}

async function runTest() {
    console.log("--- EHMS Verification Test ---");

    // 1. Admin Login
    console.log("1. Logging in as Admin...");
    let res = await request('/api/auth/login', 'POST', { username: 'admin', password: 'admin', role: 'admin' });
    if (res.status !== 200 || !res.body.message.includes("success")) throw new Error("Admin login failed: " + JSON.stringify(res.body));
    console.log("   ✅ Admin Login Success");

    // 2. Add Hall
    console.log("2. Adding Hall...");
    const hallName = "TestHall-" + Date.now();
    res = await request('/api/halls', 'POST', { hall_name: hallName, capacity: 50, location: "Block A" });
    if (res.status !== 200) throw new Error("Add Hall failed: " + JSON.stringify(res.body));
    const hallId = res.body.id;
    console.log("   ✅ Hall Added (ID: " + hallId + ")");

    // 3. Add Exam
    console.log("3. Adding Exam...");
    res = await request('/api/exams', 'POST', { subject_code: "CS101", subject_name: "Computer Science", exam_date: "2026-05-20", start_time: "10:00", end_time: "13:00" });
    if (res.status !== 200) throw new Error("Add Exam failed: " + JSON.stringify(res.body));
    const examId = res.body.id;
    console.log("   ✅ Exam Added (ID: " + examId + ")");

    // 4. Add Student
    console.log("4. Adding Student...");
    const rollNo = "STD-" + Date.now();
    const studentPass = "pass123";
    res = await request('/api/students', 'POST', { roll_no: rollNo, name: "Test Student", department: "CS", password: studentPass });
    if (res.status !== 200) throw new Error("Add Student failed: " + JSON.stringify(res.body));
    const studentId = res.body.id;
    console.log("   ✅ Student Added (ID: " + studentId + ")");

    // 5. Generate Seating
    console.log("5. Generating Seating...");
    res = await request('/api/generate-seating', 'POST', { exam_id: examId });
    if (res.status !== 200) throw new Error("Generate Seating failed: " + JSON.stringify(res.body));
    console.log("   ✅ Seating Generated: " + res.body.message);

    // 6. Student Login (Clear session first? No, we need fresh cookie jar or logout)
    // To simulate fresh login, we reset sessionCookie
    const adminCookie = sessionCookie;
    sessionCookie = null;

    console.log("6. Logging in as Student...");
    res = await request('/api/auth/login', 'POST', { username: rollNo, password: studentPass, role: 'student' });
    // Note: checkSession returns ID now, login might not? Login returns redirect.
    if (res.status !== 200) throw new Error("Student login failed: " + JSON.stringify(res.body));
    console.log("   ✅ Student Login Success");

    // 7. Check Seating
    console.log("7. Verifying Seating...");
    // We need the student ID. Login sets session.
    // Check session to get ID
    res = await request('/api/auth/session', 'GET');
    const myId = res.body.id;
    if (myId != studentId) throw new Error(`Session ID mismatch. Expected ${studentId}, got ${myId}`);

    res = await request(`/api/seating?student_id=${myId}&exam_id=${examId}`, 'GET');
    if (res.status !== 200) throw new Error("Get Seating failed");
    if (res.body.length === 0) throw new Error("No seating found for student!");
    if (res.body[0].hall_name !== hallName) throw new Error("Hall mismatch!");

    console.log("   ✅ Seating Verified: Assigned " + res.body[0].seat_number + " in " + res.body[0].hall_name);

    console.log("--- TEST PASSED WITH FLYING COLORS ---");
}

runTest().catch(err => {
    console.error("❌ Test Failed:", err);
    process.exit(1);
});
