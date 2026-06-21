const db = require('../database/db');
const bcrypt = require('bcrypt');
const PDFDocument = require('pdfkit');
const nodemailer = require('nodemailer');
const xlsx = require('xlsx');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');

// --- AUTOMATED REMINDERS ---
cron.schedule('0 * * * *', () => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const dateStr = tomorrow.toISOString().split('T')[0];
    db.all(`SELECT st.email as student_email, st.name as student_name, e.subject_name, e.exam_date, e.start_time, e.end_time, h.hall_name, s.seat_number, u.name as teacher_name, st.roll_no 
            FROM seating s 
            JOIN students st ON s.student_id = st.id 
            JOIN exams e ON s.exam_id = e.id 
            JOIN halls h ON s.hall_id = h.id
            LEFT JOIN assignments a ON (a.exam_id = s.exam_id AND a.hall_id = s.hall_id)
            LEFT JOIN users u ON a.invigilator_id = u.id
            WHERE e.exam_date = ?`, [dateStr], (err, rows) => {
        if (!err && rows && rows.length > 0) {
            sendEmailNotifications(rows, 'Exam Reminder: Your exam is tomorrow!').catch(e => console.error("Cron email error:", e));
        }
    });
});

/* ===========================
   AUTHENTICATION LOGIC
   =========================== */

exports.login = (req, res) => {
    let { username, password, role } = req.body;
    username = (username || '').trim(); // Trim input to handle whitespace

    let query, params;
    if (role === 'student') {
        // Allow login via Email, Roll Number, or Full Name
        query = "SELECT * FROM students WHERE email = ? OR roll_no = ? OR name = ?";
        params = [username, username, username];
    } else {
        // Allow login via Username, Email, or Full Name for Admin/Invigilator
        query = "SELECT * FROM users WHERE (username = ? OR email = ? OR name = ?) AND role = ?";
        params = [username, username, username, role];
    }

    db.get(query, params, (err, user) => {
        if (err) return res.status(500).json({ error: 'Database error', details: err.message });
        if (!user) return res.status(401).json({ error: 'Invalid credentials' });
        
        bcrypt.compare(password, user.password, (err, match) => {
            if (err) return res.status(500).json({ error: 'Encryption error' });
            if (match) {
                req.session.userId = user.id; 
                req.session.role = role; 
                req.session.username = user.name || user.username;
                res.json({ message: 'Success', redirect: '/html/dashboard.html', role: role });
            } else {
                res.status(401).json({ error: 'Invalid credentials' });
            }
        });
    });
};

exports.register = (req, res) => {
    const { role, name, email, password, roll_no, department, section, year_semester, father_name, employee_id } = req.body;
    bcrypt.hash(password, 10, (err, hash) => {
        if (err) return res.status(500).json({ error: 'Encryption error' });
        if (role === 'student') {
            db.run("INSERT INTO students (roll_no, name, father_name, email, department, section, year_semester, password) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                [roll_no, name, father_name, email, (department || '').toUpperCase(), (section || 'A').toUpperCase(), year_semester, hash], (err) => {
                    if (err) return res.status(500).json({ error: 'Registration failed', details: err.message });
                    res.json({ message: 'Success' });
                });
        } else {
            db.run("INSERT INTO users (username, password, role, name, department, email) VALUES (?, ?, 'invigilator', ?, ?, ?)",
                [employee_id, hash, name, (department || '').toUpperCase(), email], (err) => {
                    if (err) return res.status(500).json({ error: 'Registration failed', details: err.message });
                    res.json({ message: 'Success' });
                });
        }
    });
};

exports.logout = (req, res) => { 
    req.session.destroy((err) => {
        if (err) return res.status(500).json({ error: 'Logout failed' });
        res.json({ message: 'Logged out' }); 
    });
};

exports.checkSession = (req, res) => {
    if (!req.session.userId) return res.json({ loggedIn: false });
    
    if (req.session.role === 'student') {
        db.get("SELECT photo_path, signature_path FROM students WHERE id = ?", [req.session.userId], (err, st) => {
            res.json({ 
                loggedIn: true, 
                role: req.session.role, 
                username: req.session.username, 
                id: req.session.userId, 
                photo_path: st?.photo_path, 
                signature_path: st?.signature_path 
            });
        });
    } else {
        res.json({ 
            loggedIn: true, 
            role: req.session.role, 
            username: req.session.username, 
            id: req.session.userId 
        });
    }
};

/* ===========================
   MANAGEMENT LOGIC
   =========================== */

exports.getExams = (req, res) => { 
    db.all("SELECT * FROM exams ORDER BY exam_date", [], (err, rows) => {
        if (err) return res.status(500).json({ error: 'Database error', details: err.message });
        res.json(rows);
    }); 
};

exports.addExam = (req, res) => {
    const { subject_code, subject_name, exam_date, start_time, end_time } = req.body;
    db.run("INSERT INTO exams (subject_code, subject_name, exam_date, start_time, end_time) VALUES (?, ?, ?, ?, ?)",
        [(subject_code || '').toUpperCase(), (subject_name || '').toUpperCase(), exam_date, start_time, end_time], (err) => {
            if (err) return res.status(500).json({ error: 'Failed to add exam', details: err.message });
            res.json({ message: 'Added' });
        });
};

exports.deleteExam = (req, res) => { 
    db.run("DELETE FROM exams WHERE id = ?", [req.params.id], (err) => {
        if (err) return res.status(500).json({ error: 'Failed to delete exam', details: err.message });
        res.json({ message: 'Deleted' });
    }); 
};

exports.getHalls = (req, res) => { 
    db.all("SELECT * FROM halls", [], (err, rows) => {
        if (err) return res.status(500).json({ error: 'Database error', details: err.message });
        res.json(rows);
    }); 
};

exports.addHall = (req, res) => {
    const { hall_name, capacity, location } = req.body;
    db.run("INSERT INTO halls (hall_name, capacity, location) VALUES (?, ?, ?)", [hall_name, capacity, location], (err) => {
        if (err) return res.status(500).json({ error: 'Failed to add hall', details: err.message });
        res.json({ message: 'Added' });
    });
};

exports.deleteHall = (req, res) => { 
    db.run("DELETE FROM halls WHERE id = ?", [req.params.id], (err) => {
        if (err) return res.status(500).json({ error: 'Failed to delete hall', details: err.message });
        res.json({ message: 'Deleted' });
    }); 
};

exports.getStudents = (req, res) => { 
    db.all("SELECT id, roll_no, name, father_name, department, section, email, photo_path FROM students", [], (err, rows) => {
        if (err) return res.status(500).json({ error: 'Database error', details: err.message });
        res.json(rows);
    }); 
};

exports.addStudent = (req, res) => {
    const { roll_no, name, department, section, email, year_semester } = req.body;
    bcrypt.hash(roll_no, 10, (err, hash) => {
        if (err) return res.status(500).json({ error: 'Encryption error' });
        db.run("INSERT INTO students (roll_no, name, department, section, email, year_semester, password) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [roll_no, name, (department || '').toUpperCase(), (section || 'A').toUpperCase(), email, year_semester, hash], (err) => {
                if (err) return res.status(500).json({ error: 'Failed to add student', details: err.message });
                res.json({ message: 'Added' });
            });
    });
};

exports.bulkImportStudents = (req, res) => {
    if (!req.file) return res.status(400).json({ error: "Upload Excel" });
    try {
        const workbook = xlsx.readFile(req.file.path);
        const data = xlsx.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]]);
        
        db.serialize(() => {
            db.run("BEGIN TRANSACTION");
            const stmt = db.prepare(`INSERT INTO students (roll_no, name, father_name, department, section, year_semester, password) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(roll_no) DO UPDATE SET name=excluded.name, father_name=excluded.father_name, department=excluded.department, section=excluded.section, year_semester=excluded.year_semester`);
            
            let hasError = false;
            data.forEach(s => {
                const n = {}; Object.keys(s).forEach(k => { n[k.toLowerCase().replace(/[\s\.]/g, "")] = s[k]; });
                const roll = (n.rollno || n.id || "").toString().trim();
                const name = (n.name || "").toString().trim();
                if (roll && name) {
                    stmt.run([roll, name, n.fathername || "", (n.dept || "N/A").toUpperCase(), (n.section || "A").toUpperCase(), n.year || "", roll], (err) => {
                        if (err) hasError = true;
                    });
                }
            });
            
            stmt.finalize((err) => {
                if (err || hasError) {
                    db.run("ROLLBACK");
                    if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
                    return res.status(500).json({ error: "Failed to import students" });
                }
                
                db.run("COMMIT", (err) => {
                    if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
                    if (err) return res.status(500).json({ error: "Transaction commit failed" });
                    res.json({ message: `Success! Imported students.` });
                });
            });
        });
    } catch (e) { 
        if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        res.status(500).json({ error: "Excel error", details: e.message }); 
    }
};

exports.deleteStudent = (req, res) => { 
    db.run("DELETE FROM students WHERE id = ?", [req.params.id], (err) => {
        if (err) return res.status(500).json({ error: 'Failed to delete student', details: err.message });
        res.json({ message: 'Deleted' });
    }); 
};

/* ===========================
   MEDIA UPLOADS
   =========================== */

exports.uploadPhoto = (req, res) => {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });
    const filePath = `/uploads/photos/${req.file.filename}`;
    db.run("UPDATE students SET photo_path = ? WHERE id = ?", [filePath, req.session.userId], (err) => {
        if (err) return res.status(500).json({ error: 'Update failed', details: err.message });
        res.json({ path: filePath });
    });
};

exports.uploadSignature = (req, res) => {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });
    const filePath = `/uploads/signatures/${req.file.filename}`;
    db.run("UPDATE students SET signature_path = ? WHERE id = ?", [filePath, req.session.userId], (err) => {
        if (err) return res.status(500).json({ error: 'Update failed', details: err.message });
        res.json({ path: filePath });
    });
};

exports.getInvigilators = (req, res) => { 
    db.all("SELECT id, username, name, department, email, contact FROM users WHERE role = 'invigilator'", [], (err, rows) => {
        if (err) return res.status(500).json({ error: 'Database error', details: err.message });
        res.json(rows);
    }); 
};

exports.addInvigilator = (req, res) => {
    const { username, name, department, email, contact } = req.body;
    bcrypt.hash('invigilator123', 10, (err, hash) => {
        if (err) return res.status(500).json({ error: 'Encryption error' });
        db.run("INSERT INTO users (username, password, role, name, department, email, contact) VALUES (?, ?, 'invigilator', ?, ?, ?, ?)", 
            [username, hash, name, (department || '').toUpperCase(), email, contact], (err) => {
                if (err) return res.status(500).json({ error: 'Failed to add invigilator', details: err.message });
                res.json({ message: 'Added' });
            });
    });
};

exports.deleteInvigilator = (req, res) => { 
    db.run("DELETE FROM users WHERE id = ?", [req.params.id], (err) => {
        if (err) return res.status(500).json({ error: 'Failed to delete invigilator', details: err.message });
        res.json({ message: 'Deleted' });
    }); 
};

/* ===========================
   SEATING & ATTENDANCE LOGIC
   =========================== */

exports.generateSeating = (req, res) => {
    const { exam_id } = req.body;
    db.get("SELECT * FROM exams WHERE id = ?", [exam_id], (err, exam) => {
        if (err) return res.status(500).json({ error: 'Database error' });
        if (!exam) return res.status(404).json({ error: "Exam not found" });
        
        db.run("DELETE FROM seating WHERE exam_id = ?", [exam_id], (err) => {
            if (err) return res.status(500).json({ error: 'Failed to clear old seating' });
            
            db.all("SELECT * FROM halls", [], (err, halls) => {
                if (err) return res.status(500).json({ error: 'Database error' });
                
                db.all("SELECT * FROM students", [], (err, students) => {
                    if (err) return res.status(500).json({ error: 'Database error' });
                    
                    db.all("SELECT * FROM users WHERE role = 'invigilator'", [], (err, invigs) => {
                        if (err) return res.status(500).json({ error: 'Database error' });
                        
                        // Sort Students by Roll Number instead of Shuffling
                        students.sort((a, b) => (a.roll_no || "").localeCompare(b.roll_no || ""));
                        
                        const seating = []; const assignments_log = []; let sIdx = 0;
                        halls.forEach((h, hIdx) => {
                            const teacher = invigs.length > 0 ? invigs[hIdx % invigs.length] : null;
                            if (teacher) {
                                assignments_log.push({ 
                                    email: teacher.email, 
                                    name: teacher.name, 
                                    hall_name: h.hall_name, 
                                    subject_name: exam.subject_name, 
                                    exam_date: exam.exam_date, 
                                    start_time: exam.start_time 
                                });
                            }
                            
                            for(let i=0; i<h.capacity && sIdx < students.length; i++) {
                                seating.push({ 
                                    exam_id: exam_id, 
                                    student_id: students[sIdx].id, 
                                    hall_id: h.id, 
                                    seat_number: `${h.hall_name}-${i+1}`, 
                                    student_email: students[sIdx].email, 
                                    student_name: students[sIdx].name, 
                                    roll_no: students[sIdx].roll_no, 
                                    hall_name: h.hall_name, 
                                    subject_name: exam.subject_name, 
                                    exam_date: exam.exam_date, 
                                    start_time: exam.start_time, 
                                    end_time: exam.end_time, 
                                    teacher_name: teacher?.name || 'Assigned' 
                                });
                                sIdx++;
                            }
                        });
                        
                        db.serialize(() => {
                            db.run("BEGIN TRANSACTION");
                            const stmt = db.prepare("INSERT INTO seating (exam_id, student_id, hall_id, seat_number) VALUES (?, ?, ?, ?)");
                            
                            let hasError = false;
                            seating.forEach(s => {
                                stmt.run([s.exam_id, s.student_id, s.hall_id, s.seat_number], (err) => {
                                    if (err) hasError = true;
                                });
                            });
                            
                            stmt.finalize((err) => {
                                if (err || hasError) {
                                    db.run("ROLLBACK");
                                    return res.status(500).json({ error: "Failed to save seating" });
                                }
                                
                                db.run("COMMIT", (err) => {
                                    if (err) return res.status(500).json({ error: "Transaction commit failed" });
                                    
                                    // Non-blocking notifications
                                    sendEmailNotifications(seating, 'Exam Hall Ticket Released').catch(e => console.error("Email error:", e));
                                    sendInvigilatorNotifications(assignments_log).catch(e => console.error("Invigilator email error:", e));
                                    
                                    res.json({ message: "Seating Generated", data: seating });
                                });
                            });
                        });
                    });
                });
            });
        });
    });
};

async function sendEmailNotifications(entries, subjectLine = 'Exam Hall Ticket Released') {
    if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) return;
    const transporter = nodemailer.createTransport({ 
        service: 'gmail', 
        auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS }
    });
    
    for (const e of entries) {
        if (e.student_email) {
            try {
                await transporter.sendMail({
                    from: process.env.EMAIL_USER, 
                    to: e.student_email, 
                    subject: subjectLine,
                    html: `<div style="font-family: Arial; line-height: 1.8; color: #333;">
                        <p>Dear Candidate,</p>
                        <p>Your Exam Seating Details:</p>
                        <p>Exam Subject: ${e.subject_name}</p>
                        <p>Exam Date: ${e.exam_date}</p>
                        <p>Start Time: ${e.start_time}</p>
                        <p>End Time: ${e.end_time}</p>
                        <p>Exam Center: ${e.hall_name}</p>
                        <p>Seat Number: ${e.seat_number}</p>
                        <p>Invigilator: ${e.teacher_name}</p>
                        <p>Roll Number: ${e.roll_no}</p>
                        <p>Arrive Early: Please arrive 15 minutes before the exam starts. Do not be late.</p>
                        <p>All the best for your exam.</p>
                        <p>Regards,<br>Exam Hall Management System</p>
                        <p><a href="http://localhost:3000/html/login.html">Download Hall Ticket</a></p>
                    </div>`
                });
            } catch (err) {
                console.error(`Failed to send email to ${e.student_email}:`, err.message);
            }
        }
    }
}

async function sendInvigilatorNotifications(teachers) {
    if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) return;
    const transporter = nodemailer.createTransport({ 
        service: 'gmail', 
        auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS }
    });
    
    for (const t of teachers) {
        if (t.email) {
            try {
                await transporter.sendMail({
                    from: process.env.EMAIL_USER, 
                    to: t.email, 
                    subject: "Exam Invigilation Duty Assigned",
                    html: `
                        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; border-top: 4px solid #1e3a8a; padding-top: 20px;">
                            <p>Dear <strong>${t.name}</strong>,</p>
                            <p>You have been assigned invigilation duty for the upcoming examination.</p>
                            
                            <div style="background: #f8fafc; padding: 20px; border-radius: 12px; margin: 20px 0;">
                                <p style="margin: 5px 0;"><strong>Exam:</strong> ${t.subject_name}</p>
                                <p style="margin: 5px 0;"><strong>Date:</strong> ${t.exam_date}</p>
                                <p style="margin: 5px 0;"><strong>Start Time:</strong> ${t.start_time}</p>
                                <p style="margin: 5px 0;"><strong>Assigned Hall:</strong> <span style="color: #1e3a8a; font-weight: bold;">${t.hall_name}</span></p>
                            </div>
                            
                            <p>Please ensure you arrive at the hall 30 minutes before the start time to oversee student seating and attendance marking.</p>
                            
                            <p>Regards,<br><strong>Exam Hall Management System</strong></p>
                            
                            <hr style="border: 0; border-top: 1px solid #eee; margin: 20px 0;">
                            
                            <center>
                                <a href="http://localhost:3000/html/login.html" style="background: #1e3a8a; color: white; padding: 12px 25px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">View in Teacher Portal</a>
                            </center>
                        </div>`
                });
            } catch (err) {
                console.error(`Failed to send email to invigilator ${t.email}:`, err.message);
            }
        }
    }
}

exports.getSeating = (req, res) => {
    const { student_id, department } = req.query;
    let sql = `SELECT s.id as seating_id, s.*, st.name as student_name, st.roll_no, st.department, st.photo_path, h.hall_name, e.subject_name, e.exam_date, e.start_time 
               FROM seating s 
               JOIN students st ON s.student_id = st.id 
               JOIN halls h ON s.hall_id = h.id 
               JOIN exams e ON s.exam_id = e.id 
               WHERE 1=1`;
    const params = [];
    if(student_id) { sql += " AND s.student_id = ?"; params.push(student_id); }
    if(department) { sql += " AND st.department = ?"; params.push(department); }
    
    // Sort by Roll Number to match the Generation order
    sql += " ORDER BY st.roll_no ASC";
    
    db.all(sql, params, (err, rows) => {
        if (err) return res.status(500).json({ error: 'Database error', details: err.message });
        res.json(rows);
    });
};

exports.updateAttendance = (req, res) => { 
    db.run("UPDATE seating SET attendance = ? WHERE id = ?", [req.body.status, req.body.seating_id], (err) => {
        if (err) return res.status(500).json({ error: 'Failed to update attendance', details: err.message });
        res.json({ message: "Done" });
    }); 
};

exports.getResults = (req, res) => {
    const sid = (req.session.role === 'student') ? req.session.userId : req.query.student_id;
    if (!sid) return res.status(400).json({ error: 'Student ID required' });
    
    db.all("SELECT r.*, e.subject_name, e.exam_date FROM results r JOIN exams e ON r.exam_id = e.id WHERE r.student_id = ?", [sid], (err, rows) => {
        if (err) return res.status(500).json({ error: 'Database error', details: err.message });
        res.json(rows || []);
    });
};

exports.addResult = (req, res) => { 
    db.run("INSERT OR REPLACE INTO results (student_id, exam_id, marks, grade) VALUES (?, ?, ?, ?)", 
        [req.body.student_id, req.body.exam_id, req.body.marks, req.body.grade], (err) => {
            if (err) return res.status(500).json({ error: 'Failed to add result', details: err.message });
            res.json({ message: "Done" });
        }); 
};

exports.getQueries = (req, res) => {
    const sid = (req.session.role === 'student') ? req.session.userId : null;
    let sql = "SELECT q.*, st.name as student_name, st.roll_no FROM queries q JOIN students st ON q.student_id = st.id";
    const params = [];
    if (sid) {
        sql += " WHERE q.student_id = ?";
        params.push(sid);
    }
    db.all(sql, params, (err, rows) => {
        if (err) return res.status(500).json({ error: 'Database error', details: err.message });
        res.json(rows || []);
    });
};

exports.addQuery = (req, res) => { 
    db.run("INSERT INTO queries (student_id, subject, message) VALUES (?, ?, ?)", 
        [req.session.userId, req.body.subject, req.body.message], (err) => {
            if (err) return res.status(500).json({ error: 'Failed to add query', details: err.message });
            res.json({ message: "Done" });
        }); 
};

exports.resolveQuery = (req, res) => { 
    db.run("UPDATE queries SET response = ?, status = 'Resolved' WHERE id = ?", [req.body.response, req.params.id], (err) => {
        if (err) return res.status(500).json({ error: 'Failed to resolve query', details: err.message });
        res.json({ message: "Done" });
    }); 
};

exports.exportSeatingPDF = (req, res) => {
    const { exam_id, department } = req.query;
    let sql = `SELECT s.*, st.name as student_name, st.roll_no, st.department, h.hall_name, e.subject_name, e.exam_date FROM seating s JOIN students st ON s.student_id = st.id JOIN halls h ON s.hall_id = h.id JOIN exams e ON s.exam_id = e.id WHERE 1=1`;
    const params = []; if(exam_id) { sql += " AND s.exam_id = ?"; params.push(exam_id); } if(department) { sql += " AND st.department = ?"; params.push(department); }
    db.all(sql, params, (err, rows) => {
        if (err || rows.length === 0) return res.status(404).send("Not found");
        const doc = new PDFDocument({ margin: 40, size: 'A4', layout: 'landscape' });
        res.setHeader('Content-disposition', 'attachment; filename="MasterChart.pdf"'); doc.pipe(res);
        doc.font('Helvetica-Bold').fontSize(24).text('Exam Hall Management System', { align: 'center' });
        doc.fontSize(18).text('Seating & Attendance Master Report', { align: 'center' }); doc.moveDown();
        const first = rows[0]; doc.font('Helvetica').fontSize(12).text(`Subject: ${first.subject_name.toUpperCase()} | Date: ${first.exam_date} | Dept Filter: ${department || 'All'}`); doc.moveDown(0.5);
        doc.moveTo(40, doc.y).lineTo(800, doc.y).stroke(); doc.moveDown(0.5);
        
        let y = doc.y; doc.font('Helvetica-Bold').fontSize(11); 
        doc.text('Roll Number', 40, y); 
        doc.text('Student Name', 160, y); 
        doc.text('Branch', 400, y); 
        doc.text('Seat Number', 500, y); 
        doc.text('Exam Hall', 660, y);
        
        doc.moveDown(0.5); doc.moveTo(40, doc.y).lineTo(800, doc.y).stroke(); doc.moveDown(1);
        doc.font('Helvetica').fontSize(10);
        rows.forEach(r => {
            if(doc.y > 520) { doc.addPage(); y = 50; }
            const curY = doc.y; 
            doc.text(r.roll_no, 40, curY); 
            doc.text((r.student_name || '').toUpperCase(), 160, curY, { width: 230 }); 
            doc.text((r.department || '').toUpperCase(), 400, curY); 
            doc.text(r.seat_number, 500, curY); 
            doc.text(r.hall_name, 660, curY, { width: 140 });
            doc.moveDown(1.5);
        });
        doc.end();
    });
};

exports.exportHallTicketPDF = (req, res) => {
    const query = `SELECT st.*, e.subject_name, e.subject_code, e.exam_date, e.start_time, e.end_time, h.hall_name, s.seat_number FROM seating s JOIN students st ON s.student_id = st.id JOIN exams e ON s.exam_id = e.id JOIN halls h ON s.hall_id = h.id WHERE st.id = ?`;
    db.all(query, [req.session.userId], (err, rows) => {
        if (err || rows.length === 0) return res.status(404).send("Not found");
        const doc = new PDFDocument({ margin: 40, size: 'A4' });
        res.setHeader('Content-disposition', 'attachment; filename="HallTicket.pdf"');
        doc.pipe(res);
        const s = rows[0];
        
        // Header
        doc.fillColor('#b22222').font('Helvetica-Bold').fontSize(24).text('MARRI LAXMAN REDDY', { align: 'center' });
        doc.fillColor('black').fontSize(20).text('Institute of Technology', { align: 'center' });
        doc.font('Helvetica').fontSize(10).text('UGC AUTONOMOUS', { align: 'center' });
        doc.fontSize(8).text('Affiliated to JNTUH, Approved by AICTE, Accredited by NBA & NAAC', { align: 'center' });
        doc.moveDown(0.5);
        doc.moveTo(40, doc.y).lineTo(555, doc.y).stroke();
        doc.moveDown(0.2);
        doc.font('Helvetica-Bold').fontSize(11).text('II B.TECH. II SEMESTER CIE-1(R22) MARCH 2026 EXAMINATIONS', { align: 'center' });
        doc.moveDown(0.2);
        doc.moveTo(40, doc.y).lineTo(555, doc.y).stroke();
        doc.moveDown(0.5);
        doc.rect(40, doc.y, 515, 20).fill('#e0e0e0');
        doc.fillColor('black').text('HALLTICKET', 40, doc.y + 5, { align: 'center', width: 515 });
        doc.moveDown(1.5);
        
        // Student Info + Photo
        const infoY = doc.y;
        doc.fontSize(11);
        doc.font('Helvetica-Bold').text('Hall Ticket No:', 40, infoY); doc.font('Helvetica').text(s.roll_no, 130, infoY);
        doc.font('Helvetica-Bold').text('Name:', 40, infoY + 20); doc.font('Helvetica').text((s.name || '').toUpperCase(), 130, infoY + 20);
        doc.font('Helvetica-Bold').text('Father Name:', 40, infoY + 40); doc.font('Helvetica').text((s.father_name || '').toUpperCase(), 130, infoY + 40);
        doc.font('Helvetica-Bold').text('Branch:', 40, infoY + 60); doc.font('Helvetica').text((s.department || '').toUpperCase(), 130, infoY + 60);
        if (s.photo_path) { try { const p = path.join(__dirname, '../public', s.photo_path); if (fs.existsSync(p)) doc.image(p, 440, infoY - 10, { width: 100, height: 120 }); } catch (e) {} }
        
        // Exam Table
        doc.y = infoY + 100; doc.moveDown(2); const tableTop = doc.y;
        doc.rect(40, tableTop, 515, 25).stroke(); doc.font('Helvetica-Bold').fontSize(10);
        doc.text('Date', 50, tableTop + 8); doc.text('Time', 150, tableTop + 8); doc.text('Course Code', 280, tableTop + 8); doc.text('Registered Courses', 400, tableTop + 8);
        let currentY = tableTop + 25; doc.font('Helvetica').fontSize(9);
        rows.forEach(r => {
            doc.rect(40, currentY, 515, 25).stroke(); doc.text(r.exam_date, 50, currentY + 8);
            doc.text(`${r.start_time} TO ${r.end_time}`, 150, currentY + 8); doc.text((r.subject_code || '').toUpperCase(), 280, currentY + 8);
            doc.text((r.subject_name || '').toUpperCase(), 400, currentY + 8); currentY += 25;
        });
        
        // Signatures
        doc.y = currentY + 50; const sigY = doc.y;
        if (s.signature_path) { try { const p = path.join(__dirname, '../public', s.signature_path); if (fs.existsSync(p)) doc.image(p, 40, sigY - 30, { width: 100, height: 40 }); } catch (e) {} }
        doc.font('Helvetica-Bold').text('Signature of Student', 40, sigY + 15);
        doc.text('(Digitally Signed)', 400, sigY - 15, { align: 'center', width: 150 }); doc.text('Controller of Examinations', 400, sigY + 5, { align: 'center', width: 150 });
        
        // Instructions
        doc.moveDown(4); 
        doc.font('Helvetica-Bold').fontSize(12).text('INSTRUCTIONS', 40, doc.y, { align: 'center', width: 515, underline: true }); 
        doc.moveDown(0.5); 
        doc.font('Helvetica').fontSize(9);
        const instructions = [
            '1. Student should be present in the Examination Hall 15 minutes before the commencement of Examinations.',
            '2. Student is prohibited from bringing any books, notebooks, or loose sheets of paper.',
            '3. Student is prohibited from bringing Mobile Phones / Cameras / Bluetooth Devices.',
            '4. Any violation of exam rules will result in immediate cancellation and rustication.',
            '5. Student must bring this hall ticket and ID Card every day.'
        ];
        instructions.forEach(line => { 
            doc.text(line, 40, doc.y, { width: 515 }); 
            doc.moveDown(0.4); 
        });
        doc.end();
    });
};
