import bcrypt from 'bcryptjs';
import pool, { rawPool } from '../db.js';
import { runWithSystemContext } from '../context/tenantContext.js';
import { ALL_FEATURES, FEATURE_CATALOG, FeatureKey } from '../constants/features.js';
import {
    computeEffectiveFeatures,
    computeEffectiveLimits,
    evaluateSubscriptionAccess,
    invalidateTenantAccessCache,
    PlanLimits,
} from './tenantAccessService.js';
import { getDocumentLockId } from '../middleware/lockMiddleware.js';

export interface ProvisionTenantInput {
    name: string;
    slug?: string;
    planCode?: string;
    status?: 'TRIAL' | 'ACTIVE';
    trialDays?: number;
    periodDays?: number;
    adminEmail: string;
    adminPassword: string;
    organizationName?: string;
    warehouseName?: string;
    featureOverrides?: Record<string, boolean>;
    limitOverrides?: PlanLimits;
    initialPaymentAmount?: number;
    notes?: string;
}

export interface UpdateTenantInput {
    name?: string;
    status?: 'ACTIVE' | 'TRIAL' | 'PAST_DUE' | 'SUSPENDED';
    planCode?: string;
    planId?: string;
    featureOverrides?: Record<string, boolean | null>;
    limitOverrides?: Record<string, number | null>;
}

export interface ExtendSubscriptionInput {
    addDays?: number;
    setEndDate?: string;
    status?: 'ACTIVE' | 'TRIAL';
    planCode?: string;
    paymentAmount?: number;
    paymentCurrency?: string;
    paymentComment?: string;
    notes?: string;
}

const VALID_TENANT_STATUSES = new Set(['ACTIVE', 'TRIAL', 'PAST_DUE', 'SUSPENDED']);
const VALID_FEATURE_SET = new Set<string>(ALL_FEATURES);

const CYRILLIC_MAP: Record<string, string> = {
    а: 'a', б: 'b', в: 'v', г: 'h', ґ: 'g', д: 'd', е: 'e', є: 'ye', ж: 'zh',
    з: 'z', и: 'y', і: 'i', ї: 'yi', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n',
    о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts',
    ч: 'ch', ш: 'sh', щ: 'shch', ь: '', ю: 'yu', я: 'ya', ы: 'y', э: 'e', ё: 'yo', ъ: '',
};

export function slugifyTenantName(input: string): string {
    const transliterated = String(input || '')
        .toLowerCase()
        .split('')
        .map((ch) => (CYRILLIC_MAP[ch] !== undefined ? CYRILLIC_MAP[ch] : ch))
        .join('');

    const cleaned = transliterated
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60);

    return cleaned || `tenant-${Date.now().toString(36)}`;
}

function sanitizeFeatureOverrides(
    existing: Record<string, boolean>,
    patch: Record<string, boolean | null>
): Record<string, boolean> {
    const next: Record<string, boolean> = { ...existing };
    for (const [key, val] of Object.entries(patch)) {
        if (!VALID_FEATURE_SET.has(key)) continue;
        if (val === null || val === undefined) {
            delete next[key];
        } else {
            next[key] = Boolean(val);
        }
    }
    return next;
}

function sanitizeLimitOverrides(
    existing: Record<string, number | null>,
    patch: Record<string, number | null>
): Record<string, number | null> {
    const allowedKeys = new Set(['maxUsers', 'maxWarehouses', 'maxOrganizations', 'maxProducts']);
    const next: Record<string, number | null> = { ...existing };
    for (const [key, val] of Object.entries(patch)) {
        if (!allowedKeys.has(key)) continue;
        if (val === null || val === undefined || (val as any) === '') {
            delete next[key];
        } else {
            const num = Number(val);
            if (Number.isFinite(num) && num > 0) {
                next[key] = Math.floor(num);
            } else {
                next[key] = null;
            }
        }
    }
    return next;
}

export class SuperAdminService {
    /**
     * Optional bootstrap from environment variables on startup:
     * If SUPER_ADMIN_EMAIL is set, promotes that user (in default tenant) to super_admin.
     * If user does not exist yet and SUPER_ADMIN_PASSWORD is also set, creates it.
     */
    static async ensureSuperAdminFromEnv(): Promise<void> {
        const email = process.env.SUPER_ADMIN_EMAIL?.trim();
        if (!email) return;

        await runWithSystemContext(async () => {
            const existing = await pool.query(
                `SELECT id, role FROM "User" WHERE LOWER(email) = LOWER($1) ORDER BY "createdAt" ASC LIMIT 1`,
                [email]
            );

            if (existing.rows.length > 0) {
                if (existing.rows[0].role !== 'super_admin') {
                    await pool.query(
                        `UPDATE "User" SET role = 'super_admin', "updatedAt" = NOW() WHERE id = $1`,
                        [existing.rows[0].id]
                    );
                    console.log(`👑 Promoted ${email} to super_admin (from SUPER_ADMIN_EMAIL).`);
                }
                return;
            }

            const password = process.env.SUPER_ADMIN_PASSWORD?.trim();
            if (!password) return;

            const defaultTenant = await pool.query(
                `SELECT id FROM "Tenant" ORDER BY "isDefault" DESC, "createdAt" ASC LIMIT 1`
            );
            const tenantId = defaultTenant.rows[0]?.id;
            if (!tenantId) return;

            const hashed = await bcrypt.hash(password, 10);
            await pool.query(
                `INSERT INTO "User" (email, password, role, "visibleWarehouses", "visibleTerritories", "visiblePriceTypes", preferences, permissions, "tenantId")
                 VALUES ($1, $2, 'super_admin', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, $3)`,
                [email, hashed, tenantId]
            );
            console.log(`👑 Created super_admin user ${email} (from SUPER_ADMIN_EMAIL).`);
        });
    }

    static async listPlans() {
        return runWithSystemContext(async () => {
            const res = await pool.query(
                `SELECT id, code, name, "priceMonthly", currency, features, limits, "isActive", "createdAt", "updatedAt"
                 FROM "Plan"
                 ORDER BY "priceMonthly" ASC, code ASC`
            );
            return {
                plans: res.rows.map((p) => ({
                    ...p,
                    priceMonthly: Number(p.priceMonthly || 0),
                })),
                featureCatalog: ALL_FEATURES.map((key) => ({
                    key,
                    name: FEATURE_CATALOG[key].name,
                    description: FEATURE_CATALOG[key].description,
                })),
            };
        });
    }

    static async updatePlan(
        planId: string,
        data: {
            name?: string;
            priceMonthly?: number;
            features?: string[];
            limits?: PlanLimits;
            isActive?: boolean;
        }
    ) {
        const updated = await runWithSystemContext(async () => {
            const updates: string[] = [];
            const values: any[] = [];
            let idx = 1;

            if (data.name !== undefined && data.name.trim()) {
                updates.push(`name = $${idx++}`);
                values.push(data.name.trim());
            }
            if (data.priceMonthly !== undefined && Number.isFinite(Number(data.priceMonthly))) {
                updates.push(`"priceMonthly" = $${idx++}`);
                values.push(Number(data.priceMonthly));
            }
            if (Array.isArray(data.features)) {
                const cleanFeatures = ALL_FEATURES.filter((f) => data.features!.includes(f));
                updates.push(`features = $${idx++}::jsonb`);
                values.push(JSON.stringify(cleanFeatures));
            }
            if (data.limits !== undefined && typeof data.limits === 'object') {
                const normalized = computeEffectiveLimits(data.limits, {});
                updates.push(`limits = $${idx++}::jsonb`);
                values.push(JSON.stringify(normalized));
            }
            if (data.isActive !== undefined) {
                updates.push(`"isActive" = $${idx++}`);
                values.push(Boolean(data.isActive));
            }

            if (updates.length === 0) {
                throw new Error('No fields provided to update plan');
            }

            updates.push(`"updatedAt" = NOW()`);
            values.push(planId);

            const res = await pool.query(
                `UPDATE "Plan" SET ${updates.join(', ')} WHERE id = $${idx} RETURNING *`,
                values
            );
            return res.rows[0] || null;
        });

        if (!updated) return null;

        // Clear all cached tenant states so plan updates apply immediately
        invalidateTenantAccessCache();
        return {
            ...updated,
            priceMonthly: Number(updated.priceMonthly || 0),
        };
    }

    static async listTenants() {
        return runWithSystemContext(async () => {
            const res = await pool.query(`
                SELECT t.id, t.name, t.slug, t.status, t."planId", t."featureOverrides", t."limitOverrides",
                       t."isDefault", t."createdAt", t."updatedAt",
                       p.code as "planCode", p.name as "planName", p."priceMonthly" as "planPriceMonthly",
                       p.features as "planFeatures", p.limits as "planLimits",
                       s.id as "subscriptionId", s.status as "subscriptionStatus",
                       s."trialEndsAt", s."currentPeriodStart", s."currentPeriodEnd", s.notes as "subscriptionNotes",
                       (SELECT COUNT(*)::int FROM "User" u WHERE u."tenantId" = t.id) as "usersCount",
                       (SELECT COUNT(*)::int FROM "Warehouse" w WHERE w."tenantId" = t.id AND COALESCE(w."isDeleted", FALSE) = FALSE) as "warehousesCount",
                       (SELECT COUNT(*)::int FROM "Organization" o WHERE o."tenantId" = t.id) as "organizationsCount",
                       (SELECT COUNT(*)::int FROM "Product" pr WHERE pr."tenantId" = t.id AND COALESCE(pr."deleted", FALSE) = FALSE) as "productsCount",
                       (SELECT COUNT(*)::int FROM "Order" ord WHERE ord."tenantId" = t.id) as "ordersCount"
                FROM "Tenant" t
                LEFT JOIN "Plan" p ON t."planId" = p.id
                LEFT JOIN LATERAL (
                    SELECT id, status, "trialEndsAt", "currentPeriodStart", "currentPeriodEnd", notes
                    FROM "Subscription"
                    WHERE "tenantId" = t.id
                    ORDER BY "createdAt" DESC
                    LIMIT 1
                ) s ON TRUE
                ORDER BY t."isDefault" DESC, t."createdAt" DESC
            `);

            return res.rows.map((row) => {
                const effectiveFeatures = computeEffectiveFeatures(row.planFeatures, row.featureOverrides);
                const effectiveLimits = computeEffectiveLimits(row.planLimits, row.limitOverrides);
                const subscription = evaluateSubscriptionAccess({
                    tenantStatus: row.status,
                    subscriptionStatus: row.subscriptionStatus,
                    trialEndsAt: row.trialEndsAt,
                    currentPeriodEnd: row.currentPeriodEnd,
                });

                return {
                    id: row.id,
                    name: row.name,
                    slug: row.slug,
                    status: row.status,
                    effectiveStatus: subscription.isBlocked ? subscription.status : row.status,
                    isDefault: Boolean(row.isDefault),
                    createdAt: row.createdAt,
                    updatedAt: row.updatedAt,
                    plan: {
                        id: row.planId,
                        code: row.planCode || 'pro',
                        name: row.planName || 'Про / Дистрибуція',
                        priceMonthly: Number(row.planPriceMonthly || 0),
                        features: Array.isArray(row.planFeatures) ? row.planFeatures : [...ALL_FEATURES],
                        limits: row.planLimits || {},
                    },
                    featureOverrides: row.featureOverrides || {},
                    limitOverrides: row.limitOverrides || {},
                    effectiveFeatures,
                    effectiveLimits,
                    subscription: {
                        id: row.subscriptionId || null,
                        ...subscription,
                        currentPeriodStart: row.currentPeriodStart || null,
                        notes: row.subscriptionNotes || null,
                    },
                    usage: {
                        users: Number(row.usersCount || 0),
                        warehouses: Number(row.warehousesCount || 0),
                        organizations: Number(row.organizationsCount || 0),
                        products: Number(row.productsCount || 0),
                        orders: Number(row.ordersCount || 0),
                    },
                };
            });
        });
    }

    static async getOverview() {
        const [tenants, planData] = await Promise.all([
            this.listTenants(),
            this.listPlans(),
        ]);

        let activeCount = 0;
        let trialCount = 0;
        let suspendedCount = 0;
        let pastDueCount = 0;
        let totalUsers = 0;
        let estimatedMrr = 0;

        for (const t of tenants) {
            totalUsers += t.usage.users;
            if (t.subscription.isBlocked || t.status === 'SUSPENDED') {
                suspendedCount++;
            } else if (t.subscription.isPastDue || t.status === 'PAST_DUE') {
                pastDueCount++;
                estimatedMrr += t.plan.priceMonthly;
            } else if (t.status === 'TRIAL' || t.subscription.status === 'TRIAL') {
                trialCount++;
            } else {
                activeCount++;
                if (!t.isDefault) {
                    estimatedMrr += t.plan.priceMonthly;
                }
            }
        }

        return {
            stats: {
                totalTenants: tenants.length,
                activeCount,
                trialCount,
                pastDueCount,
                suspendedCount,
                totalUsers,
                estimatedMrr,
            },
            featureCatalog: planData.featureCatalog,
        };
    }

    static async getTenantDetails(tenantId: string) {
        const tenants = await this.listTenants();
        const tenant = tenants.find((t) => t.id === tenantId);
        if (!tenant) return null;

        const [users, payments] = await runWithSystemContext(async () => {
            const [usersRes, paymentsRes] = await Promise.all([
                pool.query(
                    `SELECT id, email, role, "createdAt", "updatedAt"
                     FROM "User"
                     WHERE "tenantId" = $1
                     ORDER BY CASE role WHEN 'super_admin' THEN 0 WHEN 'admin' THEN 1 WHEN 'manager' THEN 2 ELSE 3 END, email ASC`,
                    [tenantId]
                ),
                pool.query(
                    `SELECT id, amount, currency, status, provider, "paidAt", comment, "createdAt"
                     FROM "Payment"
                     WHERE "tenantId" = $1
                     ORDER BY COALESCE("paidAt", "createdAt") DESC
                     LIMIT 50`,
                    [tenantId]
                ),
            ]);
            return [usersRes.rows, paymentsRes.rows];
        });

        return {
            ...tenant,
            users,
            payments: payments.map((p) => ({
                ...p,
                amount: Number(p.amount || 0),
            })),
        };
    }

    /**
     * Atomically provisions a brand new SaaS tenant with its subscription, default Organization,
     * default Warehouse, default 'standard' PriceType, default Cashbox, DocumentLock, BackupSettings,
     * and first tenant admin user.
     */
    static async provisionTenant(input: ProvisionTenantInput) {
        const cleanName = String(input.name || '').trim();
        const cleanEmail = String(input.adminEmail || '').trim().toLowerCase();
        const cleanPassword = String(input.adminPassword || '');

        if (!cleanName) throw new Error('Назва компанії є обовʼязковою');
        if (!cleanEmail || !cleanEmail.includes('@')) throw new Error('Вкажіть коректний email адміністратора');
        if (cleanPassword.length < 6) throw new Error('Пароль має містити щонайменше 6 символів');

        const baseSlug = slugifyTenantName(input.slug || cleanName);
        const planCode = String(input.planCode || 'business').trim().toLowerCase();
        const initialStatus: 'TRIAL' | 'ACTIVE' = input.status === 'ACTIVE' ? 'ACTIVE' : 'TRIAL';
        const trialDays = Math.max(1, Math.min(365, Number(input.trialDays ?? 14)));
        const periodDays = Math.max(1, Math.min(3650, Number(input.periodDays ?? 30)));

        const hashedPassword = await bcrypt.hash(cleanPassword, 10);
        const cleanFeatureOverrides = input.featureOverrides
            ? sanitizeFeatureOverrides({}, input.featureOverrides)
            : {};
        const cleanLimitOverrides = input.limitOverrides
            ? sanitizeLimitOverrides({}, input.limitOverrides)
            : {};

        const client = await rawPool.connect();
        try {
            await client.query('BEGIN');
            await client.query(`SELECT set_config('app.bypass_rls', 'true', true)`);

            // 1. Resolve Plan
            const planRes = await client.query(
                `SELECT id, code, name, features, limits FROM "Plan" WHERE code = $1 LIMIT 1`,
                [planCode]
            );
            if (planRes.rows.length === 0) {
                throw new Error(`Тарифний план "${planCode}" не знайдено`);
            }
            const plan = planRes.rows[0];

            // 2. Ensure unique slug
            let finalSlug = baseSlug;
            const slugCheck = await client.query(`SELECT 1 FROM "Tenant" WHERE slug = $1 LIMIT 1`, [finalSlug]);
            if (slugCheck.rows.length > 0) {
                finalSlug = `${baseSlug}-${Math.floor(100 + Math.random() * 900)}`;
            }

            // 3. Create Tenant
            const tenantRes = await client.query(
                `INSERT INTO "Tenant" ("name", "slug", "status", "planId", "featureOverrides", "limitOverrides", "isDefault")
                 VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, FALSE)
                 RETURNING *`,
                [
                    cleanName,
                    finalSlug,
                    initialStatus,
                    plan.id,
                    JSON.stringify(cleanFeatureOverrides),
                    JSON.stringify(cleanLimitOverrides),
                ]
            );
            const tenant = tenantRes.rows[0];
            const tenantId: string = tenant.id;

            // 4. Create Subscription
            const now = new Date();
            const trialEndsAt =
                initialStatus === 'TRIAL'
                    ? new Date(now.getTime() + trialDays * 24 * 60 * 60 * 1000)
                    : null;
            const currentPeriodEnd =
                initialStatus === 'ACTIVE'
                    ? new Date(now.getTime() + periodDays * 24 * 60 * 60 * 1000)
                    : trialEndsAt;

            const subRes = await client.query(
                `INSERT INTO "Subscription" ("tenantId", "planId", "status", "trialEndsAt", "currentPeriodStart", "currentPeriodEnd", "notes")
                 VALUES ($1, $2, $3, $4, $5, $6, $7)
                 RETURNING *`,
                [
                    tenantId,
                    plan.id,
                    initialStatus,
                    trialEndsAt,
                    now,
                    currentPeriodEnd,
                    input.notes || null,
                ]
            );
            const subscription = subRes.rows[0];

            // Optional initial payment record
            if (input.initialPaymentAmount && Number(input.initialPaymentAmount) > 0) {
                await client.query(
                    `INSERT INTO "Payment" ("tenantId", "subscriptionId", "amount", "currency", "status", "provider", "paidAt", "comment")
                     VALUES ($1, $2, $3, 'UAH', 'PAID', 'MANUAL', NOW(), $4)`,
                    [
                        tenantId,
                        subscription.id,
                        Number(input.initialPaymentAmount),
                        input.notes || 'Початкова оплата підписки',
                    ]
                );
            }

            // 5. Switch session tenant context and auto-seed starter workspace data
            await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId]);

            const effectiveFeatures = computeEffectiveFeatures(plan.features, cleanFeatureOverrides);
            const defaultSalesTypes = effectiveFeatures.includes('vat_accounting')
                ? ['Готівковий', 'р/р ФОП', 'з ПДВ']
                : ['Готівковий', 'р/р ФОП'];

            const orgName = String(input.organizationName || cleanName).trim();
            const orgRes = await client.query(
                `INSERT INTO "Organization" ("name", "fullDetails", "salesTypes", "vatCostCoefficient", "requisites", "isDefault", "tenantId", "createdAt", "updatedAt")
                 VALUES ($1, $2, $3::jsonb, 1.0, '{}'::jsonb, TRUE, $4, NOW(), NOW())
                 RETURNING id`,
                [orgName, orgName, JSON.stringify(defaultSalesTypes), tenantId]
            );
            const orgId: string = orgRes.rows[0].id;

            const warehouseName = String(input.warehouseName || 'Основний склад').trim();
            const whRes = await client.query(
                `INSERT INTO "Warehouse" ("name", "address", "organizationId", "tenantId")
                 VALUES ($1, '', $2, $3)
                 RETURNING id`,
                [warehouseName, orgId, tenantId]
            );
            const warehouseId: string = whRes.rows[0].id;

            await client.query(
                `INSERT INTO "PriceType" ("name", "slug", "currency", "isVat", "tenantId")
                 VALUES ('Стандартна', 'standard', 'UAH', FALSE, $1)`,
                [tenantId]
            );

            await client.query(
                `INSERT INTO "Cashbox" ("name", "type", "currency", "organizationId", "tenantId")
                 VALUES ('Основна каса', 'CASH', 'UAH', $1, $2)`,
                [orgId, tenantId]
            );

            await client.query(
                `INSERT INTO "DocumentLock" ("id", "isLocked", "tenantId")
                 VALUES ($1, FALSE, $2)
                 ON CONFLICT ("id") DO NOTHING`,
                [getDocumentLockId(tenantId), tenantId]
            );

            await client.query(
                `INSERT INTO "BackupSettings" ("id", "telegramBotToken", "telegramChatId", "tenantId", "updatedAt")
                 VALUES ($1, '', '', $2, NOW())
                 ON CONFLICT ("id") DO NOTHING`,
                [`telegram:${tenantId}`, tenantId]
            );

            // 6. Create Tenant Admin user (note: legacy User.organizationId column is INTEGER and unused; leave NULL)
            const userRes = await client.query(
                `INSERT INTO "User" ("email", "password", "role", "warehouseId", "visibleWarehouses", "visibleTerritories", "visiblePriceTypes", "preferences", "permissions", "tenantId")
                 VALUES ($1, $2, 'admin', $3, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, $4)
                 RETURNING id, email, role`,
                [cleanEmail, hashedPassword, warehouseId, tenantId]
            );

            await client.query('COMMIT');
            invalidateTenantAccessCache(tenantId);

            return {
                tenant,
                subscription,
                adminUser: userRes.rows[0],
                seeded: {
                    organizationId: orgId,
                    warehouseId,
                },
            };
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    static async updateTenant(tenantId: string, input: UpdateTenantInput) {
        const result = await runWithSystemContext(async () => {
            const currentRes = await pool.query(
                `SELECT id, name, status, "planId", "featureOverrides", "limitOverrides"
                 FROM "Tenant" WHERE id = $1`,
                [tenantId]
            );
            if (currentRes.rows.length === 0) return null;
            const current = currentRes.rows[0];

            const updates: string[] = [];
            const values: any[] = [];
            let idx = 1;

            if (input.name !== undefined && input.name.trim()) {
                updates.push(`name = $${idx++}`);
                values.push(input.name.trim());
            }

            let newStatus: string | undefined;
            if (input.status !== undefined) {
                const upper = String(input.status).toUpperCase();
                if (!VALID_TENANT_STATUSES.has(upper)) {
                    throw new Error(`Невірний статус тенанта: ${input.status}`);
                }
                newStatus = upper;
                updates.push(`status = $${idx++}`);
                values.push(upper);
            }

            let resolvedPlanId: string | undefined;
            if (input.planCode) {
                const pRes = await pool.query(`SELECT id FROM "Plan" WHERE code = $1 LIMIT 1`, [
                    input.planCode.trim().toLowerCase(),
                ]);
                if (pRes.rows.length === 0) throw new Error(`План "${input.planCode}" не знайдено`);
                resolvedPlanId = pRes.rows[0].id;
            } else if (input.planId) {
                resolvedPlanId = input.planId;
            }

            if (resolvedPlanId) {
                updates.push(`"planId" = $${idx++}`);
                values.push(resolvedPlanId);
            }

            if (input.featureOverrides !== undefined) {
                const merged = sanitizeFeatureOverrides(
                    current.featureOverrides || {},
                    input.featureOverrides
                );
                updates.push(`"featureOverrides" = $${idx++}::jsonb`);
                values.push(JSON.stringify(merged));
            }

            if (input.limitOverrides !== undefined) {
                const mergedLimits = sanitizeLimitOverrides(
                    current.limitOverrides || {},
                    input.limitOverrides
                );
                updates.push(`"limitOverrides" = $${idx++}::jsonb`);
                values.push(JSON.stringify(mergedLimits));
            }

            if (updates.length > 0) {
                updates.push(`"updatedAt" = NOW()`);
                values.push(tenantId);
                await pool.query(
                    `UPDATE "Tenant" SET ${updates.join(', ')} WHERE id = $${idx}`,
                    values
                );
            }

            // Keep latest subscription status/plan aligned when changed from SuperAdmin
            if (newStatus || resolvedPlanId) {
                const subRes = await pool.query(
                    `SELECT id FROM "Subscription" WHERE "tenantId" = $1 ORDER BY "createdAt" DESC LIMIT 1`,
                    [tenantId]
                );
                if (subRes.rows.length > 0) {
                    const subUpdates: string[] = [];
                    const subVals: any[] = [];
                    let sIdx = 1;
                    if (newStatus) {
                        subUpdates.push(`status = $${sIdx++}`);
                        subVals.push(newStatus);
                    }
                    if (resolvedPlanId) {
                        subUpdates.push(`"planId" = $${sIdx++}`);
                        subVals.push(resolvedPlanId);
                    }
                    subUpdates.push(`"updatedAt" = NOW()`);
                    subVals.push(subRes.rows[0].id);
                    await pool.query(
                        `UPDATE "Subscription" SET ${subUpdates.join(', ')} WHERE id = $${sIdx}`,
                        subVals
                    );
                }
            }

            return true;
        });

        if (!result) return null;

        invalidateTenantAccessCache(tenantId);
        return this.getTenantDetails(tenantId);
    }

    static async extendSubscription(tenantId: string, input: ExtendSubscriptionInput) {
        const client = await rawPool.connect();
        try {
            await client.query('BEGIN');
            await client.query(`SELECT set_config('app.bypass_rls', 'true', true)`);

            const tenantRes = await client.query(
                `SELECT id, "planId" FROM "Tenant" WHERE id = $1 FOR UPDATE`,
                [tenantId]
            );
            if (tenantRes.rows.length === 0) {
                await client.query('ROLLBACK');
                return null;
            }

            let targetPlanId: string | null = tenantRes.rows[0].planId;
            if (input.planCode) {
                const pRes = await client.query(`SELECT id FROM "Plan" WHERE code = $1 LIMIT 1`, [
                    input.planCode.trim().toLowerCase(),
                ]);
                if (pRes.rows.length === 0) {
                    throw new Error(`План "${input.planCode}" не знайдено`);
                }
                targetPlanId = pRes.rows[0].id;
            }

            const targetStatus: 'ACTIVE' | 'TRIAL' = input.status === 'TRIAL' ? 'TRIAL' : 'ACTIVE';

            const subRes = await client.query(
                `SELECT * FROM "Subscription" WHERE "tenantId" = $1 ORDER BY "createdAt" DESC LIMIT 1`,
                [tenantId]
            );

            const now = new Date();
            let newEndDate: Date;

            if (input.setEndDate) {
                newEndDate = new Date(input.setEndDate);
                if (isNaN(newEndDate.getTime())) {
                    throw new Error('Невірний формат дати завершення підписки');
                }
            } else {
                const daysToAdd = Math.max(1, Math.min(3650, Number(input.addDays ?? 30)));
                const existingEndRaw = subRes.rows[0]?.currentPeriodEnd || subRes.rows[0]?.trialEndsAt;
                const existingEnd = existingEndRaw ? new Date(existingEndRaw) : null;
                const baseDate =
                    existingEnd && !isNaN(existingEnd.getTime()) && existingEnd > now
                        ? existingEnd
                        : now;
                newEndDate = new Date(baseDate.getTime() + daysToAdd * 24 * 60 * 60 * 1000);
            }

            let subscriptionId: string;
            if (subRes.rows.length > 0) {
                subscriptionId = subRes.rows[0].id;
                await client.query(
                    `UPDATE "Subscription"
                     SET status = $1,
                         "planId" = $2,
                         "trialEndsAt" = CASE WHEN $1 = 'TRIAL' THEN $3 ELSE "trialEndsAt" END,
                         "currentPeriodEnd" = $3,
                         notes = COALESCE($4, notes),
                         "updatedAt" = NOW()
                     WHERE id = $5`,
                    [targetStatus, targetPlanId, newEndDate, input.notes ?? null, subscriptionId]
                );
            } else {
                const insertedSub = await client.query(
                    `INSERT INTO "Subscription" ("tenantId", "planId", "status", "trialEndsAt", "currentPeriodStart", "currentPeriodEnd", "notes")
                     VALUES ($1, $2, $3, $4, NOW(), $5, $6)
                     RETURNING id`,
                    [
                        tenantId,
                        targetPlanId,
                        targetStatus,
                        targetStatus === 'TRIAL' ? newEndDate : null,
                        newEndDate,
                        input.notes ?? null,
                    ]
                );
                subscriptionId = insertedSub.rows[0].id;
            }

            await client.query(
                `UPDATE "Tenant" SET status = $1, "planId" = $2, "updatedAt" = NOW() WHERE id = $3`,
                [targetStatus, targetPlanId, tenantId]
            );

            if (input.paymentAmount !== undefined && Number(input.paymentAmount) > 0) {
                await client.query(
                    `INSERT INTO "Payment" ("tenantId", "subscriptionId", "amount", "currency", "status", "provider", "paidAt", "comment")
                     VALUES ($1, $2, $3, $4, 'PAID', 'MANUAL', NOW(), $5)`,
                    [
                        tenantId,
                        subscriptionId,
                        Number(input.paymentAmount),
                        input.paymentCurrency || 'UAH',
                        input.paymentComment || `Подовження підписки до ${newEndDate.toISOString().slice(0, 10)}`,
                    ]
                );
            }

            await client.query('COMMIT');
            invalidateTenantAccessCache(tenantId);
            return this.getTenantDetails(tenantId);
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    static async resetTenantUserPassword(tenantId: string, userId: string, newPassword: string) {
        if (!newPassword || newPassword.length < 6) {
            throw new Error('Новий пароль має містити щонайменше 6 символів');
        }
        const hashed = await bcrypt.hash(newPassword, 10);

        return runWithSystemContext(async () => {
            const res = await pool.query(
                `UPDATE "User" SET password = $1, "updatedAt" = NOW()
                 WHERE id = $2 AND "tenantId" = $3
                 RETURNING id, email, role`,
                [hashed, userId, tenantId]
            );
            return res.rows[0] || null;
        });
    }
}
