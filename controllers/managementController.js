const db = require('../database/db');
const bcrypt = require('bcrypt');

// --- EXAMS ---
exports.getExams = (req, res) => {
    db.all("SELECT * FROM exams ORDER BY exam_date, start_time", [], (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(rows);
    });
};

exports.addExam = (req, res) => {
    const { subject_code, subject_name, exam_date, start_time, end_time } = req.body;
    db.run(
        "INSERT INTO exams (subject_code, subject_name, exam_date, start_time, end_time) VALUES (?, ?, ?, ?, ?)",
        [subject_code, subject_name, exam_date, start_time, end_time],
        function (err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ id: this.lastID, message: 'Exam added successfully' });
        }
    );
};

exports.deleteExam = (req, res) => {
    const { id } = req.params;
    db.run("DELETE FROM exams WHERE id = ?", [id], function (err) {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ message: 'Exam deleted successfully' });
    });
};

// --- HALLS ---
exports.getHalls = (req, res) => {
    db.all("SELECT * FROM halls", [], (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(rows);
    });
};

exports.addHall = (req, res) => {
    const { hall_name, capacity, location } = req.body;
    db.run(
        "INSERT INTO halls (hall_name, capacity, location) VALUES (?, ?, ?)",
        [hall_name, capacity, location],
        function (err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ id: this.lastID, message: 'Hall added successfully' });
        }
    );
};

exports.deleteHall = (req, res) => {
    const { id } = req.params;
    db.run("DELETE FROM halls WHERE id = ?", [id], function (err) {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ message: 'Hall deleted successfully' });
    });
};

// --- STUDENTS ---
exports.getStudents = (req, res) => {
    db.all("SELECT id, roll_no, name, department, email FROM students", [], (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(rows);
    });
};

exports.addStudent = (req, res) => {
    const { roll_no, name, department, email, password } = req.body;
    // Default password to roll_no if not provided
    const plainPassword = password || roll_no;
    const saltRounds = 10;

    bcrypt.hash(plainPassword, saltRounds, (err, hash) => {
        if (err) return res.status(500).json({ error: "Encryption error" });

        db.run(
            "INSERT INTO students (roll_no, name, department, email, password) VALUES (?, ?, ?, ?, ?)",
            [roll_no, name, department, email, hash],
            function (err) {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ id: this.lastID, message: 'Student added successfully' });
            }
        );
    });
};

exports.deleteStudent = (req, res) => {
    const { id } = req.params;
    db.run("DELETE FROM students WHERE id = ?", [id], function (err) {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ message: 'Student deleted successfully' });
    });
};

// --- INVIGILATORS ---
exports.getInvigilators = (req, res) => {
    db.all("SELECT id, username, name, department, contact, role FROM users WHERE role = 'invigilator'", [], (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(rows);
    });
};

exports.addInvigilator = (req, res) => {
    const { username, name, department, contact, password } = req.body;
    const plainPassword = password || 'invigilator123'; // Default
    const saltRounds = 10;

    bcrypt.hash(plainPassword, saltRounds, (err, hash) => {
        if (err) return res.status(500).json({ error: "Encryption error" });

        db.run(
            "INSERT INTO users (username, password, role, name, department, contact) VALUES (?, ?, 'invigilator', ?, ?, ?)",
            [username, hash, name, department, contact],
            function (err) {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ id: this.lastID, message: 'Invigilator added successfully' });
            }
        );
    });
};

exports.deleteInvigilator = (req, res) => {
    const { id } = req.params;
    db.run("DELETE FROM users WHERE id = ? AND role = 'invigilator'", [id], function (err) {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ message: 'Invigilator deleted successfully' });
    });
};
