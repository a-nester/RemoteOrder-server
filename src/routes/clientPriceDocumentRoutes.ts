import { Router, Response, NextFunction } from 'express';
import { adminAuth, userAuth, AuthRequest } from '../middleware/auth.js';
import { isFeatureEnabledForRequest, requireFeature } from '../middleware/subscriptionMiddleware.js';
import {
    getAllClientPriceDocuments,
    getClientPriceDocumentById,
    prepareClientPriceDocumentItems,
    createClientPriceDocument,
    updateClientPriceDocument,
    applyClientPriceDocument,
    unpostClientPriceDocument,
    deleteClientPriceDocument,
    getActiveClientDiscounts,
    copyClientPriceDocument
} from '../controllers/clientPriceDocumentController.js';

const router = Router();

// Allow admins/managers (or legacy admin secret) for any counterparty,
// and allow mobile/client users to read active discounts for their own counterpartyId.
const discountsAuth = async (req: AuthRequest, res: Response, next: NextFunction): Promise<any> => {
    const adminSecret = req.headers['x-admin-secret'];
    if (adminSecret && process.env.ADMIN_SECRET && adminSecret === process.env.ADMIN_SECRET) {
        return adminAuth(req, res, next);
    }
    return userAuth(req, res, () => {
        const user = req.user;
        if (!user) {
            res.status(401).json({ error: 'Unauthorized' });
            return;
        }
        const role = String(user.role || '').toLowerCase();
        if (role === 'admin' || role === 'manager' || role === 'super_admin') {
            next();
            return;
        }
        if (user.counterpartyId && String(user.counterpartyId) === String(req.params.counterpartyId)) {
            next();
            return;
        }
        res.status(403).json({ error: 'Access denied.' });
    });
};

router.get('/discounts/:counterpartyId', discountsAuth, async (req: AuthRequest, res: Response) => {
    const enabled = await isFeatureEnabledForRequest(req, 'client_pricing');
    if (!enabled) {
        return res.json([]);
    }
    return getActiveClientDiscounts(req, res);
});

router.use(adminAuth, requireFeature('client_pricing'));

router.get('/', getAllClientPriceDocuments);
router.get('/prepare-items', prepareClientPriceDocumentItems);
router.get('/:id', getClientPriceDocumentById);
router.post('/', createClientPriceDocument);
router.put('/:id', updateClientPriceDocument);
router.post('/:id/apply', applyClientPriceDocument);
router.post('/:id/unpost', unpostClientPriceDocument);
router.post('/:id/copy', copyClientPriceDocument);
router.delete('/:id', deleteClientPriceDocument);

export default router;
