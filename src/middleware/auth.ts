import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import pool from '../db.js';
import { getJwtSecret } from '../utils/jwtSecret.js';
import { runWithSystemContext, runWithTenantContext } from '../context/tenantContext.js';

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
                        u."visibleWarehouses", u."visibleTerritories", u."visiblePriceTypes", u.permissions,
                        t.status as "tenantStatus", t.name as "tenantName", t.slug as "tenantSlug"
                 FROM "User" u
                 LEFT JOIN "Tenant" t ON u."tenantId" = t.id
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
            decoded.tenantStatus = row.tenantStatus || 'ACTIVE';
            decoded.tenantName = row.tenantName || null;
            decoded.tenantSlug = row.tenantSlug || null;
            decoded.visibleWarehouses = row.visibleWarehouses || [];
            decoded.visibleTerritories = row.visibleTerritories || [];
            decoded.visiblePriceTypes = row.visiblePriceTypes || [];
            decoded.permissions = row.permissions || {};
        }
    }

    if (!decoded.tenantId) {
        decoded.tenantId = await resolveDefaultTenantId();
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

            if (role !== 'super_admin' && decoded.tenantStatus === 'SUSPENDED') {
                return res.status(402).json({
                    code: 'TENANT_SUSPENDED',
                    error: 'Доступ організації призупинено. Перевірте статус підписки.',
                });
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
        } catch (e) {
            // Invalid token, continue to secret check
        }
    }

    // Legacy admin secret fallback
    const secret = req.headers['x-admin-secret'];
    if (secret && ADMIN_SECRET && secret === ADMIN_SECRET) {
        const defaultTenantId = await resolveDefaultTenantId();
        req.user = {
            role: 'admin',
            tenantId: defaultTenantId,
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

export const userAuth = async (req: AuthRequest, res: Response, next: NextFunction) => {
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
        const role = String(decoded.role || '').toLowerCase();

        if (role !== 'super_admin' && decoded.tenantStatus === 'SUSPENDED') {
            return res.status(402).json({
                code: 'TENANT_SUSPENDED',
                error: 'Доступ організації призупинено. Перевірте статус підписки.',
            });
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
