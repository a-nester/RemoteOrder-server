import { AsyncLocalStorage } from 'node:async_hooks';

export interface TenantContextStore {
    tenantId: string | null;
    bypassRls: boolean;
    userId?: string | number | null;
    role?: string | null;
}

const tenantStorage = new AsyncLocalStorage<TenantContextStore>();

export function runWithTenantContext<T>(ctx: TenantContextStore, fn: () => T): T {
    return tenantStorage.run(ctx, fn);
}

export function runWithSystemContext<T>(fn: () => T): T {
    return tenantStorage.run({ tenantId: null, bypassRls: true }, fn);
}

export function getTenantContext(): TenantContextStore | undefined {
    return tenantStorage.getStore();
}

export function getCurrentTenantId(): string | null {
    return tenantStorage.getStore()?.tenantId ?? null;
}
