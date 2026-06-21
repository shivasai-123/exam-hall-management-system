const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const dbPath = path.resolve(__dirname, 'exam_hall.db');

const db = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Error opening database ' + dbPath + ': ' + err.message);
    } else {
        console.log('Connected to the SQLite database.');
        initDb();
    }
});

function initDb() {
    db.serialize(() => {
        // Users Table (Admin & Invigilators)
        db.run(`CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL,
            password TEXT NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('admin', 'invigilator')),
            name TEXT,
            department TEXT,
            contact TEXT,
            email TEXT,
            employee_id TEXT,
            admin_id TEXT,
            designation TEXT,
            phone TEXT
        )`);

        // Students Table
        db.run(`CREATE TABLE IF NOT EXISTS students (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            roll_no TEXT UNIQUE NOT NULL,
            name TEXT NOT NULL,
            father_name TEXT,
            department TEXT NOT NULL,
            section TEXT,
            password TEXT NOT NULL,
            email TEXT,
            year_semester TEXT,
            photo_path TEXT,
            signature_path TEXT
        )`);

        // Results Table
        db.run(`CREATE TABLE IF NOT EXISTS results (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            student_id INTEGER NOT NULL,
            exam_id INTEGER NOT NULL,
            marks INTEGER,
            grade TEXT,
            remarks TEXT,
            FOREIGN KEY (student_id) REFERENCES students(id),
            FOREIGN KEY (exam_id) REFERENCES exams(id),
            UNIQUE(student_id, exam_id)
        )`);

        // Help Desk Queries Table
        db.run(`CREATE TABLE IF NOT EXISTS queries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            student_id INTEGER NOT NULL,
            subject TEXT NOT NULL,
            message TEXT NOT NULL,
            status TEXT DEFAULT 'Pending',
            response TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (student_id) REFERENCES students(id)
        )`);

        // Exams Table
        db.run(`CREATE TABLE IF NOT EXISTS exams (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            subject_code TEXT,
            subject_name TEXT NOT NULL,
            exam_date TEXT NOT NULL,
            start_time TEXT NOT NULL,
            end_time TEXT NOT NULL
        )`);

        // Halls Table
        db.run(`CREATE TABLE IF NOT EXISTS halls (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            hall_name TEXT UNIQUE NOT NULL,
            capacity INTEGER NOT NULL,
            location TEXT
        )`);

        // Seating Arrangement Table
        db.run(`CREATE TABLE IF NOT EXISTS seating (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            exam_id INTEGER NOT NULL,
            student_id INTEGER NOT NULL,
            hall_id INTEGER NOT NULL,
            seat_number TEXT NOT NULL,
            attendance TEXT DEFAULT 'Not Marked',
            FOREIGN KEY (exam_id) REFERENCES exams(id),
            FOREIGN KEY (student_id) REFERENCES students(id),
            FOREIGN KEY (hall_id) REFERENCES halls(id),
            UNIQUE(exam_id, student_id)
        )`);

        // Invigilator Assignments Table
        db.run(`CREATE TABLE IF NOT EXISTS assignments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            exam_id INTEGER NOT NULL,
            hall_id INTEGER NOT NULL,
            invigilator_id INTEGER NOT NULL,
            FOREIGN KEY (exam_id) REFERENCES exams(id),
            FOREIGN KEY (hall_id) REFERENCES halls(id),
            FOREIGN KEY (invigilator_id) REFERENCES users(id),
            UNIQUE(exam_id, hall_id)
        )`);

        // Migration logic
        const columnsToAdd = [
            { table: 'users', col: 'email TEXT' },
            { table: 'users', col: 'employee_id TEXT' },
            { table: 'users', col: 'admin_id TEXT' },
            { table: 'users', col: 'designation TEXT' },
            { table: 'users', col: 'phone TEXT' },
            { table: 'students', col: 'father_name TEXT' },
            { table: 'students', col: 'year_semester TEXT' },
            { table: 'students', col: 'photo_path TEXT' },
            { table: 'students', col: 'signature_path TEXT' },
            { table: 'students', col: 'section TEXT' },
            { table: 'seating', col: "attendance TEXT DEFAULT 'Not Marked'" }
        ];

        columnsToAdd.forEach(item => {
            db.run(`ALTER TABLE ${item.table} ADD COLUMN ${item.col}`, (err) => {
                // Ignore if exists
            });
        });

        // Seed default admin
        const bcrypt = require('bcrypt');
        const adminPassword = 'admin';
        const saltRounds = 10;

        db.get("SELECT id FROM users WHERE role = 'admin'", (err, row) => {
            if (!row) {
                bcrypt.hash(adminPassword, saltRounds, (err, hash) => {
                    if (err) console.error(err);
                    else {
                        db.run("INSERT INTO users (username, password, role, name, admin_id, designation) VALUES (?, ?, ?, ?, ?, ?)",
                            ['admin', hash, 'admin', 'Administrator', 'ADM001', 'System Admin'],
                            (err) => {
                                if (err) console.error("Error creating default admin:", err.message);
                                else console.log("Default admin created.");
                            });
                    }
                });
            }
        });

    });
}

module.exports = db;
