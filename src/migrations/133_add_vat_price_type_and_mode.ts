import pool from '../db.js';

export async function runMigration() {
    const client = await pool.connect();
    try {
        console.log('Running migration: 133_add_vat_price_type_and_mode...');
        await client.query('BEGIN');

        // 1. Add isVat and vatConvertedAt columns to PriceType
        await client.query(`
            ALTER TABLE "PriceType"
            ADD COLUMN IF NOT EXISTS "isVat" BOOLEAN NOT NULL DEFAULT FALSE,
            ADD COLUMN IF NOT EXISTS "vatConvertedAt" TIMESTAMP WITH TIME ZONE;
        `);

        // 2. Add priceIncludesVat flag to Order and Realization (TRUE for legacy docs so historical totals never change)
        await client.query(`
            ALTER TABLE "Order"
            ADD COLUMN IF NOT EXISTS "priceIncludesVat" BOOLEAN NOT NULL DEFAULT TRUE;
        `);

        await client.query(`
            ALTER TABLE "Realization"
            ADD COLUMN IF NOT EXISTS "priceIncludesVat" BOOLEAN NOT NULL DEFAULT TRUE;
        `);

        // 3. Add explicit net-of-VAT columns to RealizationItem for exact 1C Variant A accounting
        await client.query(`
            ALTER TABLE "RealizationItem"
            ADD COLUMN IF NOT EXISTS "priceNoVat" NUMERIC(12,2),
            ADD COLUMN IF NOT EXISTS "totalNoVat" NUMERIC(12,2);
        `);

        await client.query('COMMIT');
        console.log('Migration 133_add_vat_price_type_and_mode completed successfully.');
    } catch (e) {
        await client.query('ROLLBACK');
        console.error('Migration 133_add_vat_price_type_and_mode failed:', e);
    } finally {
        client.release();
    }
}
