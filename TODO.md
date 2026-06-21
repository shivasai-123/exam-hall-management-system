# Fix controllers/controllers.js Runtime Errors

- [x] 1. Null-safe `.toUpperCase()` calls (register, addExam, addStudent, addInvigilator, bulkImport)
- [x] 2. Guard `req.file` in uploadPhoto & uploadSignature
- [x] 3. Add error callbacks to all `db.run` / `db.all` and return 500 on failure
- [x] 4. Fix transaction safety in `generateSeating` and `bulkImportStudents` (ROLLBACK on stmt error)
- [x] 5. Fix SQL Injection in `getQueries` (parameterized query)
- [x] 6. Fix `checkSession` to handle admin/invigilator roles correctly
- [x] 7. Wrap `sendMail` in try/catch to prevent email crashes
- [x] 8. Restart server and verify fixes
