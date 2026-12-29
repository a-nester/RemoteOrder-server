import { Router, Request, Response } from 'express';
import pool from '../db.js';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import { getJwtSecret } from '../utils/jwtSecret.js';
import { userAuth, AuthRequest } from '../middleware/auth.js';
import { runWithSystemContext, runWithTenantContext } from '../context/tenantContext.js';
import { ALL_FEATURES, FeatureKey } from '../constants/features.js';

dotenv.config();

const router = Router();

function computeEffectiveFeatures(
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

function parseDeviceAndRegion(uaStr: string, ip: string) {
    let device = 'Невідомий пристрій';
    const ua = uaStr.toLowerCase();

    if (ua.includes('iphone')) {
        device = 'iPhone (iOS)';
    } else if (ua.includes('ipad')) {
        device = 'iPad (iPadOS)';
    } else if (ua.includes('android')) {
        device = ua.includes('mobile') ? 'Android Mobile' : 'Android Tablet';
    } else if (ua.includes('electron') || ua.includes('tauri')) {
        device = 'RemoteOrder Desktop App';
    } else if (ua.includes('macintosh') || ua.includes('mac os')) {
        device = 'Mac Desktop';
    } else if (ua.includes('windows')) {
        device = 'Windows PC';
    } else if (ua.includes('linux')) {
        device = 'Linux PC';
    }

    let browser = '';
    if (ua.includes('edg')) browser = 'Edge';
    else if (ua.includes('chrome')) browser = 'Chrome';
    else if (ua.includes('safari') && !ua.includes('chrome')) browser = 'Safari';
    else if (ua.includes('firefox')) browser = 'Firefox';
    else if (ua.includes('expo') || ua.includes('okhttp') || ua.includes('cfnetwork')) browser = 'RemoteOrder Mobile App';

    if (browser && !device.includes(browser)) {
        device = `${device} (${browser})`;
    }

    let region = 'Україна / Публічний IP';
    const cleanIp = ip.replace(/^::ffff:/, '');
    if (
        cleanIp === '127.0.0.1' ||
        cleanIp === '::1' ||
        cleanIp.startsWith('192.168.') ||
        cleanIp.startsWith('10.') ||
        cleanIp.startsWith('172.16.')
    ) {
        region = 'Локальна мережа (Local)';
    }

    return { device, region };
}

// Login Route (supports multi-tenant email lookup for Web, Desktop, and Mobile)
router.post('/login', async (req: Request, res: Response) => {
    try {
        const { email, password, tenantId: requestedTenantId } = req.body || {};

        if (!email || !password) {
            return res.status(400).json({ error: 'Email and password are required' });
        }

        const cleanEmail = String(email).trim();

        const candidates = await runWithSystemContext(async () => {
            const params: any[] = [cleanEmail];
            let sql = `
                SELECT u.*,
                       t.name as "tenantName",
                       t.slug as "tenantSlug",
                       t.status as "tenantStatus",
                       t."featureOverrides" as "tenantFeatureOverrides",
                       t."limitOverrides" as "tenantLimitOverrides",
                       p.code as "planCode",
                       p.name as "planName",
                       p.features as "planFeatures",
                       p.limits as "planLimits"
                FROM "User" u
                LEFT JOIN "Tenant" t ON u."tenantId" = t.id
                LEFT JOIN "Plan" p ON t."planId" = p.id
                WHERE LOWER(u.email) = LOWER($1)
            `;
            if (requestedTenantId) {
                params.push(String(requestedTenantId).trim());
                sql += ` AND u."tenantId" = $2`;
            }
            sql += ` ORDER BY t."isDefault" DESC NULLS LAST, u."createdAt" ASC`;
            const result = await pool.query(sql, params);
            return result.rows;
        });

        if (candidates.length === 0) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        // Verify password across candidate accounts
        const matchedUsers: any[] = [];
        for (const candidate of candidates) {
            const isMatch = await bcrypt.compare(password, candidate.password);
            if (isMatch) {
                matchedUsers.push(candidate);
            }
        }

        if (matchedUsers.length === 0) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        // If user belongs to multiple tenants and did not specify tenantId, ask client to choose
        if (matchedUsers.length > 1 && !requestedTenantId) {
            return res.json({
                requiresTenantSelection: true,
                tenants: matchedUsers.map((u) => ({
                    tenantId: u.tenantId,
                    name: u.tenantName,
                    slug: u.tenantSlug,
                    status: u.tenantStatus,
                    role: u.role,
                })),
            });
        }

        const user = matchedUsers[0];
        const role = String(user.role || '').toLowerCase();

        if (role !== 'super_admin' && user.tenantStatus === 'SUSPENDED') {
            return res.status(402).json({
                code: 'TENANT_SUSPENDED',
                error: 'Доступ організації призупинено. Зверніться до адміністратора або поновіть підписку.',
            });
        }

        const headerIp = req.headers['x-forwarded-for'];
        let rawIp = '127.0.0.1';
        if (Array.isArray(headerIp) && headerIp.length > 0 && headerIp[0]) {
            rawIp = headerIp[0];
        } else if (typeof headerIp === 'string' && headerIp) {
            rawIp = headerIp;
        } else if (req.ip) {
            rawIp = req.ip;
        }
        const ipAddress = (rawIp.split(',')[0] || rawIp).trim();
        const userAgentStr = (req.headers['user-agent'] as string) || 'Unknown';
        const { device, region } = parseDeviceAndRegion(userAgentStr, ipAddress);

        // Record User Session in background inside tenant context
        if (user.tenantId) {
            runWithTenantContext(
                { tenantId: user.tenantId, bypassRls: false, userId: user.id, role: user.role },
                () => {
                    pool.query(
                        `INSERT INTO "UserSession" ("userId", "userEmail", "userRole", "ipAddress", "userAgent", "device", "region", "tenantId")
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                        [user.id, user.email, user.role, ipAddress, userAgentStr, device, region, user.tenantId]
                    ).catch((err) => console.error('Failed to log user session:', err));
                }
            );
        }

        const effectiveFeatures = computeEffectiveFeatures(user.planFeatures, user.tenantFeatureOverrides);
        const effectiveLimits = {
            ...(user.planLimits && typeof user.planLimits === 'object' ? user.planLimits : {}),
            ...(user.tenantLimitOverrides && typeof user.tenantLimitOverrides === 'object' ? user.tenantLimitOverrides : {}),
        };

        const token = jwt.sign(
            {
                id: user.id,
                email: user.email,
                role: user.role,
                warehouseId: user.warehouseId,
                tenantId: user.tenantId,
            },
            getJwtSecret(),
            { expiresIn: '30d' }
        );

        res.json({
            token,
            user: {
                id: user.id,
                email: user.email,
                role: user.role,
                tenantId: user.tenantId,
                warehouseId: user.warehouseId,
                counterpartyId: user.counterpartyId || null,
                visibleWarehouses: user.visibleWarehouses || [],
                preferences: user.preferences,
                permissions: user.permissions,
            },
            tenant: user.tenantId
                ? {
                      id: user.tenantId,
                      name: user.tenantName,
                      slug: user.tenantSlug,
                      status: user.tenantStatus || 'ACTIVE',
                      planCode: user.planCode || 'pro',
                      planName: user.planName || 'Про / Дистрибуція',
                      features: effectiveFeatures,
                      limits: effectiveLimits,
                  }
                : null,
        });
    } catch (error) {
        console.error('Login error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get current authenticated user + tenant + active features & limits (Web, Desktop, Mobile)
router.get('/me', userAuth, async (req: AuthRequest, res: Response) => {
    try {
        const authUser = req.user;
        if (!authUser?.id) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        const data = await runWithSystemContext(async () => {
            const result = await pool.query(
                `SELECT u.id, u.email, u.role, u."tenantId", u."warehouseId", u."counterpartyId",
                        u."visibleWarehouses", u."visibleTerritories", u."visiblePriceTypes",
                        u.preferences, u.permissions,
                        t.name as "tenantName", t.slug as "tenantSlug", t.status as "tenantStatus",
                        t."featureOverrides" as "tenantFeatureOverrides",
                        t."limitOverrides" as "tenantLimitOverrides",
                        p.code as "planCode", p.name as "planName",
                        p.features as "planFeatures", p.limits as "planLimits",
                        s.status as "subscriptionStatus", s."trialEndsAt", s."currentPeriodEnd"
                 FROM "User" u
                 LEFT JOIN "Tenant" t ON u."tenantId" = t.id
                 LEFT JOIN "Plan" p ON t."planId" = p.id
                 LEFT JOIN LATERAL (
                     SELECT status, "trialEndsAt", "currentPeriodEnd"
                     FROM "Subscription"
                     WHERE "tenantId" = t.id
                     ORDER BY "createdAt" DESC
                     LIMIT 1
                 ) s ON TRUE
                 WHERE u.id = $1`,
                [authUser.id]
            );
            return result.rows[0] || null;
        });

        if (!data) {
            return res.status(404).json({ error: 'User not found' });
        }

        const effectiveFeatures = computeEffectiveFeatures(data.planFeatures, data.tenantFeatureOverrides);
        const effectiveLimits = {
            ...(data.planLimits && typeof data.planLimits === 'object' ? data.planLimits : {}),
            ...(data.tenantLimitOverrides && typeof data.tenantLimitOverrides === 'object' ? data.tenantLimitOverrides : {}),
        };

        res.json({
            user: {
                id: data.id,
                email: data.email,
                role: data.role,
                tenantId: data.tenantId,
                warehouseId: data.warehouseId,
                counterpartyId: data.counterpartyId || null,
                visibleWarehouses: data.visibleWarehouses || [],
                visibleTerritories: data.visibleTerritories || [],
                visiblePriceTypes: data.visiblePriceTypes || [],
                preferences: data.preferences || {},
                permissions: data.permissions || {},
            },
            tenant: data.tenantId
                ? {
                      id: data.tenantId,
                      name: data.tenantName,
                      slug: data.tenantSlug,
                      status: data.tenantStatus || 'ACTIVE',
                      planCode: data.planCode || 'pro',
                      planName: data.planName || 'Про / Дистрибуція',
                      features: effectiveFeatures,
                      limits: effectiveLimits,
                      subscription: {
                          status: data.subscriptionStatus || data.tenantStatus || 'ACTIVE',
                          trialEndsAt: data.trialEndsAt || null,
                          currentPeriodEnd: data.currentPeriodEnd || null,
                      },
                  }
                : null,
        });
    } catch (error) {
        console.error('Get /me error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Verify Token
router.get('/verify', async (req: Request, res: Response) => {
    try {
        const token = req.headers.authorization?.split(' ')[1];
        if (!token) return res.status(401).json({ valid: false });

        jwt.verify(token, getJwtSecret());
        res.json({ valid: true });
    } catch (e) {
        res.status(401).json({ valid: false });
    }
});

export default router;
