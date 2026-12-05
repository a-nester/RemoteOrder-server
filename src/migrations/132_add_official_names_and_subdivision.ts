import pool from '../db.js';

export async function runMigration() {
    const client = await pool.connect();
    try {
        console.log('Running migration: 132_add_official_names_and_subdivision...');
        await client.query('BEGIN');

        await client.query(`
            ALTER TABLE "Counterparty"
            ADD COLUMN IF NOT EXISTS "officialName" VARCHAR(500),
            ADD COLUMN IF NOT EXISTS "subdivision" VARCHAR(255);
        `);

        await client.query(`
            ALTER TABLE "Product"
            ADD COLUMN IF NOT EXISTS "officialName" VARCHAR(500);
        `);

        await client.query('COMMIT');
        console.log('Migration 132_add_official_names_and_subdivision completed successfully.');
    } catch (e) {
        await client.query('ROLLBACK');
        console.error('Migration 132_add_official_names_and_subdivision failed:', e);
    } finally {
        client.release();
    }
}
