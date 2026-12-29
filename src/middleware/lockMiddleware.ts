import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import pool from '../db.js';
import { getJwtSecret } from '../utils/jwtSecret.js';
import { runWithSystemContext } from '../context/tenantContext.js';

export const getDocumentLockId = (tenantId?: string | null): string =>
    tenantId ? `document_operations:${tenantId}` : 'document_operations';

function extractTenantIdFromRequest(req: Request): string | null {
    let token: string | undefined;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.split(' ')[1];
    } else if (req.query.token && typeof req.query.token === 'string') {
        token = req.query.token;
    }
    if (!token) return null;

    try {
        const decoded = jwt.verify(token, getJwtSecret()) as any;
        return decoded?.tenantId ? String(decoded.tenantId) : null;
    } catch {
        return null;
    }
}

export const lockMiddleware = async (req: Request, res: Response, next: NextFunction) => {
    // Only lock modification commands
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
        const protectedPaths = [
            '/api/realizations',
            '/api/goods-receipt',
            '/api/buyer-returns',
            '/api/price-documents',
            '/api/orders',
        ];

        const isProtected = protectedPaths.some((p) => req.path.startsWith(p));

        if (isProtected) {
            try {
                const tenantId = extractTenantIdFromRequest(req);
                const lockId = getDocumentLockId(tenantId);

                const result = await runWithSystemContext(() =>
                    pool.query(
                        `SELECT "isLocked", "reason" FROM "DocumentLock" WHERE id = $1`,
                        [lockId]
                    )
                );

                if (result.rows.length > 0 && result.rows[0].isLocked) {
                    return res.status(503).json({
                        error: 'System is currently locked for maintenance',
                        reason: result.rows[0].reason || 'Document reposting in progress. Please wait.',
                    });
                }
            } catch (error) {
                console.error('DocumentLock check failed:', error);
            }
        }
    }

    next();
};
