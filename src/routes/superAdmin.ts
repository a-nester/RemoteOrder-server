import { Router, Response } from 'express';
import { userAuth, requireSuperAdmin, AuthRequest } from '../middleware/auth.js';
import { SuperAdminService } from '../services/superAdminService.js';
import { BillingService } from '../services/billingService.js';

const router = Router();

// Strictly platform SuperAdmin only
router.use(userAuth, requireSuperAdmin);

// GET /api/super-admin/overview
router.get('/overview', async (_req: AuthRequest, res: Response) => {
    try {
        const overview = await SuperAdminService.getOverview();
        res.json(overview);
    } catch (error: any) {
        console.error('SuperAdmin overview error:', error);
        res.status(500).json({ error: error.message || 'Failed to fetch overview' });
    }
});

// GET /api/super-admin/plans
router.get('/plans', async (_req: AuthRequest, res: Response) => {
    try {
        const data = await SuperAdminService.listPlans();
        res.json(data);
    } catch (error: any) {
        console.error('SuperAdmin list plans error:', error);
        res.status(500).json({ error: error.message || 'Failed to fetch plans' });
    }
});

// PUT /api/super-admin/plans/:id
router.put('/plans/:id', async (req: AuthRequest, res: Response) => {
    try {
        const planId = String(req.params.id);
        const updated = await SuperAdminService.updatePlan(planId, req.body || {});
        if (!updated) {
            return res.status(404).json({ error: 'Тарифний план не знайдено' });
        }
        res.json(updated);
    } catch (error: any) {
        console.error('SuperAdmin update plan error:', error);
        res.status(400).json({ error: error.message || 'Failed to update plan' });
    }
});

// GET /api/super-admin/tenants
router.get('/tenants', async (_req: AuthRequest, res: Response) => {
    try {
        const tenants = await SuperAdminService.listTenants();
        res.json(tenants);
    } catch (error: any) {
        console.error('SuperAdmin list tenants error:', error);
        res.status(500).json({ error: error.message || 'Failed to fetch tenants' });
    }
});

// POST /api/super-admin/tenants (Provision new tenant + auto-seed workspace)
router.post('/tenants', async (req: AuthRequest, res: Response) => {
    try {
        const result = await SuperAdminService.provisionTenant(req.body || {});
        res.status(201).json(result);
    } catch (error: any) {
        console.error('SuperAdmin provision tenant error:', error);
        res.status(400).json({ error: error.message || 'Не вдалося створити компанію' });
    }
});

// GET /api/super-admin/tenants/:id
router.get('/tenants/:id', async (req: AuthRequest, res: Response) => {
    try {
        const tenant = await SuperAdminService.getTenantDetails(String(req.params.id));
        if (!tenant) {
            return res.status(404).json({ error: 'Компанію не знайдено' });
        }
        res.json(tenant);
    } catch (error: any) {
        console.error('SuperAdmin tenant details error:', error);
        res.status(500).json({ error: error.message || 'Failed to fetch tenant details' });
    }
});

// PATCH /api/super-admin/tenants/:id (status, plan, featureOverrides, limitOverrides)
router.patch('/tenants/:id', async (req: AuthRequest, res: Response) => {
    try {
        const updated = await SuperAdminService.updateTenant(String(req.params.id), req.body || {});
        if (!updated) {
            return res.status(404).json({ error: 'Компанію не знайдено' });
        }
        res.json(updated);
    } catch (error: any) {
        console.error('SuperAdmin update tenant error:', error);
        res.status(400).json({ error: error.message || 'Не вдалося оновити компанію' });
    }
});

// POST /api/super-admin/tenants/:id/extend (extend subscription + optional payment)
router.post('/tenants/:id/extend', async (req: AuthRequest, res: Response) => {
    try {
        const updated = await SuperAdminService.extendSubscription(
            String(req.params.id),
            req.body || {}
        );
        if (!updated) {
            return res.status(404).json({ error: 'Компанію не знайдено' });
        }
        res.json(updated);
    } catch (error: any) {
        console.error('SuperAdmin extend subscription error:', error);
        res.status(400).json({ error: error.message || 'Не вдалося подовжити підписку' });
    }
});

// POST /api/super-admin/tenants/:id/users/:userId/reset-password
router.post('/tenants/:id/users/:userId/reset-password', async (req: AuthRequest, res: Response) => {
    try {
        const { newPassword } = req.body || {};
        const updated = await SuperAdminService.resetTenantUserPassword(
            String(req.params.id),
            String(req.params.userId),
            String(newPassword || '')
        );
        if (!updated) {
            return res.status(404).json({ error: 'Користувача не знайдено у цій компанії' });
        }
        res.json({ success: true, user: updated });
    } catch (error: any) {
        console.error('SuperAdmin reset password error:', error);
        res.status(400).json({ error: error.message || 'Не вдалося скинути пароль' });
    }
});

// POST /api/super-admin/payments/:paymentId/confirm (confirm pending FOP/TOV invoice & activate subscription)
router.post('/payments/:paymentId/confirm', async (req: AuthRequest, res: Response) => {
    try {
        const result = await BillingService.activatePaymentAndExtendSubscription({
            paymentId: String(req.params.paymentId),
        });
        res.json({ success: true, ...result });
    } catch (error: any) {
        console.error('SuperAdmin confirm payment error:', error);
        res.status(400).json({ error: error.message || 'Не вдалося підтвердити оплату' });
    }
});

export default router;
