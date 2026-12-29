import express from 'express';
import pool from '../db.js';
import { userAuth, requirePermission, AuthRequest } from '../middleware/auth.js';
import { requireFeature } from '../middleware/subscriptionMiddleware.js';
import { generateDocNumber } from '../utils/docNumberGenerator.js';
import { InventoryService } from '../services/inventoryService.js';
import { RealizationService } from '../services/realizationService.js';
import { AuditService } from '../services/auditService.js';
import { getUserAllowedWarehouses, getUserAllowedTerritories } from '../utils/userUtils.js';
import { calculateVatDocumentTotals, round2 } from '../utils/vatCalc.js';

const router = express.Router();

// List Realizations
router.get('/', userAuth, async (req, res) => {
    try {
        const { includeDeleted, dateFrom, dateTo } = req.query;
        const user = (req as AuthRequest).user;
        let query = `
            SELECT r.*, c.name as "counterpartyName", c.address as "counterpartyAddress", c.phone as "counterpartyPhone", COALESCE(g.name, 'Без групи') as "counterpartyGroupName", w.name as "warehouseName",
                   COALESCE(
                       (SELECT json_agg(json_build_object('productId', ri."productId", 'productName', p.name, 'category', p.category))
                        FROM "RealizationItem" ri
                        LEFT JOIN "Product" p ON ri."productId" = p.id::text
                        WHERE ri."realizationId" = r.id), '[]'::json
                   ) as "items"
            FROM "Realization" r
            LEFT JOIN "Counterparty" c ON r."counterpartyId" = c.id
            LEFT JOIN "CounterpartyGroup" g ON c."groupId" = g.id
            LEFT JOIN "Warehouse" w ON r."warehouseId" = w.id
            WHERE 1=1
        `;
        let values: any[] = [];
        let paramIndex = 1;

        const allowedWarehouses = getUserAllowedWarehouses(user);
        if (allowedWarehouses !== null) {
            if (allowedWarehouses.length > 0) {
                query += ` AND r."warehouseId"::text = ANY($${paramIndex}::text[])`;
                values.push(allowedWarehouses);
                paramIndex++;
            } else {
                query += ` AND 1=0`;
            }
        }

        const allowedTerritories = getUserAllowedTerritories(user);
        if (allowedTerritories !== null && allowedTerritories.length > 0) {
            query += ` AND c."territoryId"::text = ANY($${paramIndex}::text[])`;
            values.push(allowedTerritories);
            paramIndex++;
        }

        if (dateFrom) {
            query += ` AND r.date >= $${paramIndex}::date`;
            values.push(dateFrom);
            paramIndex++;
        }

        if (dateTo) {
            query += ` AND r.date < ($${paramIndex}::date + interval '1 day')`;
            values.push(dateTo);
            paramIndex++;
        }

        if (includeDeleted !== 'true') {
            query += ` AND r."isDeleted" = FALSE`;
        }

        query += ` ORDER BY r.date DESC`;
        
        const result = await pool.query(query, values);
        res.json(result.rows);
    } catch (error: any) {
        console.error('Error fetching realizations:', error);
        res.status(500).json({ message: 'Server error', error: error?.message || String(error) });
    }
});

// BULK POST (Масове проведення) Realizations
router.post('/bulk-post', userAuth, async (req: AuthRequest, res) => {
    try {
        const rawIds = req.body?.ids;
        if (!Array.isArray(rawIds) || rawIds.length === 0) {
            return res.status(400).json({ message: 'Не обрано жодної накладної для проведення' });
        }

        const ids = Array.from(
            new Set(rawIds.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0))
        );
        if (ids.length === 0) {
            return res.status(400).json({ message: 'Некоректний список ідентифікаторів накладних' });
        }

        const user = req.user;
        const params: any[] = [ids];
        let query = `
            SELECT r.id, r.number, r.date, r.status, r."warehouseId", c.name as "counterpartyName"
            FROM "Realization" r
            LEFT JOIN "Counterparty" c ON r."counterpartyId" = c.id
            WHERE r.id = ANY($1::uuid[]) AND r."isDeleted" = FALSE
        `;
        if (user && user.role !== 'admin' && user.warehouseId) {
            query += ` AND r."warehouseId" = $2`;
            params.push(user.warehouseId);
        }
        // Post chronologically so FIFO stock batches deduct in proper order
        query += ` ORDER BY r.date ASC, r.number ASC`;

        const docsRes = await pool.query(query, params);
        const docs = docsRes.rows;

        const posted: Array<{ id: string; number: string; counterpartyName: string; profit: number }> = [];
        const skipped: Array<{ id: string; number: string; counterpartyName: string; reason: string }> = [];
        const failed: Array<{
            id: string;
            number: string;
            counterpartyName: string;
            error: string;
            code?: string | undefined;
            details?: any;
        }> = [];

        for (const doc of docs) {
            const docNum = String(doc.number || doc.id.slice(0, 8));
            const cpName = doc.counterpartyName || '—';

            if (doc.status === 'POSTED') {
                skipped.push({ id: doc.id, number: docNum, counterpartyName: cpName, reason: 'Вже проведено' });
                continue;
            }
            if (doc.status === 'CANCELED') {
                skipped.push({ id: doc.id, number: docNum, counterpartyName: cpName, reason: 'Скасовано' });
                continue;
            }

            try {
                const result = await RealizationService.post(doc.id);
                posted.push({
                    id: doc.id,
                    number: docNum,
                    counterpartyName: cpName,
                    profit: Number(result.profit || 0),
                });
            } catch (error: any) {
                let errMsg = error instanceof Error ? error.message : 'Помилка проведення';
                let code: string | undefined;
                let details: any;
                try {
                    const parsed = JSON.parse(errMsg);
                    if (parsed && parsed.code === 'INSUFFICIENT_STOCK') {
                        code = 'INSUFFICIENT_STOCK';
                        details = parsed;
                        errMsg = parsed.productName
                            ? `Недостатньо товару «${parsed.productName}»: потрібно ${parsed.needed}, не вистачає ${parsed.missing}`
                            : 'Недостатньо товару на залишку';
                    }
                } catch {
                    // plain string error
                }
                failed.push({
                    id: doc.id,
                    number: docNum,
                    counterpartyName: cpName,
                    error: errMsg,
                    code,
                    details,
                });
            }
        }

        res.json({
            totalRequested: ids.length,
            posted,
            skipped,
            failed,
        });
    } catch (error: any) {
        console.error('Error bulk posting realizations:', error);
        res.status(500).json({ message: error?.message || 'Помилка масового проведення' });
    }
});

// Get TTN presets (saved drivers, vehicles, and last accounting number for fast input)
router.get('/ttn-presets', userAuth, requireFeature('official_docs_ttn'), async (req, res) => {
    try {
        const [presetsRes, lastAccRes] = await Promise.all([
            pool.query(`
                SELECT "type", "value", "meta", "lastUsedAt"
                FROM "TtnPreset"
                ORDER BY "lastUsedAt" DESC
                LIMIT 100
            `),
            pool.query(`
                SELECT "accountingNumber"
                FROM "Realization"
                WHERE "accountingNumber" IS NOT NULL AND TRIM("accountingNumber") != ''
                ORDER BY "updatedAt" DESC, "date" DESC
                LIMIT 1
            `),
        ]);

        const drivers = presetsRes.rows
            .filter(r => r.type === 'driver')
            .map(r => ({
                value: r.value,
                position: r.meta?.position || '',
                lastUsedAt: r.lastUsedAt,
            }));

        const vehicles = presetsRes.rows
            .filter(r => r.type === 'vehicle')
            .map(r => ({
                value: r.value,
                length: r.meta?.length || '6',
                width: r.meta?.width || '1.97',
                height: r.meta?.height || '2.35',
                transportType: r.meta?.transportType || 'міжміський',
                lastUsedAt: r.lastUsedAt,
            }));

        res.json({
            drivers,
            vehicles,
            lastAccountingNumber: lastAccRes.rows[0]?.accountingNumber || null,
        });
    } catch (error) {
        console.error('Error fetching TTN presets:', error);
        res.status(500).json({ message: 'Failed to load TTN presets' });
    }
});

// Get Realization Details
router.get('/:id', userAuth, async (req, res) => {
    const { id } = req.params;
    const user = (req as AuthRequest).user;
    try {
        let fetchSql = `
            SELECT r.*,
                   c.name as "counterpartyName",
                   c."officialName" as "counterpartyOfficialName",
                   c."subdivision" as "counterpartySubdivision",
                   c.address as "counterpartyAddress",
                   c.phone as "counterpartyPhone",
                   c.edrpou as "counterpartyEdrpou",
                   c."defaultSalesType" as "counterpartyDefaultSalesType",
                   COALESCE(pt."isVat", FALSE) as "counterpartyPriceTypeIsVat",
                   w.name as "warehouseName",
                   COALESCE(
                       o.name,
                       CASE WHEN r."salesType" = 'з ПДВ' OR c."defaultSalesType" = 'з ПДВ' THEN vat_o.name ELSE NULL END,
                       def_o.name
                   ) as "organizationName",
                   COALESCE(
                       NULLIF(o.requisites, '{}'::jsonb),
                       CASE WHEN r."salesType" = 'з ПДВ' OR c."defaultSalesType" = 'з ПДВ' THEN NULLIF(vat_o.requisites, '{}'::jsonb) ELSE NULL END,
                       def_o.requisites
                   ) as "organizationRequisites",
                   COALESCE(
                       NULLIF(TRIM(o."fullDetails"), ''),
                       CASE WHEN r."salesType" = 'з ПДВ' OR c."defaultSalesType" = 'з ПДВ' THEN NULLIF(TRIM(vat_o."fullDetails"), '') ELSE NULL END,
                       def_o."fullDetails"
                   ) as "organizationFullDetails"
            FROM "Realization" r
            LEFT JOIN "Counterparty" c ON r."counterpartyId" = c.id
            LEFT JOIN "PriceType" pt ON c."priceTypeId" = pt.id
            LEFT JOIN "Warehouse" w ON r."warehouseId" = w.id
            LEFT JOIN "Organization" o ON c."organizationId" = o.id
            LEFT JOIN LATERAL (
                SELECT name, requisites, "fullDetails"
                FROM "Organization"
                WHERE "salesTypes" ? 'з ПДВ'
                ORDER BY "createdAt" ASC
                LIMIT 1
            ) vat_o ON TRUE
            LEFT JOIN LATERAL (
                SELECT name, requisites, "fullDetails"
                FROM "Organization"
                WHERE "isDefault" = TRUE
                ORDER BY "createdAt" ASC
                LIMIT 1
            ) def_o ON TRUE
            WHERE r.id = $1
        `;
        let values: any[] = [id];
        
        const allowedWarehouses = getUserAllowedWarehouses(user);
        if (allowedWarehouses !== null) {
            if (allowedWarehouses.length > 0) {
                fetchSql += ` AND r."warehouseId"::text = ANY($2::text[])`;
                values.push(allowedWarehouses);
            } else {
                fetchSql += ` AND 1=0`;
            }
        }

        const realization = await pool.query(fetchSql, values);

        if ((realization.rowCount || 0) === 0) return res.status(404).json({ message: 'Realization not found or access denied' });

        const items = await pool.query(`
            SELECT ri.*,
                   p.name as "productName",
                   p."officialName" as "officialName",
                   COALESCE(p.unit, 'кг') as "unit",
                   p.category as "category",
                   COALESCE(p.weight, 0) as "weight"
            FROM "RealizationItem" ri
            LEFT JOIN "Product" p ON ri."productId" = p.id::text -- Cast for compatibility if product id is distinct type
            WHERE ri."realizationId" = $1
            ORDER BY ri."sortOrder" ASC NULLS LAST, ri."createdAt" ASC
        `, [id]);

        res.json({
            ...realization.rows[0],
            items: items.rows
        });
    } catch (error) {
        console.error('Error fetching realization details:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

// Save Official VAT Invoice & TTN fields (allowed for both DRAFT and POSTED realizations)
router.patch('/:id/official-docs', userAuth, requireFeature('official_docs_ttn'), async (req, res) => {
    const { id } = req.params;
    const {
        accountingNumber,
        driverName,
        driverPosition,
        vehicleInfo,
        vehicleLength,
        vehicleWidth,
        vehicleHeight,
        transportType,
    } = req.body || {};

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const cleanAcc = typeof accountingNumber === 'string' ? accountingNumber.trim() : null;
        const cleanDriver = typeof driverName === 'string' ? driverName.trim() : null;
        const cleanDriverPos = typeof driverPosition === 'string' ? driverPosition.trim() : null;
        const cleanVehicle = typeof vehicleInfo === 'string' ? vehicleInfo.trim() : null;
        const cleanLen = typeof vehicleLength === 'string' ? vehicleLength.trim() : null;
        const cleanWidth = typeof vehicleWidth === 'string' ? vehicleWidth.trim() : null;
        const cleanHeight = typeof vehicleHeight === 'string' ? vehicleHeight.trim() : null;
        const cleanTransportType = typeof transportType === 'string' && transportType.trim()
            ? transportType.trim()
            : 'міжміський';

        const updateRes = await client.query(
            `UPDATE "Realization"
             SET "accountingNumber" = $2,
                 "driverName" = $3,
                 "driverPosition" = $4,
                 "vehicleInfo" = $5,
                 "vehicleLength" = $6,
                 "vehicleWidth" = $7,
                 "vehicleHeight" = $8,
                 "transportType" = $9,
                 "updatedAt" = NOW()
             WHERE id = $1
             RETURNING id, "accountingNumber", "driverName", "driverPosition", "vehicleInfo", "vehicleLength", "vehicleWidth", "vehicleHeight", "transportType"`,
            [
                id,
                cleanAcc || null,
                cleanDriver || null,
                cleanDriverPos || null,
                cleanVehicle || null,
                cleanLen || null,
                cleanWidth || null,
                cleanHeight || null,
                cleanTransportType,
            ]
        );

        if ((updateRes.rowCount || 0) === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Realization not found' });
        }

        // Persist driver preset for quick selection in future realizations
        if (cleanDriver) {
            await client.query(
                `INSERT INTO "TtnPreset" ("type", "value", "meta", "lastUsedAt")
                 VALUES ('driver', $1, $2::jsonb, NOW())
                 ON CONFLICT ("tenantId", "type", "value") DO UPDATE
                 SET "meta" = CASE
                         WHEN COALESCE($2::jsonb->>'position', '') != '' THEN $2::jsonb
                         ELSE "TtnPreset"."meta"
                     END,
                     "lastUsedAt" = NOW()`,
                [cleanDriver, JSON.stringify({ position: cleanDriverPos || '' })]
            );
        }

        // Persist vehicle preset with dimensions for quick selection in future realizations
        if (cleanVehicle) {
            await client.query(
                `INSERT INTO "TtnPreset" ("type", "value", "meta", "lastUsedAt")
                 VALUES ('vehicle', $1, $2::jsonb, NOW())
                 ON CONFLICT ("tenantId", "type", "value") DO UPDATE
                 SET "meta" = $2::jsonb,
                     "lastUsedAt" = NOW()`,
                [
                    cleanVehicle,
                    JSON.stringify({
                        length: cleanLen || '6',
                        width: cleanWidth || '1.97',
                        height: cleanHeight || '2.35',
                        transportType: cleanTransportType,
                    }),
                ]
            );
        }

        await client.query('COMMIT');
        res.json(updateRes.rows[0]);
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error saving official docs metadata:', error);
        res.status(500).json({ message: 'Failed to save official invoice / TTN metadata' });
    } finally {
        client.release();
    }
});

// Create Manual Realization
router.post('/', userAuth, async (req, res) => {
    let { date, counterpartyId, warehouseId, amount, comment, items, salesType, priceIncludesVat } = req.body;
    const user = (req as AuthRequest).user;
    
    // Validate allowed warehouses for non-admins
    if (user && user.role !== 'admin') {
        const allowedWarehouses = Array.from(new Set([
            ...(user.warehouseId ? [user.warehouseId] : []),
            ...(Array.isArray(user.visibleWarehouses) ? user.visibleWarehouses : [])
        ]));
        if (allowedWarehouses.length > 0) {
            if (!warehouseId || !allowedWarehouses.includes(warehouseId)) {
                warehouseId = user.warehouseId || allowedWarehouses[0];
            }
        }
    }
    
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        // Number Generation
        const number = await generateDocNumber('Realization', new Date(), 'number');
        const userId = (req as AuthRequest).user?.id;

        const isNetVatMode = priceIncludesVat === false;
        let finalAmount = Number(amount || 0);
        let preparedItems: Array<{
            productId: string;
            quantity: number;
            price: number;
            priceNoVat: number | null;
            totalNoVat: number | null;
            total: number;
        }> = [];

        if (items && Array.isArray(items)) {
            if (isNetVatMode) {
                const calc = calculateVatDocumentTotals(
                    items.map((item: any) => ({
                        productId: item.productId,
                        quantity: Number(item.quantity || 0),
                        priceNoVat: Number(item.priceNoVat ?? item.sellPrice ?? item.price ?? 0),
                    }))
                );
                finalAmount = calc.totalWithVat;
                preparedItems = calc.items.map((it) => ({
                    productId: it.productId,
                    quantity: it.quantity,
                    price: it.priceNoVat,
                    priceNoVat: it.priceNoVat,
                    totalNoVat: it.totalNoVat,
                    total: it.totalWithVat,
                }));
            } else {
                preparedItems = items.map((item: any) => {
                    const qty = Number(item.quantity || 0);
                    const p = Number(item.sellPrice ?? item.price ?? 0);
                    const tot = item.total !== undefined ? Number(item.total) : round2(qty * p);
                    return {
                        productId: item.productId,
                        quantity: qty,
                        price: p,
                        priceNoVat: null,
                        totalNoVat: null,
                        total: tot,
                    };
                });
            }
        }

        // Insert Header
        const realizationRes = await client.query(`
            INSERT INTO "Realization" (
                "date", "number", "counterpartyId", "warehouseId", "status", "amount", "currency", "createdBy", "comment", "salesType", "priceIncludesVat"
            ) VALUES (
               COALESCE($1, NOW()), $2, $3, $4, 'DRAFT', $5, 'UAH', $6, $7, COALESCE($8, 'Готівковий'), $9
            ) RETURNING id
        `, [date, number, counterpartyId, warehouseId, finalAmount, userId, comment, salesType, !isNetVatMode]);

        const realizationId = realizationRes.rows[0].id;

        // Insert Items
        for (const [index, item] of preparedItems.entries()) {
            await client.query(`
                INSERT INTO "RealizationItem" ("realizationId", "productId", "quantity", "price", "priceNoVat", "totalNoVat", "total", "sortOrder")
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            `, [
                realizationId,
                item.productId,
                item.quantity,
                item.price,
                item.priceNoVat,
                item.totalNoVat,
                item.total,
                index
            ]);
        }

        await client.query('COMMIT');
        res.status(201).json({ id: realizationId, message: 'Realization created successfully' });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error creating manual realization:', error);
        res.status(500).json({ message: error instanceof Error ? error.message : 'Server error' });
    } finally {
        client.release();
    }
});

// Create Realization from Order
router.post('/from-order/:orderId', userAuth, async (req, res) => {
    const { orderId } = req.params;
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        // 1. Fetch Order
        const orderRes = await client.query('SELECT * FROM "Order" WHERE id = $1', [orderId]);
        if ((orderRes.rowCount || 0) === 0) throw new Error('Order not found');
        const order = orderRes.rows[0];

        // 2. Fetch Order Items in specific order. JSON array in Order preserves insertion order.
        let items: any[] = [];
        const rawItems = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
        
        if (rawItems && Array.isArray(rawItems) && rawItems.length > 0) {
            items = rawItems.map((i: any) => ({
                productId: i.productId || i.id,
                quantity: i.quantity !== undefined ? i.quantity : i.count,
                sellPrice: i.sellPrice !== undefined ? i.sellPrice : i.price
            }));
        } else {
            // Fallback to table if JSON doesn't exist
            const itemsRes = await client.query('SELECT * FROM "OrderItem" WHERE "orderId" = $1', [orderId]);
            items = itemsRes.rows;
        }

        // 3. Determine Warehouse and Sales Type (from Counterparty or Default)
        let warehouseId = null;
        let salesType = 'Готівковий';
        if (order.counterpartyId) {
            const cpRes = await client.query('SELECT "warehouseId", "defaultSalesType" FROM "Counterparty" WHERE id = $1', [order.counterpartyId]);
            if ((cpRes.rowCount || 0) > 0) {
                warehouseId = cpRes.rows[0].warehouseId;
                salesType = cpRes.rows[0].defaultSalesType || 'Готівковий';
            }
        }

        // Fallback to Main Warehouse if not set
        if (!warehouseId) {
            const whRes = await client.query('SELECT id FROM "Warehouse" LIMIT 1');
            if ((whRes.rowCount || 0) > 0) warehouseId = whRes.rows[0].id;
        }

        // 4. Generate Number
        const number = await generateDocNumber('Realization', new Date(), 'number');

        const isNetVatMode = order.priceIncludesVat === false;
        let finalAmount = Number(order.total || 0);
        let preparedItems: Array<{
            productId: string;
            quantity: number;
            price: number;
            priceNoVat: number | null;
            totalNoVat: number | null;
            total: number;
        }> = [];

        if (isNetVatMode) {
            const calc = calculateVatDocumentTotals(
                items.map((item: any) => ({
                    productId: item.productId,
                    quantity: Number(item.quantity || 0),
                    priceNoVat: Number(item.sellPrice ?? item.price ?? 0),
                }))
            );
            finalAmount = calc.totalWithVat;
            preparedItems = calc.items.map((it) => ({
                productId: it.productId,
                quantity: it.quantity,
                price: it.priceNoVat,
                priceNoVat: it.priceNoVat,
                totalNoVat: it.totalNoVat,
                total: it.totalWithVat,
            }));
        } else {
            preparedItems = items.map((item: any) => {
                const qty = Number(item.quantity || 0);
                const p = Number(item.sellPrice ?? item.price ?? 0);
                return {
                    productId: item.productId,
                    quantity: qty,
                    price: p,
                    priceNoVat: null,
                    totalNoVat: null,
                    total: round2(qty * p),
                };
            });
        }

        // 5. Create Realization Header
        const userId = (req as AuthRequest).user?.id;

        const realizationRes = await client.query(`
            INSERT INTO "Realization" (
                "date", "number", "counterpartyId", "warehouseId", "status", "amount", "currency", "createdBy", "orderId", "salesType", "priceIncludesVat"
            ) VALUES (
               NOW(), $1, $2, $3, 'DRAFT', $4, $5, $6, $7, $8, $9
            ) RETURNING id
        `, [number, order.counterpartyId, warehouseId, finalAmount, order.currency, userId, orderId, salesType, !isNetVatMode]);

        // Update Order Status to ACCEPTED
        await client.query(`UPDATE "Order" SET "status" = 'ACCEPTED', "updatedAt" = NOW() WHERE "id" = $1`, [orderId]);

        const realizationId = realizationRes.rows[0].id;

        // 6. Create Realization Items
        for (const [index, item] of preparedItems.entries()) {
            await client.query(`
                INSERT INTO "RealizationItem" ("realizationId", "productId", "quantity", "price", "priceNoVat", "totalNoVat", "total", "sortOrder")
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            `, [
                realizationId,
                item.productId,
                item.quantity,
                item.price,
                item.priceNoVat,
                item.totalNoVat,
                item.total,
                index
            ]);
        }

        await client.query('COMMIT');
        res.status(201).json({ id: realizationId, message: 'Realization created successfully' });

    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error creating realization from order:', error);
        res.status(500).json({ message: error instanceof Error ? error.message : 'Server error' });
    } finally {
        client.release();
    }
});

// Edit Realization
router.put('/:id', userAuth, async (req, res) => {
    const { id } = req.params;
    const { date, counterpartyId, warehouseId, amount, items, comment, salesType, priceIncludesVat } = req.body;
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        // Check if exists and not posted
        const realRes = await client.query('SELECT status, "priceIncludesVat" FROM "Realization" WHERE id = $1', [id]);
        if (realRes.rowCount === 0) throw new Error('Realization not found');
        if (realRes.rows[0].status === 'POSTED') throw new Error('Cannot edit a POSTED realization');

        const effectivePriceIncludesVat =
            priceIncludesVat !== undefined
                ? Boolean(priceIncludesVat)
                : realRes.rows[0].priceIncludesVat !== false;

        let finalAmount = amount;
        let preparedItems: Array<{
            productId: string;
            quantity: number;
            price: number;
            priceNoVat: number | null;
            totalNoVat: number | null;
            total: number;
        }> | null = null;

        if (items && Array.isArray(items)) {
            if (!effectivePriceIncludesVat) {
                const calc = calculateVatDocumentTotals(
                    items.map((item: any) => ({
                        productId: item.productId,
                        quantity: Number(item.quantity || 0),
                        priceNoVat: Number(item.priceNoVat ?? item.sellPrice ?? item.price ?? 0),
                    }))
                );
                finalAmount = calc.totalWithVat;
                preparedItems = calc.items.map((it) => ({
                    productId: it.productId,
                    quantity: it.quantity,
                    price: it.priceNoVat,
                    priceNoVat: it.priceNoVat,
                    totalNoVat: it.totalNoVat,
                    total: it.totalWithVat,
                }));
            } else {
                preparedItems = items.map((item: any) => {
                    const qty = Number(item.quantity || 0);
                    const p = Number(item.sellPrice ?? item.price ?? 0);
                    const tot = item.total !== undefined ? Number(item.total) : round2(qty * p);
                    return {
                        productId: item.productId,
                        quantity: qty,
                        price: p,
                        priceNoVat: null,
                        totalNoVat: null,
                        total: tot,
                    };
                });
            }
        }

        // Update Header
        await client.query(`
            UPDATE "Realization"
            SET "date" = COALESCE($1, "date"),
                "counterpartyId" = COALESCE($2, "counterpartyId"),
                "warehouseId" = COALESCE($3, "warehouseId"),
                "comment" = COALESCE($4, "comment"),
                "amount" = COALESCE($5, "amount"),
                "salesType" = COALESCE($7, "salesType"),
                "priceIncludesVat" = $8,
                "updatedAt" = NOW()
            WHERE id = $6
        `, [date, counterpartyId, warehouseId, comment, finalAmount, id, salesType, effectivePriceIncludesVat]);

        // If items are provided, wipe and recreate (easier than delta patching)
        if (preparedItems) {
            await client.query('DELETE FROM "RealizationItem" WHERE "realizationId" = $1', [id]);
            for (const [index, item] of preparedItems.entries()) {
                await client.query(`
                    INSERT INTO "RealizationItem" ("realizationId", "productId", "quantity", "price", "priceNoVat", "totalNoVat", "total", "sortOrder")
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                `, [id, item.productId, item.quantity, item.price, item.priceNoVat, item.totalNoVat, item.total, index]);
            }
        }

        await client.query('COMMIT');
        res.json({ success: true });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error updating realization:', error);
        res.status(500).json({ message: error instanceof Error ? error.message : 'Server error' });
    } finally {
        client.release();
    }
});

// POST (Провести) Realization

router.post('/:id/post', userAuth, async (req, res) => {
    try {
        const result = await RealizationService.post(req.params.id as string);
        res.json(result);
    } catch (error: any) {
        console.error('Error posting realization:', error);
        try {
            const parsed = JSON.parse(error.message);
            if (parsed.code === 'INSUFFICIENT_STOCK') {
                return res.status(400).json({ error: parsed });
            }
        } catch(e) {}
        res.status(400).json({ message: error instanceof Error ? error.message : 'Failed to post' });
    }
});

// UNPOST (розпровести) Realization

// UNPOST (розпровести) Realization
router.post('/:id/unpost', userAuth, requirePermission('canUnpostRealization'), async (req: AuthRequest, res) => {
    const id = req.params.id as string;
    const reasonStr = typeof req.body?.reason === 'string' ? req.body.reason : 'Документ розпроведено';
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // Check for linked cash payment allocations
        const paymentCheck = await client.query('SELECT COUNT(*) FROM "PaymentAllocation" WHERE "documentId" = $1 AND "documentType" = \'REALIZATION\'', [id]);
        if (Number(paymentCheck.rows[0].count) > 0) {
            throw new Error('Неможливо розпровести накладну: за нею зафіксовані касові оплати. Спочатку скасуйте або відв’яжіть ці оплати.');
        }

        const oldDoc = await client.query('SELECT * FROM "Realization" WHERE id = $1', [id]);

        const result = await RealizationService.unpost(id, client);

        // Audit Log
        await AuditService.log(client, {
            userId: req.user?.id,
            userName: req.user?.name || req.user?.username,
            userRole: req.user?.role,
            action: 'UNPOST',
            entity: 'Realization',
            entityId: id,
            oldData: oldDoc.rows[0] || null,
            reason: reasonStr
        });

        await client.query('COMMIT');
        res.json(result);
    } catch (error: any) {
        await client.query('ROLLBACK');
        console.error('UNPOST ERROR:', error);
        res.status(400).json({ message: error.message || 'Failed to unpost realization' });
    } finally {
        client.release();
    }
});

// Delete Realization
router.delete('/:id', userAuth, requirePermission('canDeleteRealization'), async (req: AuthRequest, res) => {
    const id = req.params.id as string;
    const reason = (typeof req.body?.reason === 'string' ? req.body.reason : typeof req.query?.reason === 'string' ? req.query.reason : undefined) || 'Видалення накладної';
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        
        const checkRes = await client.query('SELECT * FROM "Realization" WHERE id = $1', [id]);
        if ((checkRes.rowCount || 0) === 0) {
            throw new Error('Realization not found');
        }
        
        const doc = checkRes.rows[0];
        if (doc.status === 'POSTED') {
            throw new Error('Cannot delete a posted realization. Unpost it first.');
        }

        await client.query(`
            UPDATE "Realization"
            SET "isDeleted" = TRUE, "deletedBy" = $2, "deleteReason" = $3, "updatedAt" = NOW()
            WHERE id = $1
        `, [id, req.user?.id || null, reason]);

        // Audit Log
        await AuditService.log(client, {
            userId: req.user?.id,
            userName: req.user?.name || req.user?.username,
            userRole: req.user?.role,
            action: 'DELETE',
            entity: 'Realization',
            entityId: id,
            oldData: doc,
            reason: reason
        });

        await client.query('COMMIT');
        res.json({ success: true, message: 'Realization deleted successfully' });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error deleting realization:', error);
        res.status(400).json({ message: error instanceof Error ? error.message : 'Failed to delete' });
    } finally {
        client.release();
    }
});

export default router;
