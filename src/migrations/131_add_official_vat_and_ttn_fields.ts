import pool from '../db.js';

export async function runMigration() {
    const client = await pool.connect();
    try {
        console.log('Running migration: 131_add_official_vat_and_ttn_fields...');
        await client.query('BEGIN');

        // 1. Add EDRPOU column to Counterparty
        await client.query(`
            ALTER TABLE "Counterparty"
            ADD COLUMN IF NOT EXISTS "edrpou" VARCHAR(50);
        `);

        // 2. Add Official VAT Invoice & TTN fields to Realization
        await client.query(`
            ALTER TABLE "Realization"
            ADD COLUMN IF NOT EXISTS "accountingNumber" VARCHAR(100),
            ADD COLUMN IF NOT EXISTS "driverName" VARCHAR(255),
            ADD COLUMN IF NOT EXISTS "driverPosition" VARCHAR(255),
            ADD COLUMN IF NOT EXISTS "vehicleInfo" VARCHAR(255),
            ADD COLUMN IF NOT EXISTS "vehicleLength" VARCHAR(50),
            ADD COLUMN IF NOT EXISTS "vehicleWidth" VARCHAR(50),
            ADD COLUMN IF NOT EXISTS "vehicleHeight" VARCHAR(50),
            ADD COLUMN IF NOT EXISTS "transportType" VARCHAR(100);
        `);

        // 3. Create reusable presets table for fast driver & vehicle autocomplete
        await client.query(`
            CREATE TABLE IF NOT EXISTS "TtnPreset" (
                "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                "type" VARCHAR(20) NOT NULL,
                "value" VARCHAR(255) NOT NULL,
                "meta" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "lastUsedAt" TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                UNIQUE("type", "value")
            );

            CREATE INDEX IF NOT EXISTS "idx_ttn_preset_type_used"
            ON "TtnPreset"("type", "lastUsedAt" DESC);
        `);

        // 4. Populate default requisites for ПП "СМАКОСИР" if still empty
        const smakosyRequisites = {
            edrpou: '37246044',
            phone: '0673627724',
            accountNumber: 'UA393333680000026009300014346',
            bankName: 'ФРІВНЕНСЬКЕ ОБЛАСНЕ УП ВАТОЩАД М.РІВНЕ',
            tin: '372460417161',
            certificateNumber: '200128469',
            address: '35523 Рівненська обл, Дубенський р-н, с. Пасіки, вул. Берестецька,б.2Б',
            placeOfIssue: 'с. Пасіки',
            printedFields: {
                edrpou: true,
                phone: true,
                accountNumber: true,
                bankName: true,
                tin: true,
                certificateNumber: true,
                address: true,
                placeOfIssue: true,
            },
        };

        await client.query(
            `UPDATE "Organization"
             SET "requisites" = $1::jsonb,
                 "fullDetails" = CASE
                     WHEN COALESCE(TRIM("fullDetails"), '') = '' THEN 'Юрій Погребицький'
                     ELSE "fullDetails"
                 END,
                 "updatedAt" = NOW()
             WHERE (LOWER("name") LIKE '%смакосир%' OR "salesTypes" ? 'з ПДВ')
               AND ("requisites" IS NULL OR "requisites" = '{}'::jsonb)`,
            [JSON.stringify(smakosyRequisites)]
        );

        await client.query('COMMIT');
        console.log('Migration 131_add_official_vat_and_ttn_fields completed successfully.');
    } catch (e) {
        await client.query('ROLLBACK');
        console.error('Migration 131_add_official_vat_and_ttn_fields failed:', e);
    } finally {
        client.release();
    }
}
