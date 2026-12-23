import pool from '../db.js';
import { priceNoVatToWithVat } from '../utils/vatCalc.js';

export interface CreateClientPriceDocDto {
    date?: string | Date;
    counterpartyId: string;
    comment?: string;
    roundingMethod?: 'UP' | 'DOWN';
    roundingValue?: number;
    items: {
        productId: string;
        costPrice: number;
        basePrice: number;
        discountPercent: number;
    }[];
}

const FLOAT_EPSILON = 1e-9;

export const calculateClientFinalPrice = (
    basePrice: number,
    discountPercent: number,
    roundingMethod: string = 'UP',
    roundingValue?: number | undefined
): number => {
    if (!Number.isFinite(basePrice) || basePrice === 0) {
        return 0;
    }
    if (!discountPercent || discountPercent === 0) {
        return Math.round((basePrice + Number.EPSILON) * 100) / 100;
    }
    const discountFactor = (100 - discountPercent) / 100;
    const raw = basePrice * discountFactor;
    if (!Number.isFinite(raw) || raw === 0) {
        return 0;
    }
    let result = raw;
    if (roundingValue && roundingValue > 0) {
        const scaled = raw / roundingValue;
        if (roundingMethod === 'DOWN') {
            result = Math.floor(scaled + FLOAT_EPSILON) * roundingValue;
        } else {
            result = Math.ceil(scaled - FLOAT_EPSILON) * roundingValue;
        }
    } else {
        const scaled = raw * 100;
        if (roundingMethod === 'DOWN') {
            result = Math.floor(scaled + FLOAT_EPSILON) / 100;
        } else {
            result = Math.ceil(scaled - FLOAT_EPSILON) / 100;
        }
    }
    return Math.round((result + Number.EPSILON) * 100) / 100;
};

export const resolveLiveBasePrice = (
    rawProductPrices: any,
    priceTypeSlug?: string | null,
    priceTypeId?: string | null,
    pjBasePrice?: number | null,
    fallbackPrice: number = 0
): number => {
    let productPrices = rawProductPrices;
    if (typeof productPrices === 'string') {
        try {
            productPrices = JSON.parse(productPrices);
        } catch {
            productPrices = null;
        }
    }

    const hasNumericValue = (obj: any, key?: string | null): boolean => {
        if (!obj || typeof obj !== 'object' || !key) return false;
        const val = obj[key];
        return val !== undefined && val !== null && String(val).trim() !== '' && !Number.isNaN(Number(val));
    };

    const trimmedSlug = priceTypeSlug ? priceTypeSlug.trim() : null;

    if (productPrices && typeof productPrices === 'object') {
        if (hasNumericValue(productPrices, priceTypeSlug)) {
            return Number(productPrices[priceTypeSlug!]);
        }
        if (trimmedSlug && trimmedSlug !== priceTypeSlug && hasNumericValue(productPrices, trimmedSlug)) {
            return Number(productPrices[trimmedSlug]);
        }
        if (hasNumericValue(productPrices, priceTypeId)) {
            return Number(productPrices[priceTypeId!]);
        }
        if (!priceTypeSlug && !priceTypeId && hasNumericValue(productPrices, 'standard')) {
            return Number(productPrices['standard']);
        }
    }

    if (pjBasePrice !== undefined && pjBasePrice !== null && Number(pjBasePrice) > 0) {
        return Number(pjBasePrice);
    }

    // Do NOT silently fall back to 'standard' when a specific priceType is assigned —
    // matches OrderForm (price.utils.ts) so missing prices for e.g. "РРТ+ПДВ" don't show "РРТ".
    if (!priceTypeSlug && !priceTypeId && hasNumericValue(productPrices, 'standard')) {
        return Number(productPrices['standard']);
    }

    return Number(fallbackPrice) || 0;
};

export class ClientPriceDocumentService {
    /**
     * Get list of Client Price Documents with filters
     */
    static async getAll(filters: { counterpartyId?: string; status?: string; search?: string }) {
        let query = `
            SELECT 
                cpd.*,
                c.name as "counterpartyName",
                COALESCE(cp_pt.name, doc_pt.name) as "priceTypeName",
                COALESCE(cp_pt."isVat", doc_pt."isVat", FALSE) as "priceTypeIsVat",
                u1.email as "createdByName",
                u2.email as "postedByName"
            FROM "ClientPriceDocument" cpd
            JOIN "Counterparty" c ON cpd."counterpartyId" = c.id
            LEFT JOIN "PriceType" cp_pt ON c."priceTypeId" = cp_pt.id
            LEFT JOIN "PriceType" doc_pt ON cpd."priceTypeId" = doc_pt.id
            LEFT JOIN "User" u1 ON cpd."createdBy" = u1.id
            LEFT JOIN "User" u2 ON cpd."postedBy" = u2.id
            WHERE COALESCE(cpd."isDeleted", false) = false
        `;
        const params: any[] = [];
        let paramIdx = 1;

        if (filters.counterpartyId) {
            query += ` AND cpd."counterpartyId" = $${paramIdx++}`;
            params.push(filters.counterpartyId);
        }

        if (filters.status) {
            query += ` AND cpd."status" = $${paramIdx++}`;
            params.push(filters.status);
        }

        if (filters.search) {
            query += ` AND (cpd."number" ILIKE $${paramIdx} OR c.name ILIKE $${paramIdx})`;
            params.push(`%${filters.search}%`);
            paramIdx++;
        }

        query += ` ORDER BY cpd."date" DESC, cpd."createdAt" DESC`;

        const res = await pool.query(query, params);
        return res.rows;
    }

    /**
     * Get document by ID with items
     */
    static async getById(id: string) {
        const docRes = await pool.query(`
            SELECT 
                cpd.*,
                c.name as "counterpartyName",
                COALESCE(c."priceTypeId", cpd."priceTypeId") as "effectivePriceTypeId",
                COALESCE(cp_pt.name, doc_pt.name) as "priceTypeName",
                COALESCE(cp_pt.slug, doc_pt.slug) as "effectivePriceTypeSlug",
                COALESCE(cp_pt."isVat", doc_pt."isVat", FALSE) as "priceTypeIsVat",
                u1.email as "createdByName",
                u2.email as "postedByName"
            FROM "ClientPriceDocument" cpd
            JOIN "Counterparty" c ON cpd."counterpartyId" = c.id
            LEFT JOIN "PriceType" cp_pt ON c."priceTypeId" = cp_pt.id
            LEFT JOIN "PriceType" doc_pt ON cpd."priceTypeId" = doc_pt.id
            LEFT JOIN "User" u1 ON cpd."createdBy" = u1.id
            LEFT JOIN "User" u2 ON cpd."postedBy" = u2.id
            WHERE cpd.id = $1 AND COALESCE(cpd."isDeleted", false) = false
        `, [id]);

        if (docRes.rows.length === 0) {
            throw new Error('Документ установки цін клієнта не знайдено');
        }

        const doc = docRes.rows[0];
        const effectivePriceTypeId = doc.effectivePriceTypeId ? String(doc.effectivePriceTypeId).trim() : null;
        const effectivePriceTypeSlug = doc.effectivePriceTypeSlug !== null && doc.effectivePriceTypeSlug !== undefined && String(doc.effectivePriceTypeSlug).length > 0
            ? String(doc.effectivePriceTypeSlug)
            : null;
        const priceTypeIsVat = Boolean(doc.priceTypeIsVat);
        const roundingMethod = doc.roundingMethod || 'UP';
        const roundingValue = doc.roundingValue !== null && doc.roundingValue !== undefined ? Number(doc.roundingValue) : null;

        let itemsQuery = `
            SELECT 
                cpdi.*,
                COALESCE(p.barcode, SUBSTRING(p.id::text, 1, 8)) as "productCode",
                p.name as "productName",
                p.unit as "productUnit",
                COALESCE(p.category, 'Без категорії') as "category",
                p.prices as "productPrices",
                pb."enterPrice" as "liveCostPrice"
        `;
        const itemsParams: any[] = [id];

        if (effectivePriceTypeId) {
            itemsQuery += `, COALESCE(pj."newPrice", 0) as "pjBasePrice"
            FROM "ClientPriceDocumentItem" cpdi
            JOIN "Product" p ON cpdi."productId" = p.id
            LEFT JOIN (
                SELECT DISTINCT ON ("productId") "productId", "enterPrice"
                FROM "ProductBatch"
                ORDER BY "productId", "createdAt" DESC
            ) pb ON pb."productId" = p.id
            LEFT JOIN (
                SELECT DISTINCT ON ("productId") "productId", "newPrice"
                FROM "PriceJournal"
                WHERE "priceTypeId" = $2
                ORDER BY "productId", "effectiveDate" DESC, "createdAt" DESC
            ) pj ON pj."productId" = p.id
            WHERE cpdi."documentId" = $1
            ORDER BY COALESCE(p.category, 'Без категорії') ASC, p.name ASC`;
            itemsParams.push(effectivePriceTypeId);
        } else {
            itemsQuery += `, 0 as "pjBasePrice"
            FROM "ClientPriceDocumentItem" cpdi
            JOIN "Product" p ON cpdi."productId" = p.id
            LEFT JOIN (
                SELECT DISTINCT ON ("productId") "productId", "enterPrice"
                FROM "ProductBatch"
                ORDER BY "productId", "createdAt" DESC
            ) pb ON pb."productId" = p.id
            WHERE cpdi."documentId" = $1
            ORDER BY COALESCE(p.category, 'Без категорії') ASC, p.name ASC`;
        }

        const itemsRes = await pool.query(itemsQuery, itemsParams);

        const { effectivePriceTypeId: _eptId, effectivePriceTypeSlug: _eptSlug, ...cleanDoc } = doc;

        return {
            ...cleanDoc,
            priceTypeId: effectivePriceTypeId || cleanDoc.priceTypeId,
            priceTypeIsVat,
            roundingValue,
            items: itemsRes.rows.map(item => {
                const { productPrices, pjBasePrice, liveCostPrice, ...cleanItem } = item;
                const savedBasePrice = Number(cleanItem.basePrice) || 0;
                const savedFinalPrice = Number(cleanItem.finalPrice) || 0;
                const discountPercent = Number(cleanItem.discountPercent) || 0;
                const resolvedCostPrice = liveCostPrice !== null && liveCostPrice !== undefined
                    ? Number(liveCostPrice)
                    : (Number(cleanItem.costPrice) || 0);
                // When a specific priceType is assigned, missing price in Product.prices/PriceJournal resolves to 0
                // instead of keeping a stale savedBasePrice from an older priceType.
                const fallbackBase = effectivePriceTypeId ? 0 : savedBasePrice;
                const liveBasePrice = resolveLiveBasePrice(
                    productPrices,
                    effectivePriceTypeSlug,
                    effectivePriceTypeId,
                    pjBasePrice,
                    fallbackBase
                );
                const liveFinalPrice = calculateClientFinalPrice(
                    liveBasePrice,
                    discountPercent,
                    roundingMethod,
                    roundingValue || undefined
                );

                return {
                    ...cleanItem,
                    category: cleanItem.category || 'Без категорії',
                    costPrice: resolvedCostPrice,
                    basePrice: liveBasePrice,
                    basePriceWithVat: priceTypeIsVat ? priceNoVatToWithVat(liveBasePrice) : null,
                    savedBasePrice,
                    discountPercent,
                    finalPrice: liveFinalPrice,
                    finalPriceNoVat: liveFinalPrice,
                    finalPriceWithVat: priceTypeIsVat ? priceNoVatToWithVat(liveFinalPrice) : null,
                    savedFinalPrice
                };
            })
        };
    }

    /**
     * Prepare initial items list for a selected counterparty
     * Loads active products filtered by organization categories if configured
     */
    static async prepareItems(counterpartyId: string) {
        if (!counterpartyId || typeof counterpartyId !== 'string') {
            throw new Error('Невалідний ID контрагента');
        }

        const cpRes = await pool.query(`
            SELECT 
                c.id, 
                c.name, 
                c."priceTypeId", 
                c."organizationId", 
                COALESCE(o.categories, def_o.categories) as "orgCategories", 
                pt.name as "priceTypeName", 
                pt.slug as "priceTypeSlug",
                COALESCE(pt."isVat", FALSE) as "priceTypeIsVat"
            FROM "Counterparty" c
            LEFT JOIN "Organization" o ON c."organizationId" = o.id
            LEFT JOIN "Organization" def_o ON (def_o."isDefault" = TRUE OR def_o.id IS NOT NULL)
            LEFT JOIN "PriceType" pt ON c."priceTypeId" = pt.id
            WHERE c.id = $1
            ORDER BY def_o."isDefault" DESC NULLS LAST, def_o."createdAt" ASC
            LIMIT 1
        `, [counterpartyId]);

        if (cpRes.rows.length === 0) {
            throw new Error('Контрагента не знайдено');
        }

        const counterparty = cpRes.rows[0];
        const validPriceTypeId = (counterparty.priceTypeId && String(counterparty.priceTypeId).trim()) ? String(counterparty.priceTypeId).trim() : null;
        const priceTypeIsVat = Boolean(counterparty.priceTypeIsVat);

        // Parse organization categories if configured
        let orgCategoriesList: string[] = [];
        const rawCategories = counterparty.orgCategories;
        if (rawCategories) {
            if (Array.isArray(rawCategories)) {
                orgCategoriesList = rawCategories.map((c: any) => String(c).trim()).filter(Boolean);
            } else if (typeof rawCategories === 'string') {
                try {
                    const parsed = JSON.parse(rawCategories);
                    if (Array.isArray(parsed)) {
                        orgCategoriesList = parsed.map((c: any) => String(c).trim()).filter(Boolean);
                    }
                } catch (e) {
                    orgCategoriesList = rawCategories.split(',').map(s => s.trim()).filter(Boolean);
                }
            }
        }

        let query = `
            SELECT 
                p.id as "productId",
                COALESCE(p.barcode, SUBSTRING(p.id::text, 1, 8)) as "productCode",
                p.name as "productName",
                p.unit as "productUnit",
                COALESCE(p.category, 'Без категорії') as "category",
                p.prices as "productPrices",
                COALESCE(pb."enterPrice", 0) as "costPrice",
                COALESCE(cdm."discountPercent", 0) as "currentDiscountPercent"
        `;

        const queryParams: any[] = [counterpartyId];
        let paramIdx = 2;

        if (validPriceTypeId) {
            query += `, COALESCE(pj."newPrice", 0) as "pjBasePrice"
            FROM "Product" p
            LEFT JOIN (
                SELECT DISTINCT ON ("productId") "productId", "enterPrice"
                FROM "ProductBatch"
                ORDER BY "productId", "createdAt" DESC
            ) pb ON pb."productId" = p.id
            LEFT JOIN (
                SELECT DISTINCT ON ("productId") "productId", "newPrice"
                FROM "PriceJournal"
                WHERE "priceTypeId" = $${paramIdx++}
                ORDER BY "productId", "effectiveDate" DESC, "createdAt" DESC
            ) pj ON pj."productId" = p.id
            LEFT JOIN (
                SELECT DISTINCT ON ("productId") "productId", "discountPercent"
                FROM "CounterpartyDiscountMatrix"
                WHERE "counterpartyId" = $1
                ORDER BY "productId", "updatedAt" DESC
            ) cdm ON cdm."productId" = p.id
            WHERE COALESCE(p."deleted", false) = false`;
            queryParams.push(validPriceTypeId);
        } else {
            query += `, 0 as "pjBasePrice"
            FROM "Product" p
            LEFT JOIN (
                SELECT DISTINCT ON ("productId") "productId", "enterPrice"
                FROM "ProductBatch"
                ORDER BY "productId", "createdAt" DESC
            ) pb ON pb."productId" = p.id
            LEFT JOIN (
                SELECT DISTINCT ON ("productId") "productId", "discountPercent"
                FROM "CounterpartyDiscountMatrix"
                WHERE "counterpartyId" = $1
                ORDER BY "productId", "updatedAt" DESC
            ) cdm ON cdm."productId" = p.id
            WHERE COALESCE(p."deleted", false) = false`;
        }

        if (orgCategoriesList.length > 0) {
            const lowerCategories = orgCategoriesList.map(c => c.toLowerCase());
            query += ` AND LOWER(TRIM(p.category)) = ANY($${paramIdx++}::text[])`;
            queryParams.push(lowerCategories);
        }

        query += ` ORDER BY COALESCE(p.category, 'Без категорії') ASC, p.name ASC`;

        const itemsRes = await pool.query(query, queryParams);

        return {
            counterpartyId: counterparty.id,
            counterpartyName: counterparty.name,
            priceTypeId: counterparty.priceTypeId || null,
            priceTypeName: counterparty.priceTypeName || 'Не призначено',
            priceTypeIsVat,
            items: itemsRes.rows.map(row => {
                const costPrice = Number(row.costPrice) || 0;
                const basePrice = resolveLiveBasePrice(
                    row.productPrices,
                    counterparty.priceTypeSlug,
                    validPriceTypeId,
                    row.pjBasePrice,
                    0
                );

                const discountPercent = Number(row.currentDiscountPercent) || 0;
                const finalPrice = calculateClientFinalPrice(basePrice, discountPercent, 'UP');

                return {
                    productId: row.productId,
                    productCode: row.productCode || '',
                    productName: row.productName || '',
                    productUnit: row.productUnit || 'шт',
                    category: row.category || 'Без категорії',
                    costPrice,
                    basePrice,
                    basePriceWithVat: priceTypeIsVat ? priceNoVatToWithVat(basePrice) : null,
                    discountPercent,
                    finalPrice,
                    finalPriceNoVat: finalPrice,
                    finalPriceWithVat: priceTypeIsVat ? priceNoVatToWithVat(finalPrice) : null
                };
            })
        };
    }

    /**
     * Create draft document
     */
    static async create(dto: CreateClientPriceDocDto, userId?: number) {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            const cpRes = await client.query(`SELECT "priceTypeId" FROM "Counterparty" WHERE id = $1`, [dto.counterpartyId]);
            if (cpRes.rows.length === 0) throw new Error('Контрагента не знайдено');
            const priceTypeId = cpRes.rows[0].priceTypeId;

            const countRes = await client.query('SELECT COUNT(*) FROM "ClientPriceDocument"');
            const nextNum = Number(countRes.rows[0].count) + 1;
            const docNumber = `ЦК-${String(nextNum).padStart(6, '0')}`;

            const roundingMethod = dto.roundingMethod || 'UP';
            const roundingValue = dto.roundingValue !== undefined && dto.roundingValue !== null ? Number(dto.roundingValue) : null;

            const docRes = await client.query(`
                INSERT INTO "ClientPriceDocument" (
                    "number", "date", "counterpartyId", "priceTypeId", "status", "comment", "roundingMethod", "roundingValue", "createdBy", "createdAt", "updatedAt"
                )
                VALUES ($1, $2, $3, $4, 'DRAFT', $5, $6, $7, $8, NOW(), NOW())
                RETURNING *
            `, [docNumber, dto.date || new Date(), dto.counterpartyId, priceTypeId, dto.comment || null, roundingMethod, roundingValue, userId || null]);

            const doc = docRes.rows[0];

            if (dto.items && dto.items.length > 0) {
                // Deduplicate items by productId
                const uniqueMap = new Map<string, any>();
                for (const item of dto.items) {
                    if (item && item.productId) {
                        uniqueMap.set(item.productId, item);
                    }
                }

                let sortOrder = 0;
                for (const item of uniqueMap.values()) {
                    const discountPercent = Math.min(100, Number(item.discountPercent) || 0);
                    const basePrice = Number(item.basePrice) || 0;
                    const costPrice = Number(item.costPrice) || 0;
                    const finalPrice = calculateClientFinalPrice(basePrice, discountPercent, roundingMethod, roundingValue || undefined);

                    await client.query(`
                        INSERT INTO "ClientPriceDocumentItem" (
                            "documentId", "productId", "costPrice", "basePrice", "discountPercent", "finalPrice", "sortOrder"
                        )
                        VALUES ($1, $2, $3, $4, $5, $6, $7)
                    `, [doc.id, item.productId, costPrice, basePrice, discountPercent, finalPrice, sortOrder++]);
                }
            }

            await client.query('COMMIT');
            return doc;
        } catch (e) {
            await client.query('ROLLBACK');
            throw e;
        } finally {
            client.release();
        }
    }

    /**
     * Update draft document
     */
    static async update(id: string, dto: CreateClientPriceDocDto) {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            const checkRes = await client.query('SELECT status, "roundingMethod", "roundingValue" FROM "ClientPriceDocument" WHERE id = $1 FOR UPDATE', [id]);
            if (checkRes.rows.length === 0) throw new Error('Документ не знайдено');
            if (checkRes.rows[0].status === 'APPLIED') {
                throw new Error('Неможливо редагувати проведений документ. Спочатку розпроведіть його.');
            }

            let priceTypeId = undefined;
            if (dto.counterpartyId) {
                const cpRes = await client.query(`SELECT "priceTypeId" FROM "Counterparty" WHERE id = $1`, [dto.counterpartyId]);
                if (cpRes.rows.length > 0) {
                    priceTypeId = cpRes.rows[0].priceTypeId;
                }
            }

            const roundingMethod = dto.roundingMethod || checkRes.rows[0].roundingMethod || 'UP';
            const roundingValue = dto.roundingValue !== undefined ? (dto.roundingValue !== null ? Number(dto.roundingValue) : null) : (checkRes.rows[0].roundingValue ? Number(checkRes.rows[0].roundingValue) : null);

            await client.query(`
                UPDATE "ClientPriceDocument"
                SET "date" = COALESCE($1, "date"), 
                    "comment" = $2, 
                    "roundingMethod" = $3, 
                    "roundingValue" = $4,
                    "counterpartyId" = COALESCE($5, "counterpartyId"),
                    "priceTypeId" = COALESCE($6, "priceTypeId"),
                    "updatedAt" = NOW()
                WHERE id = $7
            `, [dto.date, dto.comment || null, roundingMethod, roundingValue, dto.counterpartyId || null, priceTypeId || null, id]);

            await client.query('DELETE FROM "ClientPriceDocumentItem" WHERE "documentId" = $1', [id]);

            if (dto.items && dto.items.length > 0) {
                // Deduplicate items by productId
                const uniqueMap = new Map<string, any>();
                for (const item of dto.items) {
                    if (item && item.productId) {
                        uniqueMap.set(item.productId, item);
                    }
                }

                let sortOrder = 0;
                for (const item of uniqueMap.values()) {
                    const discountPercent = Math.min(100, Number(item.discountPercent) || 0);
                    const basePrice = Number(item.basePrice) || 0;
                    const costPrice = Number(item.costPrice) || 0;
                    const finalPrice = calculateClientFinalPrice(basePrice, discountPercent, roundingMethod, roundingValue || undefined);

                    await client.query(`
                        INSERT INTO "ClientPriceDocumentItem" (
                            "documentId", "productId", "costPrice", "basePrice", "discountPercent", "finalPrice", "sortOrder"
                        )
                        VALUES ($1, $2, $3, $4, $5, $6, $7)
                    `, [id, item.productId, costPrice, basePrice, discountPercent, finalPrice, sortOrder++]);
                }
            }

            await client.query('COMMIT');
            return await this.getById(id);
        } catch (e) {
            await client.query('ROLLBACK');
            throw e;
        } finally {
            client.release();
        }
    }

    /**
     * Copy existing client price document as draft
     */
    static async copy(id: string, userId?: number) {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            const origRes = await client.query(`
                SELECT 
                    cpd.*,
                    COALESCE(c."priceTypeId", cpd."priceTypeId") as "effectivePriceTypeId",
                    COALESCE(cp_pt.slug, doc_pt.slug) as "effectivePriceTypeSlug"
                FROM "ClientPriceDocument" cpd
                LEFT JOIN "Counterparty" c ON cpd."counterpartyId" = c.id
                LEFT JOIN "PriceType" cp_pt ON c."priceTypeId" = cp_pt.id
                LEFT JOIN "PriceType" doc_pt ON cpd."priceTypeId" = doc_pt.id
                WHERE cpd.id = $1
            `, [id]);
            if (origRes.rows.length === 0) throw new Error('Документ не знайдено');
            const orig = origRes.rows[0];
            const effectivePriceTypeId = orig.effectivePriceTypeId ? String(orig.effectivePriceTypeId).trim() : null;
            const effectivePriceTypeSlug = orig.effectivePriceTypeSlug !== null && orig.effectivePriceTypeSlug !== undefined && String(orig.effectivePriceTypeSlug).length > 0
                ? String(orig.effectivePriceTypeSlug)
                : null;

            const countRes = await client.query('SELECT COUNT(*) FROM "ClientPriceDocument"');
            const nextNum = Number(countRes.rows[0].count) + 1;
            const docNumber = `ЦК-${String(nextNum).padStart(6, '0')}`;
            const roundingMethod = orig.roundingMethod || 'UP';
            const roundingValue = orig.roundingValue !== null && orig.roundingValue !== undefined ? Number(orig.roundingValue) : null;

            const newDocRes = await client.query(`
                INSERT INTO "ClientPriceDocument" (
                    "number", "date", "counterpartyId", "priceTypeId", "status", "comment", "roundingMethod", "roundingValue", "createdBy", "createdAt", "updatedAt"
                )
                VALUES ($1, NOW(), $2, $3, 'DRAFT', $4, $5, $6, $7, NOW(), NOW())
                RETURNING *
            `, [docNumber, orig.counterpartyId, effectivePriceTypeId || orig.priceTypeId, `Копія (${orig.number}) ${orig.comment || ''}`.trim(), roundingMethod, roundingValue, userId || null]);

            const newDoc = newDocRes.rows[0];

            let copyItemsQuery = `
                SELECT 
                    cpdi.*,
                    p.prices as "productPrices",
                    pb."enterPrice" as "liveCostPrice"
            `;
            const copyItemsParams: any[] = [id];
            if (effectivePriceTypeId) {
                copyItemsQuery += `, COALESCE(pj."newPrice", 0) as "pjBasePrice"
                FROM "ClientPriceDocumentItem" cpdi
                JOIN "Product" p ON cpdi."productId" = p.id
                LEFT JOIN (
                    SELECT DISTINCT ON ("productId") "productId", "enterPrice"
                    FROM "ProductBatch"
                    ORDER BY "productId", "createdAt" DESC
                ) pb ON pb."productId" = p.id
                LEFT JOIN (
                    SELECT DISTINCT ON ("productId") "productId", "newPrice"
                    FROM "PriceJournal"
                    WHERE "priceTypeId" = $2
                    ORDER BY "productId", "effectiveDate" DESC, "createdAt" DESC
                ) pj ON pj."productId" = p.id
                WHERE cpdi."documentId" = $1
                ORDER BY cpdi."sortOrder" ASC`;
                copyItemsParams.push(effectivePriceTypeId);
            } else {
                copyItemsQuery += `, 0 as "pjBasePrice"
                FROM "ClientPriceDocumentItem" cpdi
                JOIN "Product" p ON cpdi."productId" = p.id
                LEFT JOIN (
                    SELECT DISTINCT ON ("productId") "productId", "enterPrice"
                    FROM "ProductBatch"
                    ORDER BY "productId", "createdAt" DESC
                ) pb ON pb."productId" = p.id
                WHERE cpdi."documentId" = $1
                ORDER BY cpdi."sortOrder" ASC`;
            }

            const itemsRes = await client.query(copyItemsQuery, copyItemsParams);

            const uniqueMap = new Map<string, any>();
            for (const item of itemsRes.rows) {
                if (item && item.productId) {
                    uniqueMap.set(item.productId, item);
                }
            }

            let sortOrder = 0;
            for (const item of uniqueMap.values()) {
                const liveCostPrice = item.liveCostPrice !== null && item.liveCostPrice !== undefined
                    ? Number(item.liveCostPrice)
                    : (Number(item.costPrice) || 0);
                const liveBasePrice = resolveLiveBasePrice(
                    item.productPrices,
                    effectivePriceTypeSlug,
                    effectivePriceTypeId,
                    item.pjBasePrice,
                    Number(item.basePrice) || 0
                );
                const discountPercent = Number(item.discountPercent) || 0;
                const finalPrice = calculateClientFinalPrice(
                    liveBasePrice,
                    discountPercent,
                    roundingMethod,
                    roundingValue || undefined
                );

                await client.query(`
                    INSERT INTO "ClientPriceDocumentItem" (
                        "documentId", "productId", "costPrice", "basePrice", "discountPercent", "finalPrice", "sortOrder"
                    )
                    VALUES ($1, $2, $3, $4, $5, $6, $7)
                `, [newDoc.id, item.productId, liveCostPrice, liveBasePrice, discountPercent, finalPrice, sortOrder++]);
            }

            await client.query('COMMIT');
            return newDoc;
        } catch (e) {
            await client.query('ROLLBACK');
            throw e;
        } finally {
            client.release();
        }
    }

    /**
     * Post (Apply) document - applies discounts to CounterpartyDiscountMatrix
     */
    static async apply(id: string, userId?: number) {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            const docRes = await client.query('SELECT * FROM "ClientPriceDocument" WHERE id = $1 FOR UPDATE', [id]);
            if (docRes.rows.length === 0) throw new Error('Документ не знайдено');
            const doc = docRes.rows[0];

            if (doc.status === 'APPLIED') throw new Error('Документ вже проведено');

            const itemsRes = await client.query('SELECT * FROM "ClientPriceDocumentItem" WHERE "documentId" = $1', [id]);

            for (const item of itemsRes.rows) {
                const discountPercent = Number(item.discountPercent);
                if (discountPercent !== 0) {
                    await client.query(`
                        INSERT INTO "CounterpartyDiscountMatrix" (
                            "counterpartyId", "productId", "discountPercent", "documentId", "updatedAt"
                        )
                        VALUES ($1, $2, $3, $4, NOW())
                        ON CONFLICT ("counterpartyId", "productId")
                        DO UPDATE SET 
                            "discountPercent" = EXCLUDED."discountPercent",
                            "documentId" = EXCLUDED."documentId",
                            "updatedAt" = NOW()
                    `, [doc.counterpartyId, item.productId, discountPercent, id]);
                } else {
                    await client.query(`
                        DELETE FROM "CounterpartyDiscountMatrix"
                        WHERE "counterpartyId" = $1 AND "productId" = $2
                    `, [doc.counterpartyId, item.productId]);
                }
            }

            await client.query(`
                UPDATE "ClientPriceDocument"
                SET "status" = 'APPLIED', "postedBy" = $1, "postedAt" = NOW(), "updatedAt" = NOW()
                WHERE id = $2
            `, [userId || null, id]);

            await client.query('COMMIT');
            return await this.getById(id);
        } catch (e) {
            await client.query('ROLLBACK');
            throw e;
        } finally {
            client.release();
        }
    }

    /**
     * Unpost document - removes applied discounts from CounterpartyDiscountMatrix
     */
    static async unpost(id: string, userId?: number) {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            const docRes = await client.query('SELECT * FROM "ClientPriceDocument" WHERE id = $1 FOR UPDATE', [id]);
            if (docRes.rows.length === 0) throw new Error('Документ не знайдено');
            const doc = docRes.rows[0];

            if (doc.status !== 'APPLIED') throw new Error('Документ не проведено');

            await client.query(`
                DELETE FROM "CounterpartyDiscountMatrix"
                WHERE "documentId" = $1
            `, [id]);

            await client.query(`
                UPDATE "ClientPriceDocument"
                SET "status" = 'DRAFT', "postedBy" = NULL, "postedAt" = NULL, "updatedAt" = NOW()
                WHERE id = $1
            `, [id]);

            await client.query('COMMIT');
            return await this.getById(id);
        } catch (e) {
            await client.query('ROLLBACK');
            throw e;
        } finally {
            client.release();
        }
    }

    /**
     * Delete document (soft delete)
     */
    static async delete(id: string) {
        const docRes = await pool.query('SELECT status FROM "ClientPriceDocument" WHERE id = $1', [id]);
        if (docRes.rows.length === 0) throw new Error('Документ не знайдено');
        if (docRes.rows[0].status === 'APPLIED') {
            throw new Error('Неможливо видалити проведений документ. Спочатку розпроведіть його.');
        }

        await pool.query('UPDATE "ClientPriceDocument" SET "isDeleted" = true, "updatedAt" = NOW() WHERE id = $1', [id]);
        return { success: true };
    }

    /**
     * Get active discounts for a counterparty from CounterpartyDiscountMatrix
     */
    static async getActiveDiscounts(counterpartyId: string) {
        const res = await pool.query(`
            SELECT 
                cdm.*, 
                COALESCE(p.barcode, SUBSTRING(p.id::text, 1, 8)) as "productCode", 
                p.name as "productName",
                p.prices as "productPrices",
                c."priceTypeId" as "counterpartyPriceTypeId",
                pt.slug as "priceTypeSlug",
                COALESCE(pt."isVat", FALSE) as "priceTypeIsVat",
                cpd."roundingMethod",
                cpd."roundingValue",
                cpdi."basePrice" as "savedBasePrice"
            FROM "CounterpartyDiscountMatrix" cdm
            JOIN "Product" p ON cdm."productId" = p.id
            JOIN "Counterparty" c ON cdm."counterpartyId" = c.id
            LEFT JOIN "PriceType" pt ON c."priceTypeId" = pt.id
            LEFT JOIN "ClientPriceDocument" cpd ON cdm."documentId" = cpd.id
            LEFT JOIN "ClientPriceDocumentItem" cpdi ON (cpdi."documentId" = cpd.id AND cpdi."productId" = cdm."productId")
            WHERE cdm."counterpartyId" = $1
        `, [counterpartyId]);
        return res.rows.map(r => {
            const { productPrices, counterpartyPriceTypeId, priceTypeSlug, savedBasePrice, ...rest } = r;
            const discountPercent = Number(r.discountPercent) || 0;
            const roundingMethod = r.roundingMethod || 'UP';
            const roundingValue = r.roundingValue !== null && r.roundingValue !== undefined ? Number(r.roundingValue) : undefined;
            const priceTypeIsVat = Boolean(r.priceTypeIsVat);
            const basePrice = resolveLiveBasePrice(
                productPrices,
                priceTypeSlug,
                counterpartyPriceTypeId,
                null,
                Number(savedBasePrice) || 0
            );
            const finalPrice = discountPercent !== 0
                ? calculateClientFinalPrice(basePrice, discountPercent, roundingMethod, roundingValue)
                : basePrice;

            return {
                ...rest,
                priceTypeIsVat,
                discountPercent,
                roundingMethod,
                roundingValue,
                basePrice,
                basePriceWithVat: priceTypeIsVat ? priceNoVatToWithVat(basePrice) : null,
                finalPrice,
                finalPriceNoVat: finalPrice,
                finalPriceWithVat: priceTypeIsVat ? priceNoVatToWithVat(finalPrice) : null
            };
        });
    }
}
