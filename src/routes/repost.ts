import { Router, Request, Response } from 'express';
import { userAuth, requireAdmin, AuthRequest } from '../middleware/auth.js';
import { requireFeature } from '../middleware/subscriptionMiddleware.js';
import {
    DocumentRepostingService,
    repostingEvents,
    getRepostEventChannel,
} from '../services/documentRepostingService.js';

const router = Router();

router.use(userAuth, requireAdmin, requireFeature('inventory_advanced'));

// Start Reposting Process (Admin only, scoped to current tenant)
router.post('/', (req: Request, res: Response) => {
    const user = (req as AuthRequest).user;
    const userId = user?.id;
    const tenantId = user?.tenantId || null;
    const { startDate, endDate, types, action } = req.body;
    const eventChannel = getRepostEventChannel(tenantId);

    // Run in background so the request doesn't timeout
    setTimeout(() => {
        DocumentRepostingService.run(userId, { startDate, endDate, types, action }, tenantId).catch(err => {
            console.error('Background reposting failed:', err);
            repostingEvents.emit(eventChannel, { data: `CRITICAL ERROR: ${err.message}` });
        });
    }, 100);

    res.json({ message: 'Reposting process started. Connect to SSE for logs.' });
});

// SSE endpoint for live logs (Admin only, scoped to current tenant)
router.get('/logs', userAuth, requireAdmin, (req: Request, res: Response) => {
    const tenantId = (req as AuthRequest).user?.tenantId || null;
    const eventChannel = getRepostEventChannel(tenantId);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const sendMsg = (msg: string) => {
        res.write(`data: ${JSON.stringify({ message: msg })}\n\n`);
    };

    sendMsg('Connected to Document Reposting logs stream.');

    const onMessage = (payload: any) => {
        sendMsg(payload.data);
    };

    repostingEvents.on(eventChannel, onMessage);

    // Cleanup on disconnect
    req.on('close', () => {
        repostingEvents.off(eventChannel, onMessage);
    });
});

export default router;
