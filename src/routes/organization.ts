import express from 'express';
import pool from '../db.js';
import { userAuth, requireAdmin } from '../middleware/auth.js';
import { checkPlanLimit } from '../middleware/subscriptionMiddleware.js';

const router = express.Router();

// Get Default/First Organization Details
router.get('/', userAuth, async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM "Organization" ORDER BY "isDefault" DESC, "createdAt" ASC LIMIT 1');
        if (result.rows.length === 0) {
            return res.status(404).json({ message: 'Organization not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Error fetching organization:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

// Get All Organizations
router.get('/all', userAuth, async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM "Organization" ORDER BY "isDefault" DESC, "name" ASC');
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching all organizations:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

// Set Organization as Default (Admin only)
router.put('/set-default/:id', userAuth, requireAdmin, async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('UPDATE "Organization" SET "isDefault" = CASE WHEN id = $1 THEN TRUE ELSE FALSE END', [id]);
        const result = await pool.query('SELECT * FROM "Organization" ORDER BY "isDefault" DESC, "name" ASC');
        res.json(result.rows);
    } catch (error) {
        console.error('Error setting default organization:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

// Create Organization (Admin only)
router.post('/', userAuth, requireAdmin, checkPlanLimit('organizations'), async (req, res) => {
    const { name, fullDetails, salesTypes, categories, vatCostCoefficient, requisites } = req.body;
    try {
        const result = await pool.query(
            'INSERT INTO "Organization" (name, "fullDetails", "salesTypes", "categories", "vatCostCoefficient", "requisites", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW()) RETURNING *',
            [
                name || 'Нова Організація', 
                fullDetails || null, 
                salesTypes ? JSON.stringify(salesTypes) : JSON.stringify(["Готівковий", "р/р ФОП", "з ПДВ"]),
                categories ? JSON.stringify(categories) : null,
                vatCostCoefficient !== undefined ? Number(vatCostCoefficient) : 1.0,
                requisites ? JSON.stringify(requisites) : '{}'
            ]
        );
        res.status(201).json(result.rows[0]);
    } catch (error) {
        console.error('Error creating organization:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

// Update Organization Details (Admin only)
router.put('/', userAuth, requireAdmin, async (req, res) => {
    const { id, name, fullDetails, vatCostCoefficient, requisites } = req.body;

    try {
        const updates: string[] = [];
        const values: any[] = [];
        let paramIndex = 1;

        if (name !== undefined) {
            updates.push(`name = $${paramIndex++}`);
            values.push(name);
        }

        if (fullDetails !== undefined) {
            updates.push(`"fullDetails" = $${paramIndex++}`);
            values.push(fullDetails);
        }

        if (req.body.salesTypes !== undefined) {
            updates.push(`"salesTypes" = $${paramIndex++}`);
            values.push(JSON.stringify(req.body.salesTypes));
        }

        if (req.body.categories !== undefined) {
            updates.push(`"categories" = $${paramIndex++}`);
            values.push(req.body.categories ? JSON.stringify(req.body.categories) : null);
        }

        if (vatCostCoefficient !== undefined) {
            updates.push(`"vatCostCoefficient" = $${paramIndex++}`);
            values.push(Number(vatCostCoefficient));
        }

        if (requisites !== undefined) {
            updates.push(`"requisites" = $${paramIndex++}`);
            values.push(JSON.stringify(requisites));
        }

        updates.push(`"updatedAt" = NOW()`);

        if (updates.length === 1) { // Only updatedAt
            return res.status(400).json({ message: 'No fields to update' });
        }

        values.push(id);
        const query = `UPDATE "Organization" SET ${updates.join(', ')} WHERE id = $${paramIndex} RETURNING *`;

        const result = await pool.query(query, values);

        if (result.rows.length === 0) {
            return res.status(404).json({ message: 'Organization not found' });
        }

        const updatedOrg = result.rows[0];
        const orgSalesTypes: string[] = Array.isArray(updatedOrg.salesTypes) ? updatedOrg.salesTypes : [];
        const isVatOrg = orgSalesTypes.includes('з ПДВ');

        if (vatCostCoefficient !== undefined && isVatOrg) {
            const coeff = Number(vatCostCoefficient);
            await pool.query(`
                UPDATE "Realization" r
                SET "profit" = r.amount - COALESCE((
                    SELECT SUM(rib.quantity * rib."enterPrice" * CASE WHEN COALESCE(NULLIF(r."salesType", ''), (SELECT c."defaultSalesType" FROM "Counterparty" c WHERE c.id = r."counterpartyId"), 'Готівковий') = 'з ПДВ' THEN $1 ELSE 1.0 END)
                    FROM "RealizationItem" ri
                    JOIN "RealizationItemBatch" rib ON rib."realizationItemId" = ri.id
                    WHERE ri."realizationId" = r.id
                ), 0)
                WHERE r.status = 'POSTED'
            `, [coeff]);
        }

        res.json(updatedOrg);
    } catch (error) {
        console.error('Error updating organization:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

// Get Warehouses
router.get('/warehouses', userAuth, async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM "Warehouse" WHERE "isDeleted" = FALSE ORDER BY "createdAt" DESC');
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching warehouses:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

// Create Warehouse (Admin only)
router.post('/warehouses', userAuth, requireAdmin, checkPlanLimit('warehouses'), async (req, res) => {
    const { name, address, organizationId } = req.body;
    try {
        const result = await pool.query(
            'INSERT INTO "Warehouse" (name, address, "organizationId") VALUES ($1, $2, $3) RETURNING *',
            [name, address, organizationId]
        );
        res.status(201).json(result.rows[0]);
    } catch (error) {
        console.error('Error creating warehouse:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

// Update Warehouse (Admin only)
router.put('/warehouses/:id', userAuth, requireAdmin, async (req, res) => {
    const { name, address } = req.body;
    const { id } = req.params;
    try {
        const result = await pool.query(
            'UPDATE "Warehouse" SET name = $1, address = $2, "updatedAt" = NOW() WHERE id = $3 RETURNING *',
            [name, address, id]
        );
        if (result.rows.length === 0) return res.status(404).json({ message: 'Warehouse not found' });
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Error updating warehouse:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

export default router;
