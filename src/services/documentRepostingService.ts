import pool from '../db.js';
import { GoodsReceiptService } from './goodsReceiptService.js';
import { RealizationService } from './realizationService.js';
import { BuyerReturnService } from './buyerReturnService.js';
import { PriceDocumentService } from './priceDocumentService.js';
import { EventEmitter } from 'events';
import { getDocumentLockId } from '../middleware/lockMiddleware.js';
import { getCurrentTenantId, runWithTenantContext } from '../context/tenantContext.js';

export const repostingEvents = new EventEmitter();

export const getRepostEventChannel = (tenantId?: string | null): string =>
    tenantId ? `message:${tenantId}` : 'message';

interface RepostOptions {
    startDate?: string;
    endDate?: string;
    types?: string[];
    action?: 'REPOST' | 'POST' | 'UNPOST';
}

export class DocumentRepostingService {
    static async run(userId?: string, options?: RepostOptions, explicitTenantId?: string | null) {
        const tenantId = explicitTenantId ?? getCurrentTenantId();
        const lockId = getDocumentLockId(tenantId);

        const execute = async () => {
        let client = null;
        try {
            client = await pool.connect();

            // 1. Ensure per-tenant lock row exists and acquire lock (Autocommit mode)
            await client.query(
                `INSERT INTO "DocumentLock" ("id", "isLocked")
                 VALUES ($1, false)
                 ON CONFLICT ("id") DO NOTHING`,
                [lockId]
            );

            const lockCheck = await client.query('SELECT "isLocked" FROM "DocumentLock" WHERE id = $1', [lockId]);
            if (lockCheck.rows.length > 0 && lockCheck.rows[0].isLocked) {
                throw new Error('System is already locked. Reposting might already be in progress.');
            }

            // Lock it for this tenant only
            await client.query(
                `UPDATE "DocumentLock" SET "isLocked" = true, "lockedBy" = $1, "lockedAt" = NOW(), reason = 'Bulk document reposting' WHERE id = $2`,
                [userId, lockId]
            );
            
            // 2. Start Global Transaction (scoped to tenant via RLS)
            await client.query('BEGIN');

            const action = options?.action || 'REPOST';
            
            this.emitLog(`Starting Document Reposting process. Action: ${action} ...`, tenantId);
            if (options?.startDate) this.emitLog(`Filter: From date ${options.startDate}`, tenantId);
            if (options?.endDate) this.emitLog(`Filter: To date ${options.endDate}`, tenantId);
            if (options?.types && options.types.length > 0) this.emitLog(`Filter: Types [${options.types.join(', ')}]`, tenantId);
            this.emitLog('System locked for maintenance. Global transaction started.', tenantId);

            let dateQuery = '';
            let paramsPosted: any[] = [];
            let paramsApplied: any[] = [];
            
            // Determine status filters based on action
            if (action === 'POST') {
                paramsPosted.push('DRAFT');    // Will be overridden for GoodsReceipt which uses SAVED
                paramsApplied.push('DRAFT');   // PriceDocs use DRAFT when unposted
            } else {
                paramsPosted.push('POSTED');
                paramsApplied.push('APPLIED');
            }

            let pIdx = 2; // Index 1 is status
            if (options?.startDate) {
                dateQuery += ` AND date >= $${pIdx++}`;
                paramsPosted.push(options.startDate);
                paramsApplied.push(options.startDate);
            }
            if (options?.endDate) {
                dateQuery += ` AND date <= $${pIdx++}`;
                paramsPosted.push(`${options.endDate} 23:59:59`);
                paramsApplied.push(`${options.endDate} 23:59:59`);
            }

            const includeType = (type: string) => !options?.types || options.types.length === 0 || options.types.includes(type);

            // Fetch documents based on filters
            let realizations: { rowCount: number | null, rows: any[] } = { rowCount: 0, rows: [] };
            if (includeType('REALIZATION')) {
                realizations = await client.query(`SELECT id, date, number, "createdAt" as created_at FROM "Realization" WHERE status = $1 AND "isDeleted" = FALSE ${dateQuery} ORDER BY date DESC, "createdAt" DESC`, paramsPosted);
            }

            let buyerReturns: { rowCount: number | null, rows: any[] } = { rowCount: 0, rows: [] };
            if (includeType('BUYER_RETURN')) {
                buyerReturns = await client.query(`SELECT id, date, number, "createdAt" as created_at FROM "BuyerReturn" WHERE status = $1${dateQuery} ORDER BY date DESC, "createdAt" DESC`, paramsPosted);
            }

            let goodsReceipts: { rowCount: number | null, rows: any[] } = { rowCount: 0, rows: [] };
            if (includeType('GOODS_RECEIPT')) {
                let grParams = [...paramsPosted];
                if (action === 'POST') grParams[0] = 'SAVED'; // GoodsReceipt uses SAVED for unposted
                goodsReceipts = await client.query(`SELECT id, date, number, "createdAt" as created_at FROM "GoodsReceipt" WHERE status = $1 AND "isDeleted" = FALSE ${dateQuery} ORDER BY date DESC, "createdAt" DESC`, grParams);
            }

            let priceDocs: { rowCount: number | null, rows: any[] } = { rowCount: 0, rows: [] };
            if (includeType('PRICE_DOCUMENT')) {
                priceDocs = await client.query(`SELECT id, date, '' as number, "createdAt" as created_at FROM "PriceDocument" WHERE status = $1${dateQuery} ORDER BY date DESC, "createdAt" DESC`, paramsApplied);
            }

            // Helper to get formatted document name
            const formatDoc = (type: string, row: any) => {
                const docTypeMap: any = {
                    REALIZATION: 'Реалізація',
                    BUYER_RETURN: 'Повернення покупця',
                    GOODS_RECEIPT: 'Прибуткова накладна',
                    PRICE_DOCUMENT: 'Встановлення цін'
                };
                const docName = docTypeMap[type] || type;
                const docDateStr = row.date ? new Date(row.date).toLocaleDateString('uk-UA') : '';
                return `${docName} ${row.number ? `№${row.number}` : ''} від ${docDateStr}`.trim();
            };

            if (action === 'REPOST' || action === 'UNPOST') {
                this.emitLog(`Phase 1: Розпроведення ${realizations.rowCount} Реалізацій...`, tenantId);
                for (const row of realizations.rows) {
                    try {
                        await RealizationService.unpost(row.id, client);
                        this.emitLog(`Розпроведено: ${formatDoc('REALIZATION', row)}`, tenantId);
                    } catch (err: any) {
                        const msg = `Помилка розпроведення ${formatDoc('REALIZATION', row)}: ${err.message}`;
                        this.emitLog(msg, tenantId);
                        throw new Error(msg);
                    }
                }

                this.emitLog(`Phase 1: Розпроведення ${buyerReturns.rowCount} Повернень покупця...`, tenantId);
                for (const row of buyerReturns.rows) {
                    try {
                        await BuyerReturnService.unpost(row.id, client);
                        this.emitLog(`Розпроведено: ${formatDoc('BUYER_RETURN', row)}`, tenantId);
                    } catch (err: any) {
                        const msg = `Помилка розпроведення ${formatDoc('BUYER_RETURN', row)}: ${err.message}`;
                        this.emitLog(msg, tenantId);
                        throw new Error(msg);
                    }
                }

                this.emitLog(`Phase 1: Розпроведення ${goodsReceipts.rowCount} Прибуткових накладних...`, tenantId);
                for (const row of goodsReceipts.rows) {
                    try {
                        await GoodsReceiptService.unpost(row.id, client);
                        this.emitLog(`Розпроведено: ${formatDoc('GOODS_RECEIPT', row)}`, tenantId);
                    } catch (err: any) {
                        const msg = `Помилка розпроведення ${formatDoc('GOODS_RECEIPT', row)}: ${err.message}`;
                        this.emitLog(msg, tenantId);
                        throw new Error(msg);
                    }
                }

                this.emitLog(`Phase 1: Розпроведення ${priceDocs.rowCount} Встановлень цін...`, tenantId);
                for (const row of priceDocs.rows) {
                    try {
                        await PriceDocumentService.unpost(row.id, client);
                        this.emitLog(`Розпроведено: ${formatDoc('PRICE_DOCUMENT', row)}`, tenantId);
                    } catch (err: any) {
                        const msg = `Помилка розпроведення ${formatDoc('PRICE_DOCUMENT', row)}: ${err.message}`;
                        this.emitLog(msg, tenantId);
                        throw new Error(msg);
                    }
                }
            }

            // 2. POST sequence
            if (action === 'REPOST' || action === 'POST') {
            // Combine all to post in chronological order
            let toPost = [
                ...realizations.rows.map(r => ({ ...r, type: 'REALIZATION' })),
                ...buyerReturns.rows.map(r => ({ ...r, type: 'BUYER_RETURN' })),
                ...goodsReceipts.rows.map(r => ({ ...r, type: 'GOODS_RECEIPT' })),
                ...priceDocs.rows.map(r => ({ ...r, type: 'PRICE_DOCUMENT' }))
            ];

            // Sort ASC chronologically
            toPost.sort((a, b) => {
                const dateDiff = new Date(a.date).getTime() - new Date(b.date).getTime();
                if (dateDiff !== 0) return dateDiff;
                
                // If same date, Receipt/Price should post before Realization usually
                const typeWeight: Record<string, number> = {
                    'GOODS_RECEIPT': 1,
                    'PRICE_DOCUMENT': 2,
                    'BUYER_RETURN': 3,
                    'REALIZATION': 4
                };
                
                const typeDiff = (typeWeight[a.type] || 0) - (typeWeight[b.type] || 0);
                if (typeDiff !== 0) return typeDiff;

                return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
            });

            this.emitLog(`Phase 2: Reposting ${toPost.length} documents chronologically...`, tenantId);

            for (const doc of toPost) {
                try {
                    if (doc.type === 'GOODS_RECEIPT') {
                        await GoodsReceiptService.post(doc.id, client);
                        this.emitLog(`Проведено: ${formatDoc('GOODS_RECEIPT', doc)}`, tenantId);
                    } else if (doc.type === 'PRICE_DOCUMENT') {
                        await PriceDocumentService.apply(doc.id, client);
                        this.emitLog(`Застосовано: ${formatDoc('PRICE_DOCUMENT', doc)}`, tenantId);
                    } else if (doc.type === 'BUYER_RETURN') {
                        await BuyerReturnService.post(doc.id, client);
                        this.emitLog(`Проведено: ${formatDoc('BUYER_RETURN', doc)}`, tenantId);
                    } else if (doc.type === 'REALIZATION') {
                        await RealizationService.post(doc.id, client);
                        this.emitLog(`Проведено: ${formatDoc('REALIZATION', doc)}`, tenantId);
                    }
                } catch (postErr: any) {
                    let errorMessage = postErr.message;
                    try {
                        const parsed = JSON.parse(postErr.message);
                        if (parsed.code === 'INSUFFICIENT_STOCK') {
                            errorMessage = `Не вистачає товару '${parsed.productName}'. Потрібно: ${parsed.needed}`;
                        }
                    } catch(e) {}
                    
                    const fullDocStr = formatDoc(doc.type, doc);

                    this.emitLog(`Помилка проведення [${fullDocStr}]: ${errorMessage}`, tenantId);
                    throw new Error(`Помилка в документі [${fullDocStr}]: ${errorMessage}`);
                }
            }
            }

            await client.query('COMMIT');
            this.emitLog('Document Reposting process completed successfully.', tenantId);
        } catch (error: any) {
            if (client) await client.query('ROLLBACK');
            this.emitLog(`Reposting error: ${error.message}`, tenantId);
            throw error;
        } finally {
            if (client) {
                try {
                    await client.query(
                        `UPDATE "DocumentLock" SET "isLocked" = false, "lockedBy" = NULL, "lockedAt" = NULL, reason = NULL WHERE id = $1`,
                        [lockId]
                    );
                    this.emitLog('System unlocked.', tenantId);
                } catch (e) {
                    console.error("Failed to release document_operations lock", e);
                }
                client.release();
            }
        }
        };

        if (tenantId) {
            return runWithTenantContext({ tenantId, bypassRls: false, userId: userId ?? null }, execute);
        }
        return execute();
    }

    private static emitLog(message: string, tenantId?: string | null) {
        console.log(`[RepostService${tenantId ? `:${tenantId.slice(0, 8)}` : ''}] ${message}`);
        repostingEvents.emit(getRepostEventChannel(tenantId), { data: message });
    }
}
