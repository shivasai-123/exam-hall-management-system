const express = require('express');
const router = express.Router();
const managementController = require('../controllers/managementController');
const seatingController = require('../controllers/seatingController');

// Helper to check if admin (Simplified for now, middleware would be better)
// In a real app, import middleware from authController or middleware file.
const checkAdmin = (req, res, next) => {
    if (req.session.role === 'admin') next();
    else res.status(403).json({ error: 'Access denied' });
};

// Exam Management
router.get('/exams', managementController.getExams);
router.post('/exams', checkAdmin, managementController.addExam);
router.delete('/exams/:id', checkAdmin, managementController.deleteExam);

// Hall Management
router.get('/halls', managementController.getHalls);
router.post('/halls', checkAdmin, managementController.addHall);
router.delete('/halls/:id', checkAdmin, managementController.deleteHall);

// Student Management
router.get('/students', checkAdmin, managementController.getStudents); // Only admin sees all students usually
router.post('/students', checkAdmin, managementController.addStudent);
router.delete('/students/:id', checkAdmin, managementController.deleteStudent);

// Invigilator Management
router.get('/invigilators', checkAdmin, managementController.getInvigilators);
router.post('/invigilators', checkAdmin, managementController.addInvigilator);
router.delete('/invigilators/:id', checkAdmin, managementController.deleteInvigilator);

// Seating
router.post('/generate-seating', checkAdmin, seatingController.generateSeating);
router.get('/seating', seatingController.getSeating); // Public/Student accessible (needs filtering usually)

module.exports = router;
