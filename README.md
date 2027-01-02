# Exam Hall Management System (EHMS)

A full-stack **Node.js + Express + SQLite** web application for managing exams, halls, students, invigilators, automated seating allocation, attendance tracking, results, help desk queries, and PDF/CSV reports.

## Features

- **Role-Based Portals**: Dedicated dashboards for **Admin**, **Invigilator**, and **Student** accounts with session-based authentication (`bcrypt` password hashing + `express-session` backed by `connect-sqlite3` persistent SQLite sessions with `httpOnly` / `SameSite=Lax` cookies).
- **Forgot Password & OTP Recovery (Phase 4)**: 2-step email OTP verification via Nodemailer with bcrypt-hashed 6-digit OTPs, configurable expiry (`OTP_EXPIRY_MINUTES`), max-attempt lockouts, single-use enforcement, and zero email-existence leakage.
- **Immutable Audit Logs (Phase 4)**: Records logins, logouts, password recovery, exam/hall/student/invigilator/notice/query/result CRUD, seating generation, QR/manual attendance updates, and duty swaps with an Admin viewer featuring role/action filters, search, and pagination.
- **Server-Side Pagination & Dark Mode (Phase 4)**: Paginated APIs & UI controls (`10/20/50` rows/page) across Students, Exams, Invigilators, Results, Queries, Notices, Attendance/Seating Reports, and Audit Logs, plus a persisted Light/Dark theme across all portals and Chart.js charts.
- **Full CRUD Management (Admin)**: Create, edit, search, and delete Exams, Halls, Students, Invigilators, and Results.
- **Bulk Imports & Templates (Phase 2)**: One-click downloadable `.xlsx` sample templates (`Students`, `Exams`, `Results`) and bulk import for Students, Exams (with conflict checks), and Results (with automatic grade calculation: `O`, `A+`, `A`, `B+`, `B`, `C`, `F`).
- **Notice Board & Circulars (Phase 2)**: Publish `Normal`, `Important`, or `Urgent` announcements targeted to All, Students, or Invigilators, with optional email broadcast.
- **Invigilator Duty Order PDF & Swap Workflow (Phase 2)**: Downloadable official Duty Order PDFs plus swap request/review workflow with automatic overlapping-duty conflict checks.
- **Automated Seating & Invigilator Assignment (Phase 1 Core Engine)**:
  - **Exam-to-Department / Year / Section Mapping**: Restrict each exam to eligible cohorts (or leave blank for all students).
  - **Conflict & Double-Booking Detection**: Prevents overlapping exams for the same student group, locks halls already booked by overlapping exams, prevents student double-seating, and skips busy invigilators automatically.
  - **Multi-Mode Anti-Cheating Seating**: Choose **Alternate Branch (Anti-Cheating)**, **Random Shuffle**, **Sequential (Roll No)**, or **Zig-Zag (Snake Rows)** across selectable halls with explicit or auto-computed `Rows × Columns` grids.
  - **Visual Seat Grid**: Color-coded interactive hall seat map (available in both Admin **Generate Seating** and Invigilator **Seat Map** view) showing empty seats, branch legend, attendance status dots, and same-branch neighbor warnings.
- **Attendance Tracking & Reports**: Live present/absent/pending summary cards, filtering by exam/department, and **PDF + CSV** master report exports.
- **Student Admit Card (Hall Ticket PDF)**: Includes student details, exam schedule, hall/seat allocation, passport photo, and digital signature.
- **QR Code Hall Tickets & Scanner (Phase 3)**: HMAC-signed QR codes embedded on Admit Card PDFs and shown on the Student QR Pass; Invigilators can verify & mark attendance via live webcam, uploaded QR image, or token/roll number input.
- **Interactive Analytics Dashboard (Phase 3)**: Live `Chart.js` visualizations for Exam Attendance, Hall Utilization vs Capacity, Grade Distribution, and Department Breakdown (served locally without external CDN reliance).
- **Help Desk**: Students can submit queries and track admin responses.
- **Security Hardening**: Strict role-based access control on all API endpoints, XSS-safe HTML escaping, strict MIME/extension upload filtering, foreign-key enforcement with cascading cleanup, security headers, and session regeneration on login.
- **Scheduled Reminders**: Daily email reminder cron job at 09:00 server time for next-day exams (when SMTP is configured).

## Tech Stack

- **Backend**: Node.js, Express 4, SQLite 3, `bcrypt`, `express-session`, `connect-sqlite3`, `multer`, `pdfkit`, `xlsx`, `qrcode`, `jsqr`, `chart.js`, `nodemailer`, `node-cron`
- **Frontend**: Responsive HTML5, CSS3, Vanilla JavaScript (zero build step required)

## Getting Started

1. **Install dependencies**
   ```bash
   npm install
   ```

2. **Configure environment**
   Copy `.env.example` to `.env` and set strong `SESSION_SECRET` and `QR_SECRET` values (plus optional `SESSION_DB_FILE`, `OTP_EXPIRY_MINUTES`, and Gmail SMTP credentials `EMAIL_USER` / `EMAIL_PASS`):
   ```bash
   cp .env.example .env
   ```

3. **(Optional) Migrate legacy plaintext student passwords**
   If upgrading an older `database/exam_hall.db`:
   ```bash
   npm run migrate:passwords
   ```

4. **Start the server**
   ```bash
   npm start
   ```
   Open [http://localhost:3000](http://localhost:3000).

5. **Run Verification Suites**
   ```bash
   npm test
   npm run test:phase1
   npm run test:phase2
   npm run test:phase3
   npm run test:phase4
   ```

## Default Seeded Credentials

When starting with an empty database, a default admin is seeded (override via `DEFAULT_ADMIN_USERNAME` and `DEFAULT_ADMIN_PASSWORD` in `.env`):

- **Username**: `admin`
- **Password**: `admin` *(change immediately via the **Password** button in the navbar)*

Students imported via Excel/CSV use their **Roll No** as both username and default password.

## Key API Endpoints

| Area | Endpoints | Access |
| :--- | :--- | :--- |
| Health | `GET /api/health` | Public |
| Auth & Settings | `POST /api/auth/login`, `POST /api/auth/register`, `POST /api/auth/logout`, `GET /api/auth/session`, `POST /api/auth/change-password`, `POST /api/auth/forgot-password`, `POST /api/auth/verify-otp`, `POST /api/auth/reset-password`, `GET/PUT/DELETE /api/preferences`, `PUT /api/profile` | Public / Auth |
| Stats & Analytics | `GET /api/stats`, `GET /api/analytics` | Admin |
| Audit Logs | `GET /api/audit-logs` | Admin (Read-Only) |
| Exams | `GET /api/exams`, `GET /api/exams/:id/readiness`, `POST /api/exams`, `PUT /api/exams/:id`, `DELETE /api/exams/:id` | Auth (read) / Admin (write) |
| Halls | `GET /api/halls`, `POST /api/halls`, `PUT /api/halls/:id`, `DELETE /api/halls/:id` | Auth (read) / Admin (write) |
| Students | `GET /api/students`, `POST /api/students`, `PUT /api/students/:id`, `DELETE /api/students/:id`, `POST /api/students/bulk-import` | Admin |
| Media | `POST /api/students/upload-photo`, `POST /api/students/upload-signature` | Student |
| Invigilators | `GET /api/invigilators`, `POST /api/invigilators`, `PUT /api/invigilators/:id`, `DELETE /api/invigilators/:id` | Admin |
| Templates & Bulk | `GET /api/templates/:type`, `POST /api/students/bulk-import`, `POST /api/exams/bulk-import`, `POST /api/results/bulk-import` | Admin |
| Assignments & Swaps | `GET /api/assignments`, `POST /api/assignments/:id/checkin`, `GET /api/export-duty-order`, `GET/POST /api/duty-swaps`, `GET /api/duty-swaps/:id/candidates`, `POST /api/duty-swaps/:id/resolve` | Admin / Invigilator |
| Seating | `POST /api/generate-seating`, `GET /api/seating`, `GET /api/seating/grid`, `DELETE /api/seating/:examId`, `POST /api/update-attendance`, `POST /api/attendance/qr-checkin`, `GET /api/student/qr` | Admin / Staff / Self (student) |
| Exports | `GET /api/export-seating` (PDF), `GET /api/export-seating-csv` (CSV), `GET /api/export-hall-ticket` (PDF) | Staff / Self (student) |
| Results | `GET /api/results`, `POST /api/results`, `DELETE /api/results/:id` | Self (student) / Admin |
| Notices | `GET /api/notices`, `POST /api/notices`, `PUT /api/notices/:id`, `DELETE /api/notices/:id` | Auth (scoped read) / Admin (write) |
| Help Desk | `GET /api/queries`, `POST /api/queries`, `POST /api/queries/:id/resolve`, `DELETE /api/queries/:id` | Student / Admin |

## Project Structure

```text
app.js                     # Express app setup, security headers, sessions, error handling
database/db.js             # SQLite connection, schema, FK enforcement, indexes, seeding
routes/routes.js           # Consolidated API router, RBAC middleware, multer filters
controllers/controllers.js # Business logic, validation, PDF/CSV exports, email & cron
public/
  css/style.css            # Responsive UI design system & toast styles
  js/main.js               # API helper, auth check, escapeHtml, toast notifications
  html/auth.html           # Unified Login & Register portal
  html/dashboard.html      # Role-based Admin / Invigilator / Student dashboard
scripts/
  migrate_passwords.js     # One-time bcrypt migration for legacy DB rows
.env.example               # Environment configuration template
```
