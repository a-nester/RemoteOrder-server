import pg from 'pg';
import dotenv from 'dotenv';
import { getTenantContext, TenantContextStore } from './context/tenantContext.js';

dotenv.config();

export const rawPool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: {
    rejectUnauthorized: false, // Required for Render
  },
});

async function applyRlsSettings(
  client: pg.PoolClient,
  ctx: TenantContextStore,
  isLocal: boolean
): Promise<void> {
  const tenantIdVal = ctx.tenantId || '';
  const bypassVal = ctx.bypassRls ? 'true' : 'false';
  await client.query(
    `SELECT set_config('app.current_tenant_id', $1, $3), set_config('app.bypass_rls', $2, $3)`,
    [tenantIdVal, bypassVal, isLocal]
  );
}

async function resetRlsSettings(client: pg.PoolClient): Promise<void> {
  await client.query(
    `SELECT set_config('app.current_tenant_id', '', false), set_config('app.bypass_rls', 'false', false)`
  );
}

const pool = {
  async query(text: any, params?: any[]): Promise<pg.QueryResult<any>> {
    const ctx = getTenantContext();
    if (!ctx) {
      return params !== undefined ? rawPool.query(text, params) : rawPool.query(text);
    }

    const client = await rawPool.connect();
    try {
      await client.query('BEGIN');
      await applyRlsSettings(client, ctx, true);
      const res = params !== undefined ? await client.query(text, params) : await client.query(text);
      await client.query('COMMIT');
      return res;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  },

  async connect(): Promise<pg.PoolClient> {
    const ctx = getTenantContext();
    const client = await rawPool.connect();
    if (!ctx) {
      return client;
    }

    try {
      await applyRlsSettings(client, ctx, false);
    } catch (err) {
      client.release(true);
      throw err;
    }

    const originalRelease = client.release.bind(client);
    let released = false;

    client.release = ((err?: Error | boolean) => {
      if (released) return;
      released = true;
      if (err) {
        originalRelease(err);
        return;
      }
      resetRlsSettings(client)
        .then(() => originalRelease())
        .catch(() => originalRelease(true));
    }) as any;

    return client;
  },

  end: () => rawPool.end(),
  on: (...args: Parameters<pg.Pool['on']>) => rawPool.on(...args),
};

export const connectDB = async () => {
  try {
    const client = await rawPool.connect();
    console.log('✅ PostgreSQL Connected via pg');
    client.release();
  } catch (error) {
    if (error instanceof Error) {
      console.error(`❌ Database Error: ${error.message}`);
    } else {
      console.error('❌ An unknown error occurred');
    }
    process.exit(1);
  }
};

export const disconnectDB = async () => {
  await rawPool.end();
};

export default pool;
