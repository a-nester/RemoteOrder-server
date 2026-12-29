import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import pool from '../db.js';
import { getJwtSecret } from '../utils/jwtSecret.js';

dotenv.config();

const ADMIN_SECRET = process.env.ADMIN_SECRET; // Legacy support if needed, but we should move away

export interface AuthRequest extends Request {
    user?: any;
}

export const adminAuth = async (req: AuthRequest, res: Response, next: NextFunction) => {
    // Retrieve token from Authorization header or query param
    let token: string | undefined;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.split(' ')[1];
    } else if (req.query.token && typeof req.query.token === 'string') {
        token = req.query.token;
    }

    if (token) {
        try {
            const decoded = jwt.verify(token, getJwtSecret()) as any;
            // Enrich with DB info if needed
            if (decoded && decoded.id) {
                const dbRes = await pool.query('SELECT role, "warehouseId", "counterpartyId", "visibleWarehouses", "visibleTerritories", "visiblePriceTypes", permissions FROM "User" WHERE id = $1', [decoded.id]);
                if (dbRes.rowCount && dbRes.rowCount > 0) {
                    decoded.role = dbRes.rows[0].role;
                    decoded.warehouseId = dbRes.rows[0].warehouseId;
                    decoded.counterpartyId = dbRes.rows[0].counterpartyId || null;
                    decoded.visibleWarehouses = dbRes.rows[0].visibleWarehouses || [];
                    decoded.visibleTerritories = dbRes.rows[0].visibleTerritories || [];
                    decoded.visiblePriceTypes = dbRes.rows[0].visiblePriceTypes || [];
                    decoded.permissions = dbRes.rows[0].permissions || {};
                }
            }
            decoded.visibleWarehouses = decoded.visibleWarehouses || [];
            decoded.visibleTerritories = decoded.visibleTerritories || [];
            decoded.visiblePriceTypes = decoded.visiblePriceTypes || [];
            decoded.permissions = decoded.permissions || {};
            if (decoded.role === 'admin' || decoded.role === 'manager' || decoded.role === 'super_admin') {
                req.user = decoded;
                return next();
            }
        } catch (e) {
            // Invalid token, continue to secret check
        }
    }

    // Legacy admin secret fallback
    const secret = req.headers['x-admin-secret'];
    if (secret && secret === ADMIN_SECRET) {
        req.user = { role: 'admin', warehouseId: null, visibleWarehouses: [], permissions: {} };
        return next();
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
        const decoded = jwt.verify(token, getJwtSecret()) as any;
        if (decoded && decoded.id) {
            const dbRes = await pool.query('SELECT role, "warehouseId", "counterpartyId", "visibleWarehouses", "visibleTerritories", "visiblePriceTypes", permissions FROM "User" WHERE id = $1', [decoded.id]);
            if (dbRes.rowCount && dbRes.rowCount > 0) {
                decoded.role = dbRes.rows[0].role;
                decoded.warehouseId = dbRes.rows[0].warehouseId;
                decoded.counterpartyId = dbRes.rows[0].counterpartyId || null;
                decoded.visibleWarehouses = dbRes.rows[0].visibleWarehouses || [];
                decoded.visibleTerritories = dbRes.rows[0].visibleTerritories || [];
                decoded.visiblePriceTypes = dbRes.rows[0].visiblePriceTypes || [];
                decoded.permissions = dbRes.rows[0].permissions || {};
            }
        }
        if (decoded && decoded.warehouseId) {
            const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
            if (!uuidRegex.test(decoded.warehouseId)) {
                decoded.warehouseId = null;
            }
        }
        req.user = decoded;
        return next();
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

export const requirePermission = (permissionKey: string) => {
    return (req: AuthRequest, res: Response, next: NextFunction) => {
        if (!req.user) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        // Admins have full access to all operations
        if (req.user.role === 'admin' || req.user.role === 'super_admin') {
            return next();
        }
        // Check permission flag on user permissions JSON
        if (req.user.permissions && req.user.permissions[permissionKey] === true) {
            return next();
        }
        return res.status(403).json({ 
            error: `Access denied. Permission required: ${permissionKey}` 
        });
    };
};
