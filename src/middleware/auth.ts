import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import pool from '../db.js';
import { getJwtSecret } from '../utils/jwtSecret.js';
import { runWithSystemContext, runWithTenantContext } from '../context/tenantContext.js';
import { getTenantAccessState } from '../services/tenantAccessService.js';

dotenv.config();

const ADMIN_SECRET = process.env.ADMIN_SECRET; // Legacy support if needed

export interface AuthRequest extends Request {
    user?: any;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolveDefaultTenantId(): Promise<string | null> {
    return runWithSystemContext(async () => {
        const res = await pool.query(
            `SELECT id FROM "Tenant" ORDER BY "isDefault" DESC, "createdAt" ASC LIMIT 1`
        );
        return res.rows[0]?.id || null;
    });
}

async function enrichDecodedUser(decoded: any): Promise<any> {
    if (decoded && decoded.id) {
        const dbRes = await runWithSystemContext(() =>
            pool.query(
                `SELECT u.role, u."warehouseId", u."counterpartyId", u."tenantId",
                        u."visibleWarehouses", u."visibleTerritories", u."visiblePriceTypes", u.permissions
                 FROM "User" u
                 WHERE u.id = $1`,
                [decoded.id]
            )
        );
        if (dbRes.rowCount && dbRes.rowCount > 0) {
            const row = dbRes.rows[0];
            decoded.role = row.role;
            decoded.warehouseId = row.warehouseId;
            decoded.counterpartyId = row.counterpartyId || null;
            decoded.tenantId = row.tenantId || decoded.tenantId || null;
            decoded.visibleWarehouses = row.visibleWarehouses || [];
            decoded.visibleTerritories = row.visibleTerritories || [];
            decoded.visiblePriceTypes = row.visiblePriceTypes || [];
            decoded.permissions = row.permissions || {};
        }
    }

    if (!decoded.tenantId) {
        decoded.tenantId = await resolveDefaultTenantId();
    }

    const accessState = await getTenantAccessState(decoded.tenantId);
    if (accessState) {
        decoded.tenantStatus = accessState.status;
        decoded.tenantName = accessState.name;
        decoded.tenantSlug = accessState.slug;
        decoded.tenantFeatures = accessState.features;
        decoded.tenantLimits = accessState.limits;
        decoded.subscription = accessState.subscription;
    } else {
        decoded.tenantStatus = 'ACTIVE';
    }

    if (decoded && decoded.warehouseId && !UUID_REGEX.test(String(decoded.warehouseId))) {
        decoded.warehouseId = null;
    }

    decoded.visibleWarehouses = decoded.visibleWarehouses || [];
    decoded.visibleTerritories = decoded.visibleTerritories || [];
    decoded.visiblePriceTypes = decoded.visiblePriceTypes || [];
    decoded.permissions = decoded.permissions || {};
    return decoded;
}

function sendSubscriptionBlockedResponse(res: Response, decoded: any) {
    const sub = decoded.subscription;
    const code = sub?.blockCode || 'TENANT_SUSPENDED';
    const message =
        sub?.blockMessage || 'Доступ організації призупинено. Перевірте статус підписки.';
    return res.status(402).json({
        code,
        error: message,
        subscription: sub || null,
    });
}

function isUserBlockedBySubscription(decoded: any): boolean {
    const role = String(decoded?.role || '').toLowerCase();
    if (role === 'super_admin') return false;
    if (decoded?.subscription?.isBlocked) return true;
    return decoded?.tenantStatus === 'SUSPENDED' || decoded?.tenantStatus === 'EXPIRED';
}

export const adminAuth = async (req: AuthRequest, res: Response, next: NextFunction) => {
    let token: string | undefined;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.split(' ')[1];
    } else if (req.query.token && typeof req.query.token === 'string') {
        token = req.query.token;
    }

    if (token) {
        try {
            const decoded = await enrichDecodedUser(jwt.verify(token, getJwtSecret()) as any);
            const role = String(decoded.role || '').toLowerCase();

            if (isUserBlockedBySubscription(decoded)) {
                return sendSubscriptionBlockedResponse(res, decoded);
            }

            if (role === 'admin' || role === 'manager' || role === 'super_admin') {
                req.user = decoded;
                return runWithTenantContext(
                    {
                        tenantId: decoded.tenantId || null,
                        bypassRls: false,
                        userId: decoded.id ?? null,
                        role: decoded.role ?? null,
                    },
                    () => next()
                );
            }
        } catch (e: any) {
            if (e?.name !== 'JsonWebTokenError' && e?.name !== 'TokenExpiredError') {
                console.error('adminAuth verification/enrichment error:', e);
            }
            // Invalid token, continue to secret check
        }
    }

    // Legacy admin secret fallback
    const secret = req.headers['x-admin-secret'];
    if (secret && ADMIN_SECRET && secret === ADMIN_SECRET) {
        const defaultTenantId = await resolveDefaultTenantId();
        const accessState = await getTenantAccessState(defaultTenantId);
        req.user = {
            role: 'admin',
            tenantId: defaultTenantId,
            tenantFeatures: accessState?.features,
            tenantLimits: accessState?.limits,
            subscription: accessState?.subscription,
            warehouseId: null,
            visibleWarehouses: [],
            permissions: {},
        };
        return runWithTenantContext(
            { tenantId: defaultTenantId, bypassRls: false, userId: null, role: 'admin' },
            () => next()
        );
    }

    return res.status(403).json({ error: 'Access denied. Valid token or admin secret required.' });
};

const createUserAuth = (options: { allowSuspended: boolean }) => {
    return async (req: AuthRequest, res: Response, next: NextFunction) => {
        let token: string | undefined = '';
        const authHeader = req.headers.authorization;

        if (authHeader && authHeader.startsWith('Bearer ')) {
            token = authHeader.split(' ')[1];
        } else if (req.query.token && typeof req.query.token === 'string') {
            token = req.query.token;
        }

        if (!token) return res.status(401).json({ error: 'Token missing or Authorization header required' });

        try {
            const decoded = await enrichDecodedUser(jwt.verify(token, getJwtSecret()) as any);

            if (!options.allowSuspended && isUserBlockedBySubscription(decoded)) {
                return sendSubscriptionBlockedResponse(res, decoded);
            }

            req.user = decoded;
            return runWithTenantContext(
                {
                    tenantId: decoded.tenantId || null,
                    bypassRls: false,
                    userId: decoded.id ?? null,
                    role: decoded.role ?? null,
                },
                () => next()
            );
        } catch (e) {
            return res.status(401).json({ error: 'Invalid token' });
        }
    };
};

export const userAuth = createUserAuth({ allowSuspended: false });
export const userAuthAllowSuspended = createUserAuth({ allowSuspended: true });

export const requireAdmin = (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    const role = String(req.user.role || '').toLowerCase();
    if (role === 'admin' || role === 'super_admin') {
        return next();
    }
    return res.status(403).json({ error: 'Access denied. Administrator rights required.' });
};

export const requireSuperAdmin = (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    const role = String(req.user.role || '').toLowerCase();
    if (role === 'super_admin') {
        return next();
    }
    return res.status(403).json({ error: 'Access denied. SuperAdmin rights required.' });
};

export const requirePermission = (permissionKey: string) => {
    return (req: AuthRequest, res: Response, next: NextFunction) => {
        if (!req.user) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        const role = String(req.user.role || '').toLowerCase();
        if (role === 'admin' || role === 'super_admin') {
            return next();
        }
        if (req.user.permissions && req.user.permissions[permissionKey] === true) {
            return next();
        }
        return res.status(403).json({
            error: `Access denied. Permission required: ${permissionKey}`,
        });
    };
};
