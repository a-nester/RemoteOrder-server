import pool from '../db.js';

export async function runMigration() {
    try {
        console.log('Running migration: 130_add_backup_settings_table...');
        await pool.query(`
            CREATE TABLE IF NOT EXISTS "BackupSettings" (
                "id" VARCHAR(50) PRIMARY KEY,
                "telegramBotToken" TEXT NOT NULL DEFAULT '',
                "telegramChatId" VARCHAR(100) NOT NULL DEFAULT '',
                "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT NOW()
            );

            INSERT INTO "BackupSettings" ("id", "telegramBotToken", "telegramChatId")
            VALUES ('telegram', '', '')
            ON CONFLICT ("id") DO NOTHING;
        `);
        console.log('Migration 130_add_backup_settings_table completed successfully.');
    } catch (e) {
        console.error('Migration 130_add_backup_settings_table failed:', e);
    }
}
