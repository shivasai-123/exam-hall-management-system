const db = require('../database/db');

exports.generateSeating = (req, res) => {
    const { exam_id } = req.body;

    if (!exam_id) return res.status(400).json({ error: 'Exam ID required' });

    // 1. Clear existing seating for this exam
    db.run("DELETE FROM seating WHERE exam_id = ?", [exam_id], (err) => {
        if (err) return res.status(500).json({ error: "Failed to clear old seating: " + err.message });

        // 2. Fetch all halls
        db.all("SELECT * FROM halls", [], (err, halls) => {
            if (err) return res.status(500).json({ error: "Error fetching halls" });
            if (halls.length === 0) return res.status(400).json({ error: "No halls available" });

            // 3. Fetch all students (In a real app, you might select eligible students)
            db.all("SELECT id FROM students ORDER BY roll_no", [], (err, students) => {
                if (err) return res.status(500).json({ error: "Error fetching students" });
                if (students.length === 0) return res.status(400).json({ error: "No students found" });

                const totalCapacity = halls.reduce((sum, hall) => sum + hall.capacity, 0);
                if (totalCapacity < students.length) {
                    return res.status(400).json({
                        error: `Insufficient capacity! Need ${students.length} seats, but only have ${totalCapacity}.`
                    });
                }

                // 4. Allocation Logic
                const seatingEntries = [];
                let studentIndex = 0;

                for (const hall of halls) {
                    let seatsFilled = 0;
                    while (seatsFilled < hall.capacity && studentIndex < students.length) {
                        const student = students[studentIndex];
                        seatsFilled++;
                        // Simple seat numbering: HallName-SeatIndex
                        const seatNumber = `${hall.hall_name}-${seatsFilled}`;
                        seatingEntries.push([exam_id, student.id, hall.id, seatNumber]);
                        studentIndex++;
                    }
                    if (studentIndex >= students.length) break;
                }

                // 5. Bulk Insert
                // SQLite doesn't support bulk insert like MySQL efficiently in one go with simple syntax for variable length, 
                // but we can do a transaction or chain promises. 
                // For simplicity, we'll serialize inserts using a transaction.

                db.serialize(() => {
                    db.run("BEGIN TRANSACTION");
                    const stmt = db.prepare("INSERT INTO seating (exam_id, student_id, hall_id, seat_number) VALUES (?, ?, ?, ?)");

                    seatingEntries.forEach(entry => {
                        stmt.run(entry);
                    });

                    stmt.finalize((err) => {
                        if (err) {
                            console.error("Error finalizing statement", err);
                            db.run("ROLLBACK");
                            return res.status(500).json({ error: "Transaction failed" });
                        }
                        db.run("COMMIT", () => {
                            res.json({ message: `Seating generated! Assigned ${seatingEntries.length} students.` });
                        });
                    });
                });

            });
        });
    });
};

exports.getSeating = (req, res) => {
    // Can filter by student_id, exam_id, or hall_id via query params
    const { student_id, exam_id, hall_id } = req.query;

    let query = `
        SELECT s.seat_number, st.name as student_name, st.roll_no, h.hall_name, e.subject_name, e.exam_date, e.start_time
        FROM seating s
        JOIN students st ON s.student_id = st.id
        JOIN halls h ON s.hall_id = h.id
        JOIN exams e ON s.exam_id = e.id
        WHERE 1=1
    `;
    const params = [];

    if (student_id) {
        query += " AND s.student_id = ?";
        params.push(student_id);
    }
    if (exam_id) {
        query += " AND s.exam_id = ?";
        params.push(exam_id);
    }
    if (hall_id) {
        query += " AND s.hall_id = ?";
        params.push(hall_id);
    }

    db.all(query, params, (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(rows);
    });
};
