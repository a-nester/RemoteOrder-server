import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import https from 'https';
import crypto from 'crypto';
import { execFile } from 'child_process';
import util from 'util';
import pool from '../db.js';

const execFileAsync = util.promisify(execFile);

const BACKUP_DIR = path.join(process.cwd(), 'backups');
const TELEGRAM_MAX_FILE_BYTES = 50 * 1024 * 1024; // Telegram Bot API 50 MB limit

// Ensure local backup directory exists
if (!fs.existsSync(BACKUP_DIR)) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
}

export interface BackupFileInfo {
  filename: string;
  size: number;
  createdAt: string;
  telegramSent?: boolean;
  telegramError?: string;
}

export interface TelegramSendResult {
  sent: boolean;
  error?: string;
}

const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
};

export const BackupService = {
  /**
   * Sends a backup buffer to a configured Telegram chat/channel via Bot API (sendDocument).
   * Requires TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID environment variables.
   * Optional: TELEGRAM_THREAD_ID for forum topic messages.
   */
  sendToTelegram: async (
    filename: string,
    fileBuffer: Buffer,
    caption: string
  ): Promise<TelegramSendResult> => {
    const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
    const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
    const threadId = process.env.TELEGRAM_THREAD_ID?.trim();

    if (!botToken || !chatId) {
      console.log('ℹ️ Telegram backup delivery skipped (TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not configured).');
      return { sent: false, error: 'Telegram not configured' };
    }

    if (fileBuffer.length > TELEGRAM_MAX_FILE_BYTES) {
      const msg = `Backup size (${formatBytes(fileBuffer.length)}) exceeds Telegram Bot API 50 MB limit`;
      console.error(`❌ ${msg}`);
      return { sent: false, error: msg };
    }

    const boundary = `----RemoteOrderBackup${crypto.randomBytes(12).toString('hex')}`;
    const chunks: Buffer[] = [];

    const appendField = (name: string, value: string) => {
      chunks.push(
        Buffer.from(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
            `${value}\r\n`,
          'utf-8'
        )
      );
    };

    appendField('chat_id', chatId);
    appendField('caption', caption);
    if (threadId) {
      appendField('message_thread_id', threadId);
    }

    chunks.push(
      Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="document"; filename="${filename}"\r\n` +
          `Content-Type: application/gzip\r\n\r\n`,
        'utf-8'
      )
    );
    chunks.push(fileBuffer);
    chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf-8'));

    const body = Buffer.concat(chunks);

    return new Promise<TelegramSendResult>((resolve) => {
      const req = https.request(
        {
          hostname: 'api.telegram.org',
          port: 443,
          path: `/bot${botToken}/sendDocument`,
          method: 'POST',
          headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': body.length,
          },
          timeout: 60_000,
        },
        (res) => {
          const responseChunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => responseChunks.push(chunk));
          res.on('end', () => {
            const rawResponse = Buffer.concat(responseChunks).toString('utf-8');
            try {
              const parsed = JSON.parse(rawResponse);
              if (res.statusCode === 200 && parsed.ok) {
                console.log(`✅ Backup ${filename} (${formatBytes(fileBuffer.length)}) sent to Telegram.`);
                resolve({ sent: true });
              } else {
                const errMsg = parsed.description || `HTTP ${res.statusCode}`;
                console.error(`❌ Telegram sendDocument failed: ${errMsg}`);
                resolve({ sent: false, error: errMsg });
              }
            } catch {
              const errMsg = `HTTP ${res.statusCode}: ${rawResponse.slice(0, 200)}`;
              console.error(`❌ Telegram sendDocument invalid response: ${errMsg}`);
              resolve({ sent: false, error: errMsg });
            }
          });
        }
      );

      req.on('timeout', () => {
        req.destroy();
        const errMsg = 'Telegram upload timed out after 60s';
        console.error(`❌ ${errMsg}`);
        resolve({ sent: false, error: errMsg });
      });

      req.on('error', (err) => {
        console.error('❌ Telegram upload request error:', err);
        resolve({ sent: false, error: err.message });
      });

      req.write(body);
      req.end();
    });
  },

  /**
   * Generates a compressed SQL dump of the database, saves it to local disk,
   * and sends a copy to Telegram (if configured).
   * Never stores backup blobs inside PostgreSQL to avoid DB bloat and recursion.
   */
  createBackup: async (): Promise<BackupFileInfo> => {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `backup_${timestamp}.sql.gz`;
    const filePath = path.join(BACKUP_DIR, filename);

    // Ensure local backup directory exists
    if (!fs.existsSync(BACKUP_DIR)) {
      fs.mkdirSync(BACKUP_DIR, { recursive: true });
    }

    // Try pg_dump first via execFile (no shell, so quotes around "DatabaseBackup" are preserved!)
    let sqlDumpContent = '';
    const dbUrl = process.env.DATABASE_URL;

    try {
      if (dbUrl) {
        const { stdout } = await execFileAsync(
          'pg_dump',
          ['--exclude-table=public."DatabaseBackup"', dbUrl],
          { maxBuffer: 100 * 1024 * 1024 }
        );
        sqlDumpContent = stdout;
      }
    } catch (e) {
      console.warn(
        'pg_dump binary unavailable or failed, using native Node fallback dumper...',
        e instanceof Error ? e.message : String(e)
      );
    }

    if (!sqlDumpContent) {
      // Fallback: Dump tables directly using PostgreSQL metadata
      sqlDumpContent = await BackupService.generateNativeSqlDump();
    }

    // Compress to gzip buffer
    const compressedBuffer = zlib.gzipSync(Buffer.from(sqlDumpContent, 'utf-8'));

    // Write to local disk cache
    fs.writeFileSync(filePath, compressedBuffer);
    const stats = fs.statSync(filePath);
    const createdAt = new Date().toISOString();

    // Deliver copy to Telegram (non-blocking for local backup availability)
    const caption = `📦 RemoteOrder DB Backup\n📅 ${createdAt.replace('T', ' ').slice(0, 19)} UTC\n💾 ${formatBytes(stats.size)}`;
    const tgResult = await BackupService.sendToTelegram(filename, compressedBuffer, caption);

    // Run local disk retention cleanup (keep latest 7 backups)
    await BackupService.cleanupOldBackups(7);

    const result: BackupFileInfo = {
      filename,
      size: stats.size,
      createdAt,
      telegramSent: tgResult.sent,
    };
    if (tgResult.error) {
      result.telegramError = tgResult.error;
    }
    return result;
  },

  /**
   * Native fallback SQL dump generator if pg_dump CLI is not installed on the server.
   */
  generateNativeSqlDump: async (): Promise<string> => {
    const client = await pool.connect();
    try {
      let dump = `-- RemoteOrder PostgreSQL Database Dump\n-- Date: ${new Date().toISOString()}\n\n`;

      // Get all user tables except DatabaseBackup
      const tablesRes = await client.query(`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name != 'DatabaseBackup'
        ORDER BY table_name;
      `);

      for (const row of tablesRes.rows) {
        const tableName = row.table_name;
        dump += `-- Table: "${tableName}"\n`;

        // Fetch all rows
        const dataRes = await client.query(`SELECT * FROM "${tableName}"`);
        if (dataRes.rows.length === 0) continue;

        const columns = Object.keys(dataRes.rows[0]);
        const colNames = columns.map((c) => `"${c}"`).join(', ');

        for (const dataRow of dataRes.rows) {
          const values = columns
            .map((col) => {
              const val = dataRow[col];
              if (val === null || val === undefined) return 'NULL';
              if (typeof val === 'number' || typeof val === 'boolean') return val;
              if (val instanceof Date) return `'${val.toISOString()}'`;
              if (Buffer.isBuffer(val)) return `'\\x${val.toString('hex')}'::bytea`;
              if (typeof val === 'object') return `'${JSON.stringify(val).replace(/'/g, "''")}'::jsonb`;
              return `'${String(val).replace(/'/g, "''")}'`;
            })
            .join(', ');

          dump += `INSERT INTO "${tableName}" (${colNames}) VALUES (${values}) ON CONFLICT DO NOTHING;\n`;
        }
        dump += `\n`;
      }

      return dump;
    } finally {
      client.release();
    }
  },

  /**
   * Lists all existing backup files from local disk.
   */
  listBackups: async (): Promise<BackupFileInfo[]> => {
    const backups: BackupFileInfo[] = [];

    if (fs.existsSync(BACKUP_DIR)) {
      const files = fs.readdirSync(BACKUP_DIR);
      for (const file of files) {
        if (file.endsWith('.sql.gz') || file.endsWith('.sql')) {
          const filePath = path.join(BACKUP_DIR, file);
          const stats = fs.statSync(filePath);
          backups.push({
            filename: file,
            size: stats.size,
            createdAt: stats.mtime.toISOString(),
          });
        }
      }
    }

    return backups.sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
  },

  /**
   * Deletes a backup file from local disk cache.
   */
  deleteBackup: async (filename: string): Promise<boolean> => {
    const safeFilename = path.basename(filename);
    const filePath = path.join(BACKUP_DIR, safeFilename);

    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }

    return false;
  },

  /**
   * Returns the local file path for downloading a backup.
   */
  getBackupFilePath: async (filename: string): Promise<string | null> => {
    const safeFilename = path.basename(filename);
    const filePath = path.join(BACKUP_DIR, safeFilename);

    if (fs.existsSync(filePath)) {
      return filePath;
    }

    return null;
  },

  /**
   * Cleans up old local disk backups beyond retainCount (default 7 files).
   */
  cleanupOldBackups: async (retainCount = 7): Promise<number> => {
    const backups = await BackupService.listBackups();
    if (backups.length <= retainCount) return 0;

    const toDelete = backups.slice(retainCount);
    let deletedCount = 0;

    for (const b of toDelete) {
      if (await BackupService.deleteBackup(b.filename)) {
        deletedCount++;
      }
    }

    return deletedCount;
  },
};
