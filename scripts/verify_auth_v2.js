const http = require('http');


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
                // Simplified cookie handling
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
    console.log("--- EHMS Redesign Verification (Auth V2) ---");

    const timestamp = Date.now();

    // 1. Register Student
    console.log("1. Registering Student...");
    let res = await request('/api/auth/register', 'POST', {
        role: 'student',
        name: 'New Student',
        email: `student${timestamp}@test.com`,
        password: 'pass',
        confirm_password: 'pass',
        roll_no: `R${timestamp}`,
        department: 'CS',
        year_semester: '3rd Sem'
    });
    if (res.status !== 200) throw new Error("Student Reg Failed: " + JSON.stringify(res.body));
    console.log("   ✅ Student Registration Success");

    // 2. Login Student (Unified)
    console.log("2. Logging in Student...");
    res = await request('/api/auth/login', 'POST', { username: `student${timestamp}@test.com`, password: 'pass', role: 'student' });
    if (res.status !== 200) throw new Error("Student Login Failed: " + JSON.stringify(res.body));
    if (res.body.redirect !== '/html/student-dashboard.html') throw new Error("Wrong Redirect: " + res.body.redirect);
    console.log("   ✅ Student Login Success -> Dashboard Redirect Verified");

    // 3. Register Invigilator
    console.log("3. Registering Invigilator...");
    res = await request('/api/auth/register', 'POST', {
        role: 'invigilator',
        name: 'New Invig',
        email: `invig${timestamp}@test.com`,
        password: 'pass',
        confirm_password: 'pass',
        employee_id: `EMP${timestamp}`,
        department: 'Physics',
        phone: '1234567890'
    });
    if (res.status !== 200) throw new Error("Invig Reg Failed: " + JSON.stringify(res.body));
    console.log("   ✅ Invigilator Registration Success");

    // 4. Register Admin
    console.log("4. Registering Admin...");
    res = await request('/api/auth/register', 'POST', {
        role: 'admin',
        name: 'New Admin',
        email: `admin${timestamp}@test.com`,
        password: 'pass',
        confirm_password: 'pass',
        admin_id: `ADM${timestamp}`,
        designation: 'HOD'
    });
    if (res.status !== 200) throw new Error("Admin Reg Failed: " + JSON.stringify(res.body));
    console.log("   ✅ Admin Registration Success");

    console.log("--- AUTH V2 PASSED ---");
}

runTest().catch(err => {
    console.error("❌ Test Failed:", err);
    process.exit(1);
});
