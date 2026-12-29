import { Router, Response } from 'express';
import { adminAuth, requireAdmin, AuthRequest } from '../middleware/auth.js';
import { requireFeature } from '../middleware/subscriptionMiddleware.js';
import { BackupService } from '../services/backupService.js';

const router = Router();

// Require admin role + telegram_backups feature (super_admin bypasses feature check)
router.use(adminAuth as any, requireAdmin as any, requireFeature('telegram_backups') as any);

const resolveBackupTenantScope = (req: AuthRequest): string | null => {
  const role = String(req.user?.role || '').toLowerCase();
  if (role === 'super_admin' && req.query.scope === 'system') {
    return null;
  }
  return req.user?.tenantId || null;
};

// GET /api/admin/backups - List backups (tenant-scoped)
router.get('/', async (req: AuthRequest, res: Response) => {
  try {
    const tenantId = resolveBackupTenantScope(req);
    const backups = await BackupService.listBackups(tenantId);
    res.json({ success: true, data: backups });
  } catch (error) {
    console.error('List backups error:', error);
    res.status(500).json({ error: 'Failed to list backups' });
  }
});

// POST /api/admin/backups - Create instant backup (tenant-scoped)
router.post('/', async (req: AuthRequest, res: Response) => {
  try {
    const tenantId = resolveBackupTenantScope(req);
    const backup = await BackupService.createBackup(tenantId);
    res.status(201).json({ success: true, message: 'Backup created successfully', data: backup });
  } catch (error) {
    console.error('Create backup error:', error);
    res.status(500).json({ error: 'Failed to create backup', details: error instanceof Error ? error.message : String(error) });
  }
});

// GET /api/admin/backups/telegram-settings - Get Telegram backup settings (tenant-scoped)
router.get('/telegram-settings', async (req: AuthRequest, res: Response) => {
  try {
    const tenantId = resolveBackupTenantScope(req);
    const settings = await BackupService.getTelegramSettings(tenantId);
    res.json({ success: true, data: settings });
  } catch (error) {
    console.error('Get Telegram backup settings error:', error);
    res.status(500).json({ error: 'Failed to load Telegram backup settings' });
  }
});

// PUT /api/admin/backups/telegram-settings - Save Telegram backup settings (tenant-scoped)
router.put('/telegram-settings', async (req: AuthRequest, res: Response) => {
  try {
    const { telegramBotToken, telegramChatId } = req.body || {};

    if (typeof telegramBotToken !== 'string' || typeof telegramChatId !== 'string') {
      return res.status(400).json({ error: 'telegramBotToken and telegramChatId must be strings' });
    }

    const tenantId = resolveBackupTenantScope(req);
    const settings = await BackupService.saveTelegramSettings(telegramBotToken, telegramChatId, tenantId);
    res.json({ success: true, message: 'Telegram settings saved successfully', data: settings });
  } catch (error) {
    console.error('Save Telegram backup settings error:', error);
    res.status(500).json({ error: 'Failed to save Telegram backup settings' });
  }
});

// GET /api/admin/backups/:filename/download - Download backup file (tenant-scoped)
router.get('/:filename/download', async (req: AuthRequest, res: Response) => {
  try {
    const tenantId = resolveBackupTenantScope(req);
    const filename = String(req.params.filename);
    const filePath = await BackupService.getBackupFilePath(filename, tenantId);

    if (!filePath) {
      return res.status(404).json({ error: 'Backup file not found' });
    }

    res.download(filePath, filename);
  } catch (error) {
    console.error('Download backup error:', error);
    res.status(500).json({ error: 'Failed to download backup' });
  }
});

// DELETE /api/admin/backups/:filename - Delete backup file (tenant-scoped)
router.delete('/:filename', async (req: AuthRequest, res: Response) => {
  try {
    const tenantId = resolveBackupTenantScope(req);
    const filename = String(req.params.filename);
    const deleted = await BackupService.deleteBackup(filename, tenantId);

    if (!deleted) {
      return res.status(404).json({ error: 'Backup file not found' });
    }

    res.json({ success: true, message: 'Backup deleted successfully' });
  } catch (error) {
    console.error('Delete backup error:', error);
    res.status(500).json({ error: 'Failed to delete backup' });
  }
});

export default router;
