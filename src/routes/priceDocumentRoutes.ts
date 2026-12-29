import { Router } from 'express';
import { adminAuth } from '../middleware/auth.js';
import {
    createDocument,
    getDocuments,
    getDocument,
    updateDocument,
    updateDocumentItems,
    applyDocument,
    unpostDocument,
    copyDocument,
    deleteDocument
} from '../controllers/priceDocumentController.js';

const router = Router();

router.use(adminAuth);

router.post('/', createDocument);
router.get('/', getDocuments);
router.get('/:id', getDocument);
router.put('/:id', updateDocument);
router.put('/:id/items', updateDocumentItems);
router.post('/:id/apply', applyDocument);
router.post('/:id/unpost', unpostDocument);
router.post('/:id/copy', copyDocument);
router.delete('/:id', deleteDocument);

export default router;
