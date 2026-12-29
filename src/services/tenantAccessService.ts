import pool from '../db.js';
import { runWithSystemContext } from '../context/tenantContext.js';
import { ALL_FEATURES, FeatureKey } from '../constants/features.js';

export type PlanLimits = {
    maxUsers?: number | null;
    maxWarehouses?: number | null;
    maxOrganizations?: number | null;
    maxProducts?: number | null;
};

export type SubscriptionBlockCode = 'TENANT_SUSPENDED' | 'SUBSCRIPTION_EXPIRED' | null;

export interface TenantSubscriptionInfo {
    status: string;
    trialEndsAt: string | null;
    currentPeriodEnd: string | null;
    daysRemaining: number | null;
    isPastDue: boolean;
    isExpiringSoon: boolean;
    isBlocked: boolean;
    blockCode: SubscriptionBlockCode;
    blockMessage: string | null;
}

export interface TenantAccessState {
    tenantId: string;
    name: string;
    slug: string;
    status: string;
    planCode: string;
    planName: string;
    features: FeatureKey[];
    limits: PlanLimits;
    subscription: TenantSubscriptionInfo;
}

const GRACE_PERIOD_DAYS = 7;
const EXPIRING_SOON_DAYS = 5;
const CACHE_TTL_MS = 15_000;

interface CacheEntry {
    value: TenantAccessState | null;
    expiresAt: number;
}

const accessCache = new Map<string, CacheEntry>();

export function invalidateTenantAccessCache(tenantId?: string | null): void {
    if (!tenantId) {
        accessCache.clear();
        return;
    }
    accessCache.delete(tenantId);
}

export function computeEffectiveFeatures(
    planFeatures: unknown,
    featureOverrides: unknown
): FeatureKey[] {
    const enabled = new Set<string>(
        Array.isArray(planFeatures) ? planFeatures.map(String) : [...ALL_FEATURES]
    );

    if (featureOverrides && typeof featureOverrides === 'object' && !Array.isArray(featureOverrides)) {
        for (const [key, val] of Object.entries(featureOverrides as Record<string, unknown>)) {
            if (val === true) enabled.add(key);
            if (val === false) enabled.delete(key);
        }
    }

    return ALL_FEATURES.filter((f) => enabled.has(f));
}

export function computeEffectiveLimits(
    planLimits: unknown,
    limitOverrides: unknown
): PlanLimits {
    const base =
        planLimits && typeof planLimits === 'object' && !Array.isArray(planLimits)
            ? (planLimits as Record<string, unknown>)
            : {};
    const over =
        limitOverrides && typeof limitOverrides === 'object' && !Array.isArray(limitOverrides)
            ? (limitOverrides as Record<string, unknown>)
            : {};

    const merged: Record<string, unknown> = { ...base, ...over };

    const normalizeLimit = (val: unknown): number | null => {
        if (val === null || val === undefined || val === '') return null;
        const num = Number(val);
        if (!Number.isFinite(num) || num <= 0) return null;
        return Math.floor(num);
    };

    return {
        maxUsers: normalizeLimit(merged.maxUsers),
        maxWarehouses: normalizeLimit(merged.maxWarehouses),
        maxOrganizations: normalizeLimit(merged.maxOrganizations),
        maxProducts: normalizeLimit(merged.maxProducts),
    };
}

export function evaluateSubscriptionAccess(params: {
    tenantStatus?: string | null;
    subscriptionStatus?: string | null;
    trialEndsAt?: string | Date | null;
    currentPeriodEnd?: string | Date | null;
    now?: Date;
}): TenantSubscriptionInfo {
    const now = params.now || new Date();
    const tenantStatus = String(params.tenantStatus || 'ACTIVE').toUpperCase();
    const subStatus = String(params.subscriptionStatus || tenantStatus || 'ACTIVE').toUpperCase();

    const trialEndsDate = params.trialEndsAt ? new Date(params.trialEndsAt) : null;
    const periodEndDate = params.currentPeriodEnd ? new Date(params.currentPeriodEnd) : null;

    const trialEndsIso = trialEndsDate && !isNaN(trialEndsDate.getTime()) ? trialEndsDate.toISOString() : null;
    const periodEndIso = periodEndDate && !isNaN(periodEndDate.getTime()) ? periodEndDate.toISOString() : null;

    if (tenantStatus === 'SUSPENDED' || subStatus === 'SUSPENDED' || subStatus === 'CANCELLED') {
        return {
            status: 'SUSPENDED',
            trialEndsAt: trialEndsIso,
            currentPeriodEnd: periodEndIso,
            daysRemaining: 0,
            isPastDue: false,
            isExpiringSoon: false,
            isBlocked: true,
            blockCode: 'TENANT_SUSPENDED',
            blockMessage: 'Доступ організації призупинено. Зверніться до адміністратора або поновіть підписку.',
        };
    }

    const relevantEnd =
        subStatus === 'TRIAL' || tenantStatus === 'TRIAL'
            ? trialEndsDate || periodEndDate
            : periodEndDate;

    let daysRemaining: number | null = null;
    if (relevantEnd && !isNaN(relevantEnd.getTime())) {
        const diffMs = relevantEnd.getTime() - now.getTime();
        daysRemaining = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
    }

    // Expired trial blocks immediately
    if ((subStatus === 'TRIAL' || tenantStatus === 'TRIAL') && daysRemaining !== null && daysRemaining <= 0) {
        return {
            status: 'EXPIRED',
            trialEndsAt: trialEndsIso,
            currentPeriodEnd: periodEndIso,
            daysRemaining: 0,
            isPastDue: false,
            isExpiringSoon: false,
            isBlocked: true,
            blockCode: 'SUBSCRIPTION_EXPIRED',
            blockMessage: 'Термін пробного періоду завершився. Оберіть тарифний план для продовження роботи.',
        };
    }

    // Active / Past due period end handling (with grace period before hard lock)
    if (daysRemaining !== null && daysRemaining <= 0) {
        const overdueDays = Math.abs(daysRemaining);
        if (overdueDays > GRACE_PERIOD_DAYS) {
            return {
                status: 'EXPIRED',
                trialEndsAt: trialEndsIso,
                currentPeriodEnd: periodEndIso,
                daysRemaining: 0,
                isPastDue: true,
                isExpiringSoon: false,
                isBlocked: true,
                blockCode: 'SUBSCRIPTION_EXPIRED',
                blockMessage: 'Термін дії підписки завершився. Поновіть оплату для відновлення доступу.',
            };
        }

        return {
            status: 'PAST_DUE',
            trialEndsAt: trialEndsIso,
            currentPeriodEnd: periodEndIso,
            daysRemaining: 0,
            isPastDue: true,
            isExpiringSoon: true,
            isBlocked: false,
            blockCode: null,
            blockMessage: null,
        };
    }

    const isPastDue = tenantStatus === 'PAST_DUE' || subStatus === 'PAST_DUE';
    const isExpiringSoon =
        isPastDue || (daysRemaining !== null && daysRemaining > 0 && daysRemaining <= EXPIRING_SOON_DAYS);

    return {
        status: isPastDue ? 'PAST_DUE' : subStatus,
        trialEndsAt: trialEndsIso,
        currentPeriodEnd: periodEndIso,
        daysRemaining,
        isPastDue,
        isExpiringSoon,
        isBlocked: false,
        blockCode: null,
        blockMessage: null,
    };
}

export async function getTenantAccessState(
    tenantId: string | null | undefined,
    options?: { skipCache?: boolean }
): Promise<TenantAccessState | null> {
    if (!tenantId) return null;

    if (!options?.skipCache) {
        const cached = accessCache.get(tenantId);
        if (cached && cached.expiresAt > Date.now()) {
            return cached.value;
        }
    }

    const row = await runWithSystemContext(async () => {
        const res = await pool.query(
            `SELECT t.id as "tenantId",
                    t.name as "tenantName",
                    t.slug as "tenantSlug",
                    t.status as "tenantStatus",
                    t."featureOverrides" as "tenantFeatureOverrides",
                    t."limitOverrides" as "tenantLimitOverrides",
                    p.code as "planCode",
                    p.name as "planName",
                    p.features as "planFeatures",
                    p.limits as "planLimits",
                    s.status as "subscriptionStatus",
                    s."trialEndsAt",
                    s."currentPeriodEnd"
             FROM "Tenant" t
             LEFT JOIN "Plan" p ON t."planId" = p.id
             LEFT JOIN LATERAL (
                 SELECT status, "trialEndsAt", "currentPeriodEnd"
                 FROM "Subscription"
                 WHERE "tenantId" = t.id
                 ORDER BY "createdAt" DESC
                 LIMIT 1
             ) s ON TRUE
             WHERE t.id = $1`,
            [tenantId]
        );
        return res.rows[0] || null;
    });

    if (!row) {
        accessCache.set(tenantId, { value: null, expiresAt: Date.now() + CACHE_TTL_MS });
        return null;
    }

    const features = computeEffectiveFeatures(row.planFeatures, row.tenantFeatureOverrides);
    const limits = computeEffectiveLimits(row.planLimits, row.tenantLimitOverrides);
    const subscription = evaluateSubscriptionAccess({
        tenantStatus: row.tenantStatus,
        subscriptionStatus: row.subscriptionStatus,
        trialEndsAt: row.trialEndsAt,
        currentPeriodEnd: row.currentPeriodEnd,
    });

    const state: TenantAccessState = {
        tenantId: row.tenantId,
        name: row.tenantName,
        slug: row.tenantSlug,
        status: subscription.isBlocked ? subscription.status : row.tenantStatus || 'ACTIVE',
        planCode: row.planCode || 'pro',
        planName: row.planName || 'Про / Дистрибуція',
        features,
        limits,
        subscription,
    };

    accessCache.set(tenantId, { value: state, expiresAt: Date.now() + CACHE_TTL_MS });
    return state;
}

export function hasTenantFeature(
    features: FeatureKey[] | undefined | null,
    feature: FeatureKey
): boolean {
    if (!Array.isArray(features)) return true;
    return features.includes(feature);
}
