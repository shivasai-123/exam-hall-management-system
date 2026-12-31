/**
 * Pure utilities for Phase 2 Academic Workflow:
 * - Standard grade calculation from numeric marks (0-100)
 * - Excel serial date & time normalization
 * - Sample XLSX template generation for Students, Exams, and Results
 */
const xlsx = require('xlsx');

function calculateGrade(marks) {
    const score = Number(marks);
    if (Number.isNaN(score)) return '';
    if (score >= 90) return 'O';
    if (score >= 80) return 'A+';
    if (score >= 70) return 'A';
    if (score >= 60) return 'B+';
    if (score >= 50) return 'B';
    if (score >= 40) return 'C';
    return 'F';
}

function normalizeSpreadsheetDate(val) {
    if (val === undefined || val === null || val === '') return '';
    if (typeof val === 'number' && val > 20000 && val < 90000) {
        // Excel serial date (epoch 1899-12-30)
        const utcMs = Math.round((val - 25569) * 86400 * 1000);
        const d = new Date(utcMs);
        if (!Number.isNaN(d.getTime())) {
            return d.toISOString().slice(0, 10);
        }
    }
    const str = String(val).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
    // Handle DD/MM/YYYY or DD-MM-YYYY
    const dmy = str.match(/^(\d{2})[/-](\d{2})[/-](\d{4})$/);
    if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
    return str;
}

function normalizeSpreadsheetTime(val) {
    if (val === undefined || val === null || val === '') return '';
    if (typeof val === 'number' && val >= 0 && val < 1) {
        const totalMinutes = Math.round(val * 24 * 60);
        const hh = String(Math.floor(totalMinutes / 60) % 24).padStart(2, '0');
        const mm = String(totalMinutes % 60).padStart(2, '0');
        return `${hh}:${mm}`;
    }
    const str = String(val).trim();
    const hm = str.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
    if (hm) {
        return `${hm[1].padStart(2, '0')}:${hm[2]}`;
    }
    return str;
}

const TEMPLATE_CONFIG = {
    students: {
        filename: 'sample_students_template.xlsx',
        sheetName: 'Students',
        rows: [
            {
                'Roll No': '24R21A0501',
                'Name': 'Aarav Sharma',
                'Father Name': 'Rajesh Sharma',
                'Department': 'CSE',
                'Section': 'A',
                'Year/Semester': 'II-II',
                'Email': 'aarav.sharma@example.edu'
            },
            {
                'Roll No': '24R21A0401',
                'Name': 'Priya Nair',
                'Father Name': 'Suresh Nair',
                'Department': 'ECE',
                'Section': 'A',
                'Year/Semester': 'II-II',
                'Email': 'priya.nair@example.edu'
            }
        ]
    },
    exams: {
        filename: 'sample_exams_template.xlsx',
        sheetName: 'Exams',
        rows: [
            {
                'Subject Code': 'CS401',
                'Subject Name': 'Operating Systems',
                'Exam Date': '2027-02-10',
                'Start Time': '10:00',
                'End Time': '13:00',
                'Target Departments': 'CSE, CSM',
                'Target Year': 'II-II',
                'Target Section': ''
            },
            {
                'Subject Code': 'EC402',
                'Subject Name': 'Digital Signal Processing',
                'Exam Date': '2027-02-12',
                'Start Time': '10:00',
                'End Time': '13:00',
                'Target Departments': 'ECE',
                'Target Year': 'II-II',
                'Target Section': 'A, B'
            }
        ]
    },
    results: {
        filename: 'sample_results_template.xlsx',
        sheetName: 'Results',
        rows: [
            {
                'Roll No': '24R21A0501',
                'Subject Code': 'CS401',
                'Marks': 88,
                'Grade': '',
                'Remarks': 'Good performance'
            },
            {
                'Roll No': '24R21A0401',
                'Subject Code': 'EC402',
                'Marks': 93,
                'Grade': 'O',
                'Remarks': 'Topper'
            }
        ]
    }
};

function buildSampleTemplateBuffer(type) {
    const config = TEMPLATE_CONFIG[type];
    if (!config) return null;
    const wb = xlsx.utils.book_new();
    const ws = xlsx.utils.json_to_sheet(config.rows);
    xlsx.utils.book_append_sheet(wb, ws, config.sheetName);
    const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
    return { filename: config.filename, buffer };
}

module.exports = {
    calculateGrade,
    normalizeSpreadsheetDate,
    normalizeSpreadsheetTime,
    buildSampleTemplateBuffer
};
