/**
 * One-time migration: hashes any non-bcrypt (plaintext) passwords in
 * `students` and `users` tables using bcrypt.
 * Safe to run multiple times (already-hashed rows are skipped).
 */
const bcrypt = require('bcrypt');
const db = require('../database/db');

const SALT_ROUNDS = 10;

async function migrateTable(table, idField) {
    const rows = await db.allAsync(`SELECT id, ${idField} AS identifier, password FROM ${table}`);
    let migrated = 0;

    for (const row of rows) {
        if (typeof row.password === 'string' && /^\$2[aby]\$/.test(row.password)) {
            continue;
        }
        const plain = (row.password && String(row.password).trim()) || String(row.identifier || '');
        const hash = await bcrypt.hash(plain, SALT_ROUNDS);
        await db.runAsync(`UPDATE ${table} SET password = ? WHERE id = ?`, [hash, row.id]);
        migrated++;
    }
    return { total: rows.length, migrated };
}

(async () => {
    try {
        // Wait briefly for initDb() to finish on connection open
        await new Promise((resolve) => setTimeout(resolve, 300));
        const studentsRes = await migrateTable('students', 'roll_no');
        const usersRes = await migrateTable('users', 'username');
        console.log(`Students: ${studentsRes.migrated}/${studentsRes.total} password(s) hashed.`);
        console.log(`Users:    ${usersRes.migrated}/${usersRes.total} password(s) hashed.`);
    } catch (err) {
        console.error('Migration failed:', err.message);
        process.exitCode = 1;
    } finally {
        db.close();
    }
})();
