import { Response, NextFunction } from 'express';
import pool from '../db.js';
import { AuthRequest } from './auth.js';
import { FEATURE_CATALOG, FeatureKey } from '../constants/features.js';
import {
    getTenantAccessState,
    hasTenantFeature,
    PlanLimits,
} from '../services/tenantAccessService.js';

export type PlanLimitResource = 'users' | 'warehouses' | 'organizations' | 'products';

const RESOURCE_CONFIG: Record<
    PlanLimitResource,
    {
        limitKey: keyof PlanLimits;
        labelUk: string;
        countSql: string;
    }
> = {
    users: {
        limitKey: 'maxUsers',
        labelUk: 'користувачів',
        countSql: `SELECT COUNT(*)::int as cnt FROM "User"`,
    },
    warehouses: {
        limitKey: 'maxWarehouses',
        labelUk: 'складів',
        countSql: `SELECT COUNT(*)::int as cnt FROM "Warehouse" WHERE COALESCE("isDeleted", FALSE) = FALSE`,
    },
    organizations: {
        limitKey: 'maxOrganizations',
        labelUk: 'організацій',
        countSql: `SELECT COUNT(*)::int as cnt FROM "Organization"`,
    },
    products: {
        limitKey: 'maxProducts',
        labelUk: 'товарів',
        countSql: `SELECT COUNT(*)::int as cnt FROM "Product" WHERE COALESCE("deleted", FALSE) = FALSE`,
    },
};

/**
 * Checks whether the current request's tenant has a specific feature enabled.
 * Always passes for super_admin.
 */
export async function isFeatureEnabledForRequest(
    req: AuthRequest,
    feature: FeatureKey
): Promise<boolean> {
    const role = String(req.user?.role || '').toLowerCase();
    if (role === 'super_admin') return true;

    if (Array.isArray(req.user?.tenantFeatures)) {
        return hasTenantFeature(req.user.tenantFeatures, feature);
    }

    const tenantId = req.user?.tenantId;
    if (!tenantId) return true;

    const access = await getTenantAccessState(tenantId);
    if (!access) return true;
    return hasTenantFeature(access.features, feature);
}

/**
 * Express middleware that enforces a pluggable module (Feature Flag) on an endpoint or router.
 * Returns HTTP 403 with structured code `FEATURE_DISABLED` for Web, Desktop, and Mobile clients.
 */
export const requireFeature = (feature: FeatureKey) => {
    return async (req: AuthRequest, res: Response, next: NextFunction) => {
        try {
            if (!req.user) {
                return res.status(401).json({ error: 'Unauthorized' });
            }

            const enabled = await isFeatureEnabledForRequest(req, feature);
            if (!enabled) {
                const meta = FEATURE_CATALOG[feature];
                return res.status(403).json({
                    code: 'FEATURE_DISABLED',
                    feature,
                    featureName: meta?.name || feature,
                    error: `Модуль «${meta?.name || feature}» не підключений у вашому тарифному плані.`,
                });
            }

            return next();
        } catch (error) {
            console.error(`Feature check failed (${feature}):`, error);
            return res.status(500).json({ error: 'Failed to verify module access' });
        }
    };
};

/**
 * Express middleware that enforces numeric plan limits (maxUsers, maxWarehouses, maxOrganizations, maxProducts)
 * before creating a new resource. Always bypassed for super_admin.
 */
export const checkPlanLimit = (resource: PlanLimitResource) => {
    return async (req: AuthRequest, res: Response, next: NextFunction) => {
        try {
            if (!req.user) {
                return res.status(401).json({ error: 'Unauthorized' });
            }

            const role = String(req.user.role || '').toLowerCase();
            if (role === 'super_admin') {
                return next();
            }

            const cfg = RESOURCE_CONFIG[resource];
            let limits: PlanLimits | undefined = req.user.tenantLimits;

            if (!limits && req.user.tenantId) {
                const access = await getTenantAccessState(req.user.tenantId);
                limits = access?.limits;
            }

            const maxAllowed = limits ? limits[cfg.limitKey] : null;
            if (maxAllowed === null || maxAllowed === undefined || maxAllowed <= 0) {
                return next();
            }

            // Query runs inside RLS tenant context so COUNT(*) automatically scopes to current tenant
            const countRes = await pool.query(cfg.countSql);
            const currentCount = Number(countRes.rows[0]?.cnt ?? 0);

            if (currentCount >= maxAllowed) {
                return res.status(403).json({
                    code: 'PLAN_LIMIT_REACHED',
                    resource,
                    limit: maxAllowed,
                    current: currentCount,
                    error: `Досягнуто ліміт тарифу: максимум ${maxAllowed} ${cfg.labelUk}. Оновіть тарифний план для розширення ліміту.`,
                });
            }

            return next();
        } catch (error) {
            console.error(`Plan limit check failed (${resource}):`, error);
            return res.status(500).json({ error: 'Failed to verify plan limits' });
        }
    };
};
