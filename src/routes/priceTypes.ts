import { Router, Request, Response } from 'express';
import pool from '../db.js';
import { adminAuth, AuthRequest } from '../middleware/auth.js';
import { isFeatureEnabledForRequest, requireFeature } from '../middleware/subscriptionMiddleware.js';
import { FEATURE_CATALOG } from '../constants/features.js';
import { getUserAllowedPriceTypes } from '../utils/userUtils.js';

const router = Router();

router.use(adminAuth);

// 📋 List all price types
router.get('/price-types', async (req: Request, res: Response) => {
    try {
        const allowedPriceTypes = getUserAllowedPriceTypes((req as any).user);
        let query = 'SELECT * FROM "PriceType" WHERE "deleted" = false';
        const params: any[] = [];

        if (allowedPriceTypes && allowedPriceTypes.length > 0) {
            query += ' AND "id"::text = ANY($1::text[])';
            params.push(allowedPriceTypes);
        }

        query += ' ORDER BY "createdAt" ASC';

        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (error) {
        console.error('Get price types error:', error);
        res.status(500).json({ error: 'Failed to get price types' });
    }
});

// ➕ Create new price type
router.post('/price-types', async (req: Request, res: Response) => {
    try {
        const { name, slug, currency, isVat } = req.body;

        if (!name || !slug) {
            return res.status(400).json({ error: 'Name and slug are required' });
        }

        if (Boolean(isVat) && !(await isFeatureEnabledForRequest(req as AuthRequest, 'vat_accounting'))) {
            return res.status(403).json({
                code: 'FEATURE_DISABLED',
                feature: 'vat_accounting',
                featureName: FEATURE_CATALOG.vat_accounting.name,
                error: `Модуль «${FEATURE_CATALOG.vat_accounting.name}» не підключений у вашому тарифному плані.`,
            });
        }

        const result = await pool.query(
            `INSERT INTO "PriceType" ("name", "slug", "currency", "isVat") VALUES ($1, $2, $3, $4) RETURNING *`,
            [name, slug, currency || 'UAH', Boolean(isVat)]
        );
        res.status(201).json(result.rows[0]);
    } catch (error) {
        console.error('Create price type error:', error);
        if ((error as any).code === '23505') {
            return res.status(409).json({ error: 'Slug already exists' });
        }
        res.status(500).json({ error: 'Failed to create price type' });
    }
});

// ✏️ Update price type
router.put('/price-types/:id', async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const { name, slug, currency, isVat } = req.body;

        if (isVat === true && !(await isFeatureEnabledForRequest(req as AuthRequest, 'vat_accounting'))) {
            return res.status(403).json({
                code: 'FEATURE_DISABLED',
                feature: 'vat_accounting',
                featureName: FEATURE_CATALOG.vat_accounting.name,
                error: `Модуль «${FEATURE_CATALOG.vat_accounting.name}» не підключений у вашому тарифному плані.`,
            });
        }

        const result = await pool.query(
            `UPDATE "PriceType" 
             SET "name" = COALESCE($1, "name"), 
                 "slug" = COALESCE($2, "slug"), 
                 "currency" = COALESCE($3, "currency"),
                 "isVat" = COALESCE($4, "isVat"),
                 "updatedAt" = NOW() 
             WHERE "id" = $5 AND "deleted" = false 
             RETURNING *`,
            [name, slug, currency, isVat !== undefined ? Boolean(isVat) : null, id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Price type not found' });
        }

        res.json(result.rows[0]);
    } catch (error) {
        console.error('Update price type error:', error);
        res.status(500).json({ error: 'Failed to update price type' });
    }
});

// 🔄 One-time conversion of existing prices for a VAT price type from gross (with VAT) to net (without VAT: ÷ 1.2)
router.post('/price-types/:id/convert-to-net-vat', requireFeature('vat_accounting'), async (req: Request, res: Response) => {
    const { id } = req.params;
    const { force } = req.body || {};
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const ptRes = await client.query(
            'SELECT * FROM "PriceType" WHERE "id" = $1 AND "deleted" = false FOR UPDATE',
            [id]
        );
        if (ptRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Price type not found' });
        }

        const priceType = ptRes.rows[0];
        if (!priceType.isVat) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Спочатку увімкніть галочку "з ПДВ" для цього типу цін.' });
        }

        if (priceType.vatConvertedAt && !force) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                error: 'Ціни для цього типу вже були переведені в без ПДВ.',
                vatConvertedAt: priceType.vatConvertedAt,
            });
        }

        const slug = priceType.slug;

        // Fetch all active products that have a positive numeric price for this slug
        const productsRes = await client.query(
            `SELECT id, (prices->>$1)::numeric as "oldPrice"
             FROM "Product"
             WHERE "deleted" = false
               AND prices ? $1
               AND NULLIF(TRIM(prices->>$1), '') IS NOT NULL
               AND (prices->>$1)::numeric > 0`,
            [slug]
        );

        let updatedCount = 0;
        const userId = (req as any).user?.id || null;

        for (const row of productsRes.rows) {
            const oldPrice = Number(row.oldPrice);
            const newPrice = Math.round(((oldPrice / 1.2) + Number.EPSILON) * 100) / 100;

            await client.query(
                `INSERT INTO "PriceJournal" ("productId", "priceTypeId", "oldPrice", "newPrice", "effectiveDate", "createdBy", "reason", "createdAt")
                 VALUES ($1, $2, $3, $4, NOW(), $5, $6, NOW())`,
                [row.id, id, oldPrice, newPrice, userId, 'Переведення цін у без ПДВ (÷ 1.2)']
            );

            await client.query(
                `UPDATE "Product"
                 SET "prices" = jsonb_set(COALESCE("prices"::jsonb, '{}'::jsonb), ARRAY[$1], to_jsonb($2::numeric)),
                     "updatedAt" = NOW()
                 WHERE id = $3`,
                [slug, newPrice, row.id]
            );
            updatedCount++;
        }

        const updatedPt = await client.query(
            `UPDATE "PriceType"
             SET "vatConvertedAt" = NOW(), "updatedAt" = NOW()
             WHERE id = $1
             RETURNING *`,
            [id]
        );

        await client.query('COMMIT');
        res.json({
            success: true,
            updatedCount,
            priceType: updatedPt.rows[0],
        });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Convert VAT prices error:', error);
        res.status(500).json({ error: 'Не вдалося перевести ціни в без ПДВ' });
    } finally {
        client.release();
    }
});

// ❌ Delete price type (soft delete)
router.delete('/price-types/:id', async (req: Request, res: Response) => {
    try {
        const { id } = req.params;

        // Check if price type is in use
        const countRes = await pool.query('SELECT COUNT(*) FROM "Counterparty" WHERE "priceTypeId" = $1 AND "isDeleted" = false', [id]);
        if (parseInt(countRes.rows[0].count, 10) > 0) {
            return res.status(400).json({ error: 'Price type is in use by active counterparties and cannot be deleted' });
        }

        await pool.query('UPDATE "PriceType" SET "deleted" = true, "updatedAt" = NOW() WHERE "id" = $1', [id]);
        res.json({ message: 'Price type deleted successfully' });
    } catch (error) {
        console.error('Delete price type error:', error);
        res.status(500).json({ error: 'Failed to delete price type' });
    }
});

export default router;
