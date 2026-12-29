import { Router, Request, Response } from 'express';
import { userAuthAllowSuspended, requireAdmin, AuthRequest } from '../middleware/auth.js';
import { BillingService } from '../services/billingService.js';

const router = Router();

// Lightweight in-memory rate limiter for public self-registration (max 5 registrations / IP / hour)
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const REGISTER_MAX_ATTEMPTS = 5;
const registerAttempts = new Map<string, number[]>();

function checkRegistrationRateLimit(ip: string): boolean {
    const now = Date.now();
    const recent = (registerAttempts.get(ip) || []).filter((ts) => now - ts < REGISTER_WINDOW_MS);
    if (recent.length >= REGISTER_MAX_ATTEMPTS) {
        registerAttempts.set(ip, recent);
        return false;
    }
    recent.push(now);
    registerAttempts.set(ip, recent);
    return true;
}

// ==========================================
// PUBLIC ENDPOINTS (Self-Registration & Plans)
// ==========================================

// GET /api/billing/plans - Public active tariffs & 11-module catalog
router.get('/plans', async (_req: Request, res: Response) => {
    try {
        const data = await BillingService.getPublicPlans();
        res.json(data);
    } catch (error: any) {
        console.error('Get public plans error:', error);
        res.status(500).json({ error: error.message || 'Не вдалося завантажити тарифні плани' });
    }
});

// POST /api/billing/register - Public self-registration with 14-day Trial
router.post('/register', async (req: Request, res: Response) => {
    try {
        const rawIp =
            (typeof req.headers['x-forwarded-for'] === 'string'
                ? req.headers['x-forwarded-for'].split(',')[0]
                : req.ip) || 'unknown';
        const ip = rawIp.trim();

        if (!checkRegistrationRateLimit(ip)) {
            return res.status(429).json({
                error: 'Забагато спроб реєстрації. Спробуйте ще раз пізніше.',
            });
        }

        const result = await BillingService.registerTenant(req.body || {});
        res.status(201).json(result);
    } catch (error: any) {
        console.error('Self-registration error:', error);
        res.status(400).json({ error: error.message || 'Помилка реєстрації компанії' });
    }
});

// ==========================================
// PAYMENT PROVIDER WEBHOOKS (Public, signature-verified)
// ==========================================

router.post('/webhooks/wayforpay', async (req: Request, res: Response) => {
    try {
        const reply = await BillingService.handleWayForPayWebhook(req.body || {});
        res.json(reply);
    } catch (error: any) {
        console.error('WayForPay webhook error:', error);
        res.status(error.statusCode || 400).json({ error: error.message || 'Webhook error' });
    }
});

router.post('/webhooks/liqpay', async (req: Request, res: Response) => {
    try {
        const reply = await BillingService.handleLiqPayWebhook(req.body || {});
        res.json(reply);
    } catch (error: any) {
        console.error('LiqPay webhook error:', error);
        res.status(error.statusCode || 400).json({ error: error.message || 'Webhook error' });
    }
});

router.post('/webhooks/monobank', async (req: Request, res: Response) => {
    try {
        const reply = await BillingService.handleMonobankWebhook(req.body || {});
        res.json(reply);
    } catch (error: any) {
        console.error('Monobank webhook error:', error);
        res.status(error.statusCode || 400).json({ error: error.message || 'Webhook error' });
    }
});

// ==========================================
// AUTHENTICATED TENANT ADMIN BILLING PORTAL
// Uses userAuthAllowSuspended so expired/suspended tenants can still pay to reactivate!
// ==========================================

router.get('/summary', userAuthAllowSuspended, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
        const tenantId = req.user?.tenantId;
        if (!tenantId) {
            return res.status(400).json({ error: 'Tenant context is missing' });
        }
        const summary = await BillingService.getTenantBillingSummary(tenantId);
        res.json(summary);
    } catch (error: any) {
        console.error('Billing summary error:', error);
        res.status(500).json({ error: error.message || 'Не вдалося завантажити дані підписки' });
    }
});

router.post('/checkout', userAuthAllowSuspended, requireAdmin, async (req: AuthRequest, res: Response) => {
    try {
        const tenantId = req.user?.tenantId;
        if (!tenantId) {
            return res.status(400).json({ error: 'Tenant context is missing' });
        }
        const { planCode, months, provider, returnUrl, payerName } = req.body || {};
        const result = await BillingService.createCheckoutSession({
            tenantId,
            planCode,
            months: Number(months || 1),
            provider,
            returnUrl,
            payerName,
        });
        res.status(201).json(result);
    } catch (error: any) {
        console.error('Billing checkout error:', error);
        res.status(error.statusCode || 400).json({
            code: error.code,
            error: error.message || 'Не вдалося сформувати платіж',
        });
    }
});

export default router;
