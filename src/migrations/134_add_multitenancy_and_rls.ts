import { rawPool } from '../db.js';
import {
    START_PLAN_FEATURES,
    BUSINESS_PLAN_FEATURES,
    PRO_PLAN_FEATURES,
} from '../constants/features.js';

export const TENANT_SCOPED_TABLES: readonly string[] = [
    'Organization',
    'Warehouse',
    'Territory',
    'User',
    'UserSession',
    'PriceType',
    'Product',
    'ProductImage',
    'ProductBatch',
    'PriceJournal',
    'PriceDocument',
    'PriceDocumentItem',
    'CounterpartyGroup',
    'Counterparty',
    'ClientPriceDocument',
    'ClientPriceDocumentItem',
    'CounterpartyDiscountMatrix',
    'Order',
    'OrderItem',
    'OrderItemBatch',
    'Realization',
    'RealizationItem',
    'RealizationItemBatch',
    'GoodsReceipt',
    'GoodsReceiptItem',
    'BuyerReturn',
    'BuyerReturnItem',
    'BuyerReturnItemBatch',
    'SupplierReturn',
    'SupplierReturnItem',
    'SupplierReturnItemBatch',
    'InventoryCount',
    'InventoryCountItem',
    'StockTransfer',
    'StockTransferItem',
    'RouteSheet',
    'RouteSheetItem',
    'Cashbox',
    'TransactionCategory',
    'CashTransaction',
    'PaymentAllocation',
    'collection_schedule',
    'TtnPreset',
    'AuditLog',
    'SyncLog',
    'DocumentLock',
    'BackupSettings',
];

async function tableExists(client: any, tableName: string): Promise<boolean> {
    const res = await client.query(
        `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1 LIMIT 1`,
        [tableName]
    );
    return res.rows.length > 0;
}

/**
 * Drops any single/multi-column UNIQUE constraint or unique index matching exact `oldCols`
 * (without tenantId) and creates a tenant-scoped composite unique index ("tenantId", ...oldCols).
 */
async function replaceUniqueWithTenantScoped(
    client: any,
    tableName: string,
    oldCols: string[],
    newIndexName: string
): Promise<void> {
    if (!(await tableExists(client, tableName))) return;

    const sortedTarget = [...oldCols].sort().join(',');

    // 1. Drop matching UNIQUE constraints (pg_constraint contype = 'u')
    // Use string_agg(att.attname::text, ...) instead of array_agg(att.attname) because
    // node-postgres returns PostgreSQL name[] (OID 1003) as a raw string "{col}" rather than a JS array.
    const constraintsRes = await client.query(
        `SELECT con.conname,
                string_agg(att.attname::text, ',' ORDER BY att.attname::text) as cols
         FROM pg_constraint con
         JOIN pg_class rel ON rel.oid = con.conrelid
         JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
         JOIN unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
         JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = k.attnum
         WHERE nsp.nspname = 'public'
           AND rel.relname = $1
           AND con.contype = 'u'
         GROUP BY con.conname`,
        [tableName]
    );

    for (const row of constraintsRes.rows) {
        const colsStr = String(row.cols || '').trim();
        if (colsStr === sortedTarget) {
            await client.query(`ALTER TABLE "${tableName}" DROP CONSTRAINT IF EXISTS "${row.conname}"`);
            console.log(`   ↳ Dropped global UNIQUE constraint "${row.conname}" on "${tableName}"`);
        }
    }

    // 2. Drop any standalone unique indexes on exact oldCols (not backing a PK)
    const indexesRes = await client.query(
        `SELECT idx_rel.relname as idxname,
                string_agg(att.attname::text, ',' ORDER BY att.attname::text) as cols
         FROM pg_index idx
         JOIN pg_class tbl ON tbl.oid = idx.indrelid
         JOIN pg_namespace nsp ON nsp.oid = tbl.relnamespace
         JOIN pg_class idx_rel ON idx_rel.oid = idx.indexrelid
         JOIN unnest(idx.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
         JOIN pg_attribute att ON att.attrelid = tbl.oid AND att.attnum = k.attnum
         WHERE nsp.nspname = 'public'
           AND tbl.relname = $1
           AND idx.indisunique = true
           AND idx.indisprimary = false
         GROUP BY idx_rel.relname`,
        [tableName]
    );

    for (const row of indexesRes.rows) {
        const colsStr = String(row.cols || '').trim();
        if (colsStr === sortedTarget) {
            await client.query(`DROP INDEX IF EXISTS public."${row.idxname}"`);
            console.log(`   ↳ Dropped global UNIQUE index "${row.idxname}" on "${tableName}"`);
        }
    }

    // 3. Create composite per-tenant unique index
    const quotedCols = ['"tenantId"', ...oldCols.map((c) => `"${c}"`)].join(', ');
    await client.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS "${newIndexName}" ON "${tableName}" (${quotedCols})`
    );
}

export async function runMigration() {
    const client = await rawPool.connect();
    try {
        console.log('Running migration: 134_add_multitenancy_and_rls...');
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.bypass_rls', 'true', true)`);

        // 1. Create SaaS platform tables: Plan, Tenant, Subscription, Payment
        await client.query(`
            CREATE TABLE IF NOT EXISTS "Plan" (
                "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                "code" VARCHAR(50) NOT NULL UNIQUE,
                "name" VARCHAR(150) NOT NULL,
                "priceMonthly" NUMERIC(12, 2) NOT NULL DEFAULT 0,
                "currency" VARCHAR(10) NOT NULL DEFAULT 'UAH',
                "features" JSONB NOT NULL DEFAULT '[]'::jsonb,
                "limits" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
                "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS "Tenant" (
                "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                "name" VARCHAR(255) NOT NULL,
                "slug" VARCHAR(100) NOT NULL UNIQUE,
                "status" VARCHAR(30) NOT NULL DEFAULT 'ACTIVE',
                "planId" UUID REFERENCES "Plan"("id"),
                "featureOverrides" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "limitOverrides" JSONB NOT NULL DEFAULT '{}'::jsonb,
                "isDefault" BOOLEAN NOT NULL DEFAULT FALSE,
                "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS "Subscription" (
                "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                "tenantId" UUID NOT NULL REFERENCES "Tenant"("id") ON DELETE CASCADE,
                "planId" UUID REFERENCES "Plan"("id"),
                "status" VARCHAR(30) NOT NULL DEFAULT 'ACTIVE',
                "trialEndsAt" TIMESTAMP WITH TIME ZONE,
                "currentPeriodStart" TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                "currentPeriodEnd" TIMESTAMP WITH TIME ZONE,
                "notes" TEXT,
                "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS "Payment" (
                "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                "tenantId" UUID NOT NULL REFERENCES "Tenant"("id") ON DELETE CASCADE,
                "subscriptionId" UUID REFERENCES "Subscription"("id") ON DELETE SET NULL,
                "amount" NUMERIC(12, 2) NOT NULL DEFAULT 0,
                "currency" VARCHAR(10) NOT NULL DEFAULT 'UAH',
                "status" VARCHAR(30) NOT NULL DEFAULT 'PAID',
                "provider" VARCHAR(50) NOT NULL DEFAULT 'MANUAL',
                "externalId" VARCHAR(255),
                "paidAt" TIMESTAMP WITH TIME ZONE,
                "comment" TEXT,
                "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT NOW()
            );

            CREATE INDEX IF NOT EXISTS "idx_subscription_tenant" ON "Subscription"("tenantId");
            CREATE INDEX IF NOT EXISTS "idx_payment_tenant" ON "Payment"("tenantId");
        `);

        // 2. Seed default subscription plans
        const defaultPlans = [
            {
                code: 'start',
                name: 'Старт',
                priceMonthly: 1500,
                features: START_PLAN_FEATURES,
                limits: { maxUsers: 3, maxWarehouses: 1, maxOrganizations: 1, maxProducts: 500 },
            },
            {
                code: 'business',
                name: 'Бізнес',
                priceMonthly: 3500,
                features: BUSINESS_PLAN_FEATURES,
                limits: { maxUsers: 10, maxWarehouses: 3, maxOrganizations: 3, maxProducts: 5000 },
            },
            {
                code: 'pro',
                name: 'Про / Дистрибуція',
                priceMonthly: 6500,
                features: PRO_PLAN_FEATURES,
                limits: { maxUsers: null, maxWarehouses: null, maxOrganizations: null, maxProducts: null },
            },
        ];

        for (const p of defaultPlans) {
            await client.query(
                `INSERT INTO "Plan" ("code", "name", "priceMonthly", "currency", "features", "limits")
                 VALUES ($1, $2, $3, 'UAH', $4::jsonb, $5::jsonb)
                 ON CONFLICT ("code") DO NOTHING`,
                [p.code, p.name, p.priceMonthly, JSON.stringify(p.features), JSON.stringify(p.limits)]
            );
        }

        const proPlanRes = await client.query(`SELECT id FROM "Plan" WHERE "code" = 'pro' LIMIT 1`);
        const proPlanId: string | null = proPlanRes.rows[0]?.id || null;

        // 3. Ensure default Tenant #1 exists for existing production data
        let defaultTenantRes = await client.query(
            `SELECT id FROM "Tenant" WHERE "isDefault" = TRUE ORDER BY "createdAt" ASC LIMIT 1`
        );
        let defaultTenantId: string;

        if (defaultTenantRes.rows.length > 0) {
            defaultTenantId = defaultTenantRes.rows[0].id;
        } else {
            let defaultTenantName = 'Основна компанія';
            if (await tableExists(client, 'Organization')) {
                const orgRes = await client.query(
                    `SELECT name FROM "Organization" ORDER BY "createdAt" ASC LIMIT 1`
                );
                if (orgRes.rows.length > 0 && orgRes.rows[0].name) {
                    defaultTenantName = String(orgRes.rows[0].name).trim();
                }
            }

            const insertedTenant = await client.query(
                `INSERT INTO "Tenant" ("name", "slug", "status", "planId", "isDefault")
                 VALUES ($1, 'default', 'ACTIVE', $2, TRUE)
                 RETURNING id`,
                [defaultTenantName, proPlanId]
            );
            defaultTenantId = insertedTenant.rows[0].id;

            await client.query(
                `INSERT INTO "Subscription" ("tenantId", "planId", "status", "currentPeriodStart", "notes")
                 VALUES ($1, $2, 'ACTIVE', NOW(), 'Initial default tenant subscription')`,
                [defaultTenantId, proPlanId]
            );
            console.log(`✅ Created default Tenant #1 (${defaultTenantName}): ${defaultTenantId}`);
        }

        // 4. Add tenantId, backfill existing rows, set default + NOT NULL, index, and enable PostgreSQL RLS
        for (const tableName of TENANT_SCOPED_TABLES) {
            if (!(await tableExists(client, tableName))) continue;

            await client.query(
                `ALTER TABLE "${tableName}" ADD COLUMN IF NOT EXISTS "tenantId" UUID REFERENCES "Tenant"("id")`
            );

            await client.query(
                `UPDATE "${tableName}" SET "tenantId" = $1 WHERE "tenantId" IS NULL`,
                [defaultTenantId]
            );

            await client.query(
                `ALTER TABLE "${tableName}" ALTER COLUMN "tenantId" SET DEFAULT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid`
            );

            await client.query(
                `ALTER TABLE "${tableName}" ALTER COLUMN "tenantId" SET NOT NULL`
            );

            const safeIdxName = `idx_${tableName.toLowerCase()}_tenant_id`;
            await client.query(
                `CREATE INDEX IF NOT EXISTS "${safeIdxName}" ON "${tableName}" ("tenantId")`
            );

            await client.query(`ALTER TABLE "${tableName}" ENABLE ROW LEVEL SECURITY`);
            await client.query(`ALTER TABLE "${tableName}" FORCE ROW LEVEL SECURITY`);
            await client.query(`DROP POLICY IF EXISTS "tenant_isolation" ON "${tableName}"`);
            await client.query(`
                CREATE POLICY "tenant_isolation" ON "${tableName}"
                USING (
                    current_setting('app.bypass_rls', true) = 'true'
                    OR "tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
                )
                WITH CHECK (
                    current_setting('app.bypass_rls', true) = 'true'
                    OR "tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
                )
            `);
        }

        // 5. Convert global UNIQUE constraints into composite per-tenant UNIQUE("tenantId", ...)
        await replaceUniqueWithTenantScoped(client, 'PriceType', ['slug'], 'uq_price_type_tenant_slug');
        await replaceUniqueWithTenantScoped(client, 'Territory', ['name'], 'uq_territory_tenant_name');
        await replaceUniqueWithTenantScoped(client, 'ClientPriceDocument', ['number'], 'uq_client_price_doc_tenant_number');
        await replaceUniqueWithTenantScoped(client, 'InventoryCount', ['number'], 'uq_inventory_count_tenant_number');
        await replaceUniqueWithTenantScoped(client, 'StockTransfer', ['number'], 'uq_stock_transfer_tenant_number');
        await replaceUniqueWithTenantScoped(client, 'RouteSheet', ['number'], 'uq_route_sheet_tenant_number');
        await replaceUniqueWithTenantScoped(client, 'SupplierReturn', ['number'], 'uq_supplier_return_tenant_number');
        await replaceUniqueWithTenantScoped(client, 'TtnPreset', ['type', 'value'], 'uq_ttn_preset_tenant_type_value');
        await replaceUniqueWithTenantScoped(client, 'User', ['email'], 'uq_user_tenant_email');

        // 6. Widen id columns and seed per-tenant DocumentLock and BackupSettings keys for Tenant #1
        if (await tableExists(client, 'DocumentLock')) {
            await client.query(`ALTER TABLE "DocumentLock" ALTER COLUMN "id" TYPE VARCHAR(120)`);
            await client.query(
                `INSERT INTO "DocumentLock" ("id", "isLocked", "tenantId")
                 VALUES ($1, false, $2)
                 ON CONFLICT ("id") DO NOTHING`,
                [`document_operations:${defaultTenantId}`, defaultTenantId]
            );
        }

        if (await tableExists(client, 'BackupSettings')) {
            await client.query(`ALTER TABLE "BackupSettings" ALTER COLUMN "id" TYPE VARCHAR(120)`);
            const legacyTg = await client.query(
                `SELECT "telegramBotToken", "telegramChatId" FROM "BackupSettings" WHERE "id" = 'telegram' LIMIT 1`
            );
            const token = legacyTg.rows[0]?.telegramBotToken || '';
            const chatId = legacyTg.rows[0]?.telegramChatId || '';
            await client.query(
                `INSERT INTO "BackupSettings" ("id", "telegramBotToken", "telegramChatId", "tenantId", "updatedAt")
                 VALUES ($1, $2, $3, $4, NOW())
                 ON CONFLICT ("id") DO NOTHING`,
                [`telegram:${defaultTenantId}`, token, chatId, defaultTenantId]
            );
        }

        await client.query('COMMIT');
        console.log(`✅ Migration 134_add_multitenancy_and_rls completed (defaultTenantId=${defaultTenantId}).`);
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('❌ Migration 134_add_multitenancy_and_rls failed:', error);
        throw error;
    } finally {
        client.release();
    }
}
