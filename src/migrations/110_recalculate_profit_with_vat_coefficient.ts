import pool from '../db.js';

export const runMigration = async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Recalculate Realization profit with active VAT organization's vatCostCoefficient
    const resRealization = await client.query(`
      UPDATE "Realization" r
      SET "profit" = r.amount - COALESCE((
          SELECT SUM(rib.quantity * rib."enterPrice" * CASE
              WHEN COALESCE(NULLIF(r."salesType", ''), (SELECT c."defaultSalesType" FROM "Counterparty" c WHERE c.id = r."counterpartyId"), 'Готівковий') = 'з ПДВ'
              THEN COALESCE(
                  (SELECT "vatCostCoefficient" FROM "Organization" WHERE "salesTypes" ? 'з ПДВ' AND "vatCostCoefficient" > 1.0 ORDER BY "updatedAt" DESC LIMIT 1),
                  (SELECT "vatCostCoefficient" FROM "Organization" WHERE "salesTypes" ? 'з ПДВ' AND "vatCostCoefficient" IS NOT NULL ORDER BY "updatedAt" DESC LIMIT 1),
                  (SELECT "vatCostCoefficient" FROM "Organization" WHERE "vatCostCoefficient" > 1.0 ORDER BY "updatedAt" DESC LIMIT 1),
                  1.0
              )
              ELSE 1.0
          END)
          FROM "RealizationItem" ri
          JOIN "RealizationItemBatch" rib ON rib."realizationItemId" = ri.id
          WHERE ri."realizationId" = r.id
      ), 0)
      WHERE r.status = 'POSTED';
    `);

    // Recalculate BuyerReturn profit (gross margin of returned goods)
    const resBuyerReturn = await client.query(`
      UPDATE "BuyerReturn" br
      SET "profit" = COALESCE((
          SELECT SUM(bri.total - (brib.quantity * pb."enterPrice"))
          FROM "BuyerReturnItem" bri
          JOIN "BuyerReturnItemBatch" brib ON brib."buyerReturnItemId" = bri.id
          JOIN "ProductBatch" pb ON pb.id = brib."productBatchId"
          WHERE bri."buyerReturnId" = br.id
      ), 0)
      WHERE br.status = 'POSTED';
    `);

    await client.query('COMMIT');
    console.log(`✅ Migration 110 applied: Recalculated profit for ${resRealization.rowCount} realizations and ${resBuyerReturn.rowCount} buyer returns`);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('❌ Migration 110 failed:', error);
    throw error;
  } finally {
    client.release();
  }
};
