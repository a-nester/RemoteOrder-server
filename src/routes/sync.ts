import { Router, Request, Response } from 'express';
import pool from '../db.js';
import { userAuth, AuthRequest } from '../middleware/auth.js';
import { requireFeature } from '../middleware/subscriptionMiddleware.js';
import { getJwtSecret } from '../utils/jwtSecret.js';
import { runWithSystemContext, runWithTenantContext } from '../context/tenantContext.js';
import jwt from 'jsonwebtoken';

const router = Router();

const isElevatedRole = (role?: string): boolean => {
  const r = String(role || '').toLowerCase();
  return r === 'admin' || r === 'super_admin';
};

const resolveAuthorizedUserId = (req: AuthRequest, requestedUserId?: unknown): string | null => {
  const authUserId = req.user?.id !== undefined && req.user?.id !== null ? String(req.user.id) : null;
  if (!authUserId) return null;
  if (isElevatedRole(req.user?.role) && requestedUserId !== undefined && requestedUserId !== null && String(requestedUserId).trim() !== '') {
    return String(requestedUserId).trim();
  }
  return authUserId;
};

// 📱 Endpoint для отримання всіх даних (pull from server)
router.post('/sync/pull', userAuth, requireFeature('client_apps'), async (req: AuthRequest, res: Response) => {
  try {
    const { userId: requestedUserId, lastSync } = req.body || {};
    const userId = resolveAuthorizedUserId(req, requestedUserId);

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const lastSyncDate = lastSync ? new Date(lastSync) : new Date(0);

    const result = await pool.query(
      `SELECT * FROM "Order" WHERE "userId" = $1 AND "updatedAt" >= $2`,
      [userId, lastSyncDate]
    );

    res.json({
      success: true,
      data: result.rows,
      timestamp: new Date(),
    });
  } catch (error) {
    console.error('Sync pull error:', error);
    res.status(500).json({ error: 'Failed to pull data' });
  }
});

import { transformProductForUser, Product, User, ActiveClientDiscount } from '../utils/productTransformer.js';
import { ClientPriceDocumentService } from '../services/clientPriceDocumentService.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 📦 Endpoint для отримання списку продуктів (для перевірки та синхронізації)
router.get('/products', async (req: Request, res: Response) => {
  try {
    const { lastSync, counterpartyId: queryCounterpartyId } = req.query;
    let { userId } = req.query;
    const lastSyncDate = lastSync ? new Date(String(lastSync)) : new Date(0);
    const adminSecret = req.headers['x-admin-secret'] as string;
    const authHeader = req.headers.authorization;

    const hasValidAdminSecret = Boolean(process.env.ADMIN_SECRET && adminSecret === process.env.ADMIN_SECRET);
    let isAdmin = hasValidAdminSecret;
    let authenticated = hasValidAdminSecret;
    let decodedRole: string | null = hasValidAdminSecret ? 'admin' : null;
    let tenantId: string | null = null;

    if (!authenticated && authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1];
      if (token) {
        try {
          const decoded = jwt.verify(token, getJwtSecret()) as any;
          authenticated = true;
          decodedRole = String(decoded.role || '').toLowerCase();
          tenantId = decoded.tenantId ? String(decoded.tenantId) : null;
          // Admin / manager web & desktop clients see all price profiles for forms
          isAdmin = decodedRole === 'admin' || decodedRole === 'manager' || decodedRole === 'super_admin';

          if (decoded.id) {
            if (!isElevatedRole(decodedRole) || !userId) {
              userId = String(decoded.id);
            }
          }
        } catch (e) {
          return res.status(401).json({ error: 'Invalid token' });
        }
      }
    }

    if (!authenticated) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    // Fetch user & tenantId inside system context (safe for legacy tokens without tenantId)
    let user: User | undefined;
    await runWithSystemContext(async () => {
      if (userId) {
        const userResult = await pool.query('SELECT * FROM "User" WHERE id = $1', [userId]);
        if (userResult.rows.length > 0) {
          user = userResult.rows[0];
          if (!tenantId && userResult.rows[0].tenantId) {
            tenantId = String(userResult.rows[0].tenantId);
          }
        }
      }
      if (!tenantId) {
        const defRes = await pool.query(
          `SELECT id FROM "Tenant" ORDER BY "isDefault" DESC, "createdAt" ASC LIMIT 1`
        );
        tenantId = defRes.rows[0]?.id || null;
      }
    });

    const products = await runWithTenantContext(
      { tenantId, bypassRls: false, userId: userId ? String(userId) : null, role: decodedRole },
      async () => {
        // Resolve counterparty price type & active client discounts (for mobile/desktop app sync)
        const rawCounterpartyId =
          (typeof queryCounterpartyId === 'string' && queryCounterpartyId.trim())
            ? queryCounterpartyId.trim()
            : (user?.counterpartyId ? String(user.counterpartyId).trim() : null);
        const validCounterpartyId = rawCounterpartyId && UUID_REGEX.test(rawCounterpartyId) ? rawCounterpartyId : null;

        let priceTypeId: string | null = null;
        let priceTypeSlug: string | null = null;
        let priceTypeIsVat = false;
        let discountMap: Record<string, ActiveClientDiscount> | undefined;

        if (validCounterpartyId) {
          const cpRes = await pool.query(`
            SELECT c."priceTypeId", pt.slug as "priceTypeSlug", COALESCE(pt."isVat", FALSE) as "priceTypeIsVat"
            FROM "Counterparty" c
            LEFT JOIN "PriceType" pt ON c."priceTypeId" = pt.id
            WHERE c.id = $1
          `, [validCounterpartyId]);
          if (cpRes.rows.length > 0) {
            priceTypeId = cpRes.rows[0].priceTypeId || null;
            priceTypeSlug = cpRes.rows[0].priceTypeSlug || null;
            priceTypeIsVat = Boolean(cpRes.rows[0].priceTypeIsVat);
          }

          const activeDiscounts = await ClientPriceDocumentService.getActiveDiscounts(validCounterpartyId);
          if (activeDiscounts.length > 0) {
            discountMap = {};
            for (const d of activeDiscounts) {
              const pid = String(d.productId || '');
              if (pid) {
                const entry: ActiveClientDiscount = {
                  discountPercent: d.discountPercent,
                  roundingMethod: d.roundingMethod,
                  roundingValue: d.roundingValue
                };
                discountMap[pid] = entry;
                discountMap[pid.toLowerCase()] = entry;
              }
            }
          }
        }

        const result = validCounterpartyId
          ? await pool.query(
              `SELECT p.* FROM "Product" p
               WHERE p."updatedAt" > $1
                  OR EXISTS (
                      SELECT 1
                      FROM "ClientPriceDocument" cpd
                      JOIN "ClientPriceDocumentItem" cpdi ON cpdi."documentId" = cpd.id
                      WHERE cpd."counterpartyId" = $2
                        AND cpd."updatedAt" > $1
                        AND cpdi."productId" = p.id
                  )
               ORDER BY p."updatedAt" ASC`,
              [lastSyncDate, validCounterpartyId]
            )
          : await pool.query(
              'SELECT * FROM "Product" WHERE "updatedAt" > $1 ORDER BY "updatedAt" ASC',
              [lastSyncDate]
            );

        const transformOptions = validCounterpartyId
          ? {
              priceTypeId,
              priceTypeSlug,
              priceTypeIsVat,
              ...(discountMap ? { discounts: discountMap } : {})
            }
          : undefined;

        return result.rows.map(p => {
          const transformed = transformProductForUser(p as Product, user, transformOptions);
          if (isAdmin) {
            return { ...transformed, prices: p.prices };
          }
          return transformed;
        });
      }
    );

    res.json(products);
  } catch (error) {
    console.error('Get products error:', error);
    res.status(500).json({ error: 'Failed to get products' });
  }
});

// 📱 Endpoint для надсилання змін (push to server)
router.post('/sync/push', userAuth, requireFeature('client_apps'), async (req: AuthRequest, res: Response) => {
  try {
    const { userId: requestedUserId, changes } = req.body || {};
    const userId = resolveAuthorizedUserId(req, requestedUserId);

    if (!userId || !Array.isArray(changes)) {
      return res.status(400).json({ error: 'Authenticated user and changes array are required' });
    }

    const results = [];

    for (const change of changes) {
      const { id, operation, data } = change;

      try {
        let result;

        if (operation === 'INSERT') {
          // We need a transaction for each order processing to ensure consistency
          const client = await pool.connect();
          try {
            await client.query('BEGIN');

            const insertQuery = `
               INSERT INTO "Order" (id, "userId", "counterpartyId", status, total, items, "isDeleted", "createdAt", "priceIncludesVat", "updatedAt")
               VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8, NOW()), $9, NOW())
               ON CONFLICT (id) DO UPDATE SET
                  "counterpartyId" = COALESCE(EXCLUDED."counterpartyId", "Order"."counterpartyId"),
                  status = COALESCE(EXCLUDED.status, "Order".status),
                  total = COALESCE(EXCLUDED.total, "Order".total),
                  items = CASE 
                    WHEN EXCLUDED.items IS NOT NULL AND EXCLUDED.items != '[]'::jsonb THEN EXCLUDED.items 
                    ELSE "Order".items 
                  END,
                  "isDeleted" = EXCLUDED."isDeleted",
                  "createdAt" = COALESCE(EXCLUDED."createdAt", "Order"."createdAt"),
                  "priceIncludesVat" = COALESCE(EXCLUDED."priceIncludesVat", "Order"."priceIncludesVat"),
                  "updatedAt" = NOW()
               RETURNING *
             `;

            // 1. Insert Order
            result = await client.query(insertQuery, [
              id,
              userId,
              data.counterpartyId || null,
              data.status || 'pending',
              data.total || 0,
              JSON.stringify(data.items || []), // Keep JSON for compatibility/cache
              data.isDeleted ? true : false,
              data.date ? new Date(data.date).toISOString() : null,
              data.priceIncludesVat === false ? false : true
            ]);

            // 2. Process Items (Just Save, No Stock Deduction)
            if (data.items && Array.isArray(data.items) && data.items.length > 0) {
              // Delete old items first to prevent duplication on Upsert
              await client.query('DELETE FROM "OrderItem" WHERE "orderId" = $1', [id]);
              
              for (const [index, item] of data.items.entries()) {
                // Create Normalized OrderItem
                await client.query(
                  `INSERT INTO "OrderItem" ("id", "orderId", "productId", "quantity", "sellPrice", "sortOrder", "createdAt")
                         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, NOW())`,
                  [id, item.id, item.count, item.price, index]
                );
              }
            }

            await client.query('COMMIT');
          } catch (e) {
            await client.query('ROLLBACK');
            throw e; // rethrow to be caught by outer catch
          } finally {
            client.release();
          }

        } else if (operation === 'UPDATE') {
          // Dynamic UPDATE is tricky with raw SQL without a helper, but workable.
          // For now assuming standard fields update.
          const updateQuery = `
            UPDATE "Order" 
            SET "counterpartyId" = COALESCE($2, "counterpartyId"),
                status = COALESCE($3, status),
                total = COALESCE($4, total),
                items = CASE 
                  WHEN $5::jsonb IS NOT NULL AND $5::jsonb != '[]'::jsonb THEN $5::jsonb 
                  ELSE items 
                END,
                "isDeleted" = COALESCE($6, "isDeleted"),
                "createdAt" = COALESCE($7, "createdAt"),
                "priceIncludesVat" = COALESCE($8, "priceIncludesVat"),
                "updatedAt" = NOW()
            WHERE id = $1
            RETURNING *
          `;
          result = await pool.query(updateQuery, [
            id,
            data.counterpartyId || null,
            data.status || null,
            data.total || null,
            data.items ? JSON.stringify(data.items) : null,
            data.isDeleted !== undefined ? data.isDeleted : null,
            data.date ? new Date(data.date).toISOString() : null,
            data.priceIncludesVat !== undefined ? Boolean(data.priceIncludesVat) : null
          ]);

        } else if (operation === 'DELETE') {
          // Hard Delete - Admin Only
          if (!isElevatedRole(req.user?.role)) {
            throw new Error("Access denied: Only admins can perform hard delete");
          }
          result = await pool.query('DELETE FROM "Order" WHERE id = $1 RETURNING *', [id]);
        }

        // Log the sync
        await pool.query(
          `INSERT INTO "SyncLog" (id, "userId", action, "table", "recordId", data, synced, "createdAt", "updatedAt")
           VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, NOW(), NOW())`,
          [
            userId,
            operation,
            'Order',
            id,
            JSON.stringify(change),
            true
          ]
        );

        results.push({ id, success: true, data: result?.rows[0] });
      } catch (err) {
        console.error(err)
        results.push({ id, success: false, error: String(err) });
      }
    }

    res.json({
      success: true,
      results,
      timestamp: new Date(),
    });
  } catch (error) {
    console.error('Sync push error:', error);
    res.status(500).json({ error: 'Failed to push data' });
  }
});

// 🔄 Full sync endpoint (atomic operation)
router.post('/sync/full', userAuth, requireFeature('client_apps'), async (req: AuthRequest, res: Response) => {
  const client = await pool.connect();
  try {
    const { userId: requestedUserId, lastSync, changes } = req.body || {};
    const userId = resolveAuthorizedUserId(req, requestedUserId);

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    await client.query('BEGIN');

    // Process changes
    const changeResults = [];
    if (changes && Array.isArray(changes)) {
      // Similar logic to push but using 'client' for transaction
      for (const change of changes) {
        const { id, operation, data, table } = change; // Added 'table' to destructure
        try {
          if (table === 'Order') { // Assuming 'table' field exists in 'change' object
            if (operation === 'INSERT') {
            } else if (operation === 'UPDATE') {
              await client.query(
                `UPDATE "Order" 
                         SET "counterpartyId" = COALESCE($2, "counterpartyId"),
                             status = COALESCE($3, status),
                             total = COALESCE($4, total),
                             items = COALESCE($5, items),
                             "updatedAt" = NOW()
                         WHERE id = $1`,
                [id, data.counterpartyId, data.status, data.total, data.items ? JSON.stringify(data.items) : null]
              );
            } else if (operation === 'DELETE') {
              await client.query('DELETE FROM "Order" WHERE id = $1', [id]);
            }
          } else { // Existing logic for other tables or if 'table' is not 'Order'
            if (operation === 'INSERT') {
              await client.query(
                `INSERT INTO "Order" (id, "userId", status, total, items, "updatedAt")
                         VALUES ($1, $2, $3, $4, $5, NOW())`,
                [id, userId, data.status || 'pending', data.total || 0, JSON.stringify(data.items || [])]
              );
            } else if (operation === 'UPDATE') {
              await client.query(
                `UPDATE "Order" 
                         SET status = COALESCE($2, status),
                             total = COALESCE($3, total),
                             items = COALESCE($4, items),
                             "updatedAt" = NOW()
                         WHERE id = $1`,
                [id, data.status, data.total, data.items ? JSON.stringify(data.items) : null]
              );
            } else if (operation === 'DELETE') {
              await client.query('DELETE FROM "Order" WHERE id = $1', [id]);
            }
          }
          changeResults.push({ id, success: true });
        } catch (err) {
          changeResults.push({ id, success: false, error: String(err) });
        }
      }
    }

    await client.query('COMMIT');

    // Get all updated data
    const lastSyncDate = lastSync ? new Date(lastSync) : new Date(0);
    const ordersResult = await pool.query(
      `SELECT * FROM "Order" WHERE "userId" = $1 AND "updatedAt" >= $2`,
      [userId, lastSyncDate]
    );

    res.json({
      success: true,
      changeResults,
      serverData: ordersResult.rows,
      timestamp: new Date(),
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Full sync error:', error);
    res.status(500).json({ error: 'Sync failed' });
  } finally {
    client.release();
  }
});

// 📊 Get sync status
router.get('/sync/status/:userId', userAuth, requireFeature('client_apps'), async (req: AuthRequest, res: Response) => {
  try {
    const userId = resolveAuthorizedUserId(req, req.params.userId);
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const result = await pool.query(
      `SELECT * FROM "SyncLog" WHERE "userId" = $1 ORDER BY "createdAt" DESC LIMIT 10`,
      [userId]
    );

    res.json({
      success: true,
      lastSyncs: result.rows,
    });
  } catch (error) {
    console.error('Status check error:', error);
    res.status(500).json({ error: 'Failed to get status' });
  }
});

export default router;
