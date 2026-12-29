import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import pool, { rawPool } from '../db.js';
import { runWithSystemContext } from '../context/tenantContext.js';
import { getJwtSecret } from '../utils/jwtSecret.js';
import { ALL_FEATURES, FEATURE_CATALOG } from '../constants/features.js';
import {
    getTenantAccessState,
    invalidateTenantAccessCache,
} from './tenantAccessService.js';
import { SuperAdminService } from './superAdminService.js';

export type PaymentProviderType = 'INVOICE' | 'MONOBANK' | 'WAYFORPAY' | 'LIQPAY';

export interface PublicRegisterInput {
    companyName: string;
    adminEmail: string;
    adminPassword: string;
    planCode?: string;
    warehouseName?: string;
    phone?: string;
}

export interface CreateCheckoutInput {
    tenantId: string;
    planCode: string;
    months: number;
    provider: PaymentProviderType;
    returnUrl?: string;
    payerName?: string;
}

interface PaymentMeta {
    planCode: string;
    planName: string;
    months: number;
    invoiceNumber?: string | undefined;
    payerName?: string | undefined;
}

export function getConfiguredProviders() {
    return {
        INVOICE: {
            enabled: true,
            name: 'Рахунок на оплату (ФОП / ТОВ)',
            description: 'Безготівковий переказ за реквізитами IBAN',
        },
        MONOBANK: {
            enabled: Boolean(process.env.MONOBANK_TOKEN?.trim()),
            name: 'Monobank Acquiring',
            description: 'Оплата карткою Visa / Mastercard / Apple Pay / Google Pay',
        },
        WAYFORPAY: {
            enabled: Boolean(
                process.env.WAYFORPAY_MERCHANT_ACCOUNT?.trim() &&
                    process.env.WAYFORPAY_SECRET_KEY?.trim()
            ),
            name: 'WayForPay',
            description: 'Оплата карткою онлайн (Visa / Mastercard)',
        },
        LIQPAY: {
            enabled: Boolean(
                process.env.LIQPAY_PUBLIC_KEY?.trim() && process.env.LIQPAY_PRIVATE_KEY?.trim()
            ),
            name: 'LiqPay (ПриватБанк)',
            description: 'Оплата карткою або через Приват24',
        },
    };
}

export function getBillingSupplierRequisites() {
    return {
        name: process.env.BILLING_SUPPLIER_NAME?.trim() || 'RemoteOrder SaaS (налаштуйте BILLING_SUPPLIER_NAME)',
        edrpou: process.env.BILLING_SUPPLIER_EDRPOU?.trim() || '—',
        iban: process.env.BILLING_SUPPLIER_IBAN?.trim() || '—',
        bank: process.env.BILLING_SUPPLIER_BANK?.trim() || '—',
        taxStatus: process.env.BILLING_SUPPLIER_TAX_STATUS?.trim() || 'Платник єдиного податку, без ПДВ',
        contactEmail: process.env.BILLING_SUPPORT_EMAIL?.trim() || '',
        contactPhone: process.env.BILLING_SUPPORT_PHONE?.trim() || '',
    };
}

function encodePaymentMeta(meta: PaymentMeta): string {
    return JSON.stringify(meta);
}

export function parsePaymentMeta(comment: string | null | undefined): PaymentMeta | null {
    if (!comment) return null;
    try {
        const parsed = JSON.parse(comment);
        if (parsed && typeof parsed === 'object' && parsed.planCode && parsed.months) {
            return {
                planCode: String(parsed.planCode),
                planName: String(parsed.planName || parsed.planCode),
                months: Math.max(1, Math.min(36, Number(parsed.months) || 1)),
                invoiceNumber: parsed.invoiceNumber ? String(parsed.invoiceNumber) : undefined,
                payerName: parsed.payerName ? String(parsed.payerName) : undefined,
            };
        }
    } catch {
        // Plain text comment from manual SuperAdmin payments
    }
    return null;
}

export function computeWayForPaySignature(fields: Array<string | number>, secretKey: string): string {
    const signString = fields.map((f) => String(f)).join(';');
    return crypto.createHmac('md5', secretKey).update(signString, 'utf8').digest('hex');
}

export function computeLiqPaySignature(dataBase64: string, privateKey: string): string {
    return crypto
        .createHash('sha1')
        .update(`${privateKey}${dataBase64}${privateKey}`, 'utf8')
        .digest('base64');
}

function generateInvoiceNumber(): string {
    const now = new Date();
    const ym = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
    const rand = Math.floor(1000 + Math.random() * 9000);
    return `RO-${ym}-${rand}`;
}

export class BillingService {
    static async getPublicPlans() {
        return runWithSystemContext(async () => {
            const res = await pool.query(
                `SELECT id, code, name, "priceMonthly", currency, features, limits
                 FROM "Plan"
                 WHERE "isActive" = TRUE
                 ORDER BY "priceMonthly" ASC, code ASC`
            );
            return {
                plans: res.rows.map((p) => ({
                    ...p,
                    priceMonthly: Number(p.priceMonthly || 0),
                })),
                featureCatalog: ALL_FEATURES.map((key) => ({
                    key,
                    name: FEATURE_CATALOG[key].name,
                    description: FEATURE_CATALOG[key].description,
                })),
                trialDays: 14,
            };
        });
    }

    /**
     * Public self-registration flow: provisions a new company on a 14-day Trial
     * and returns an authenticated session payload matching /api/auth/login.
     */
    static async registerTenant(input: PublicRegisterInput) {
        const companyName = String(input.companyName || '').trim();
        const adminEmail = String(input.adminEmail || '').trim().toLowerCase();
        const adminPassword = String(input.adminPassword || '');
        const planCode = String(input.planCode || 'business').trim().toLowerCase();
        const warehouseName = String(input.warehouseName || 'Основний склад').trim();
        const phone = input.phone ? String(input.phone).trim() : '';

        if (companyName.length < 2) {
            throw new Error('Вкажіть назву компанії (мін. 2 символи)');
        }
        if (!adminEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adminEmail)) {
            throw new Error('Вкажіть коректний email');
        }
        if (adminPassword.length < 6) {
            throw new Error('Пароль має містити щонайменше 6 символів');
        }

        // Prevent duplicate self-registration with an already-existing admin email in another trial
        const existingRes = await runWithSystemContext(() =>
            pool.query(`SELECT id FROM "User" WHERE LOWER(email) = LOWER($1) LIMIT 1`, [adminEmail])
        );
        if (existingRes.rows.length > 0) {
            throw new Error('Користувач із таким email вже зареєстрований. Увійдіть у свій акаунт або використайте інший email.');
        }

        const notes = phone
            ? `Самореєстрація (14 днів Trial) · тел: ${phone}`
            : 'Самореєстрація (14 днів Trial)';

        const provisioned = await SuperAdminService.provisionTenant({
            name: companyName,
            planCode,
            status: 'TRIAL',
            trialDays: 14,
            adminEmail,
            adminPassword,
            warehouseName,
            notes,
        });

        const tenantId: string = provisioned.tenant.id;
        const adminUser = provisioned.adminUser;
        const accessState = await getTenantAccessState(tenantId, { skipCache: true });

        const token = jwt.sign(
            {
                id: adminUser.id,
                email: adminUser.email,
                role: adminUser.role,
                warehouseId: provisioned.seeded.warehouseId,
                tenantId,
            },
            getJwtSecret(),
            { expiresIn: '30d' }
        );

        return {
            token,
            user: {
                id: adminUser.id,
                email: adminUser.email,
                role: adminUser.role,
                tenantId,
                warehouseId: provisioned.seeded.warehouseId,
                counterpartyId: null,
                visibleWarehouses: [],
                visibleTerritories: [],
                visiblePriceTypes: [],
                preferences: {},
                permissions: {},
            },
            tenant: accessState
                ? {
                      id: accessState.tenantId,
                      name: accessState.name,
                      slug: accessState.slug,
                      status: accessState.status,
                      planCode: accessState.planCode,
                      planName: accessState.planName,
                      features: accessState.features,
                      limits: accessState.limits,
                      subscription: accessState.subscription,
                  }
                : null,
        };
    }

    static async getTenantBillingSummary(tenantId: string) {
        const [accessState, publicPlans, extraData] = await Promise.all([
            getTenantAccessState(tenantId, { skipCache: true }),
            this.getPublicPlans(),
            runWithSystemContext(async () => {
                const [usageRes, paymentsRes] = await Promise.all([
                    pool.query(
                        `SELECT
                            (SELECT COUNT(*)::int FROM "User" WHERE "tenantId" = $1) as users,
                            (SELECT COUNT(*)::int FROM "Warehouse" WHERE "tenantId" = $1 AND COALESCE("isDeleted", FALSE) = FALSE) as warehouses,
                            (SELECT COUNT(*)::int FROM "Organization" WHERE "tenantId" = $1) as organizations,
                            (SELECT COUNT(*)::int FROM "Product" WHERE "tenantId" = $1 AND COALESCE("deleted", FALSE) = FALSE) as products`,
                        [tenantId]
                    ),
                    pool.query(
                        `SELECT id, amount, currency, status, provider, "externalId", "paidAt", comment, "createdAt"
                         FROM "Payment"
                         WHERE "tenantId" = $1
                         ORDER BY "createdAt" DESC
                         LIMIT 30`,
                        [tenantId]
                    ),
                ]);
                return {
                    usage: usageRes.rows[0] || { users: 0, warehouses: 0, organizations: 0, products: 0 },
                    payments: paymentsRes.rows,
                };
            }),
        ]);

        if (!accessState) {
            throw new Error('Компанію не знайдено');
        }

        return {
            tenant: {
                id: accessState.tenantId,
                name: accessState.name,
                slug: accessState.slug,
                status: accessState.status,
                planCode: accessState.planCode,
                planName: accessState.planName,
                features: accessState.features,
                limits: accessState.limits,
                subscription: accessState.subscription,
            },
            usage: {
                users: Number(extraData.usage.users || 0),
                warehouses: Number(extraData.usage.warehouses || 0),
                organizations: Number(extraData.usage.organizations || 0),
                products: Number(extraData.usage.products || 0),
            },
            plans: publicPlans.plans,
            featureCatalog: publicPlans.featureCatalog,
            providers: getConfiguredProviders(),
            supplierRequisites: getBillingSupplierRequisites(),
            payments: extraData.payments.map((p) => {
                const meta = parsePaymentMeta(p.comment);
                return {
                    id: p.id,
                    amount: Number(p.amount || 0),
                    currency: p.currency,
                    status: p.status,
                    provider: p.provider,
                    externalId: p.externalId,
                    paidAt: p.paidAt,
                    createdAt: p.createdAt,
                    description: meta
                        ? `Тариф «${meta.planName}» (${meta.months} міс.)${meta.invoiceNumber ? ` · Рахунок ${meta.invoiceNumber}` : ''}`
                        : p.comment || p.provider,
                    meta,
                };
            }),
        };
    }

    /**
     * Creates a PENDING payment record and returns either printable FOP/TOV invoice data
     * or online acquiring checkout parameters (Monobank / WayForPay / LiqPay).
     */
    static async createCheckoutSession(input: CreateCheckoutInput) {
        const months = Math.max(1, Math.min(24, Math.floor(Number(input.months) || 1)));
        const provider = String(input.provider || 'INVOICE').toUpperCase() as PaymentProviderType;
        const planCode = String(input.planCode || '').trim().toLowerCase();

        const providers = getConfiguredProviders();
        if (!providers[provider]) {
            throw new Error(`Невідомий спосіб оплати: ${provider}`);
        }
        if (!providers[provider].enabled) {
            const err: any = new Error(
                `Онлайн-оплата через ${providers[provider].name} ще не активована (відсутні ключі еквайрингу). Оберіть «Рахунок на оплату (ФОП / ТОВ)».`
            );
            err.code = 'PROVIDER_NOT_CONFIGURED';
            err.statusCode = 503;
            throw err;
        }

        const { tenant, plan, subscriptionId } = await runWithSystemContext(async () => {
            const [tRes, pRes, sRes] = await Promise.all([
                pool.query(`SELECT id, name, slug FROM "Tenant" WHERE id = $1`, [input.tenantId]),
                pool.query(
                    `SELECT id, code, name, "priceMonthly", currency FROM "Plan" WHERE code = $1 AND "isActive" = TRUE LIMIT 1`,
                    [planCode]
                ),
                pool.query(
                    `SELECT id FROM "Subscription" WHERE "tenantId" = $1 ORDER BY "createdAt" DESC LIMIT 1`,
                    [input.tenantId]
                ),
            ]);
            return {
                tenant: tRes.rows[0] || null,
                plan: pRes.rows[0] || null,
                subscriptionId: sRes.rows[0]?.id || null,
            };
        });

        if (!tenant) throw new Error('Компанію не знайдено');
        if (!plan) throw new Error(`Тарифний план "${planCode}" не знайдено`);

        const monthlyPrice = Number(plan.priceMonthly || 0);
        // Apply standard 10% discount for 12-month prepayment
        const rawTotal = monthlyPrice * months;
        const amount = months >= 12 ? Math.round(rawTotal * 0.9 * 100) / 100 : rawTotal;
        const currency = plan.currency || 'UAH';
        const invoiceNumber = generateInvoiceNumber();

        const meta: PaymentMeta = {
            planCode: plan.code,
            planName: plan.name,
            months,
            invoiceNumber,
            payerName: input.payerName?.trim() || tenant.name,
        };

        const paymentRow = await runWithSystemContext(async () => {
            const res = await pool.query(
                `INSERT INTO "Payment" ("tenantId", "subscriptionId", "amount", "currency", "status", "provider", "externalId", "comment")
                 VALUES ($1, $2, $3, $4, 'PENDING', $5, $6, $7)
                 RETURNING id, amount, currency, status, provider, "externalId", "createdAt"`,
                [
                    tenant.id,
                    subscriptionId,
                    amount,
                    currency,
                    provider,
                    invoiceNumber,
                    encodePaymentMeta(meta),
                ]
            );
            return res.rows[0];
        });

        const publicBaseUrl =
            process.env.PUBLIC_APP_URL?.trim().replace(/\/+$/, '') ||
            (input.returnUrl ? new URL(input.returnUrl).origin : 'http://localhost:3000');

        const purpose = `Оплата підписки RemoteOrder — тариф «${plan.name}» (${months} міс.), компанія «${meta.payerName}», рахунок ${invoiceNumber}`;

        if (provider === 'INVOICE') {
            return {
                mode: 'INVOICE' as const,
                paymentId: paymentRow.id,
                invoice: {
                    invoiceNumber,
                    date: new Date().toISOString(),
                    amount,
                    currency,
                    months,
                    planCode: plan.code,
                    planName: plan.name,
                    payerName: meta.payerName,
                    purpose,
                    supplier: getBillingSupplierRequisites(),
                },
            };
        }

        if (provider === 'MONOBANK') {
            const token = process.env.MONOBANK_TOKEN!.trim();
            const monoRes = await fetch('https://api.monobank.ua/api/merchant/invoice/create', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Token': token,
                },
                body: JSON.stringify({
                    amount: Math.round(amount * 100), // kopiyky
                    ccy: 980, // UAH ISO 4217
                    merchantPaymInfo: {
                        reference: invoiceNumber,
                        destination: purpose,
                    },
                    redirectUrl: input.returnUrl || `${publicBaseUrl}/billing?paid=${invoiceNumber}`,
                    webHookUrl: `${publicBaseUrl}/api/billing/webhooks/monobank`,
                }),
            });

            if (!monoRes.ok) {
                const errText = await monoRes.text();
                throw new Error(`Monobank API error (${monoRes.status}): ${errText}`);
            }

            const monoData = (await monoRes.json()) as { invoiceId?: string; pageUrl?: string };
            if (monoData.invoiceId) {
                await runWithSystemContext(() =>
                    pool.query(`UPDATE "Payment" SET "externalId" = $1 WHERE id = $2`, [
                        monoData.invoiceId,
                        paymentRow.id,
                    ])
                );
            }

            return {
                mode: 'REDIRECT' as const,
                paymentId: paymentRow.id,
                checkoutUrl: monoData.pageUrl,
                externalId: monoData.invoiceId || invoiceNumber,
            };
        }

        if (provider === 'WAYFORPAY') {
            const merchantAccount = process.env.WAYFORPAY_MERCHANT_ACCOUNT!.trim();
            const secretKey = process.env.WAYFORPAY_SECRET_KEY!.trim();
            const merchantDomainName = new URL(publicBaseUrl).hostname;
            const orderDate = Math.floor(Date.now() / 1000);
            const productName = `RemoteOrder — ${plan.name} (${months} міс.)`;

            const signature = computeWayForPaySignature(
                [
                    merchantAccount,
                    merchantDomainName,
                    invoiceNumber,
                    orderDate,
                    amount,
                    currency,
                    productName,
                    1,
                    amount,
                ],
                secretKey
            );

            return {
                mode: 'FORM_POST' as const,
                paymentId: paymentRow.id,
                actionUrl: 'https://secure.wayforpay.com/pay',
                fields: {
                    merchantAccount,
                    merchantDomainName,
                    orderReference: invoiceNumber,
                    orderDate: String(orderDate),
                    amount: String(amount),
                    currency,
                    'productName[]': productName,
                    'productCount[]': '1',
                    'productPrice[]': String(amount),
                    returnUrl: input.returnUrl || `${publicBaseUrl}/billing?paid=${invoiceNumber}`,
                    serviceUrl: `${publicBaseUrl}/api/billing/webhooks/wayforpay`,
                    merchantSignature: signature,
                },
            };
        }

        // LIQPAY
        const publicKey = process.env.LIQPAY_PUBLIC_KEY!.trim();
        const privateKey = process.env.LIQPAY_PRIVATE_KEY!.trim();
        const liqPayload = {
            version: 3,
            public_key: publicKey,
            action: 'pay',
            amount,
            currency,
            description: purpose,
            order_id: invoiceNumber,
            result_url: input.returnUrl || `${publicBaseUrl}/billing?paid=${invoiceNumber}`,
            server_url: `${publicBaseUrl}/api/billing/webhooks/liqpay`,
        };
        const dataBase64 = Buffer.from(JSON.stringify(liqPayload), 'utf8').toString('base64');
        const signature = computeLiqPaySignature(dataBase64, privateKey);

        return {
            mode: 'FORM_POST' as const,
            paymentId: paymentRow.id,
            actionUrl: 'https://www.liqpay.ua/api/3/checkout',
            fields: {
                data: dataBase64,
                signature,
            },
        };
    }

    /**
     * Idempotently confirms a PENDING payment (by paymentId or externalId) and activates/extends
     * the tenant's subscription. Safe against duplicate webhook deliveries.
     */
    static async activatePaymentAndExtendSubscription(lookup: {
        paymentId?: string;
        externalId?: string;
    }): Promise<{ alreadyProcessed: boolean; paymentId: string; tenantId: string; newPeriodEnd: string }> {
        const client = await rawPool.connect();
        try {
            await client.query('BEGIN');
            await client.query(`SELECT set_config('app.bypass_rls', 'true', true)`);

            let payRes;
            if (lookup.paymentId) {
                payRes = await client.query(
                    `SELECT * FROM "Payment" WHERE id = $1 FOR UPDATE`,
                    [lookup.paymentId]
                );
            } else if (lookup.externalId) {
                payRes = await client.query(
                    `SELECT * FROM "Payment" WHERE "externalId" = $1 ORDER BY "createdAt" DESC LIMIT 1 FOR UPDATE`,
                    [lookup.externalId]
                );
            } else {
                throw new Error('paymentId or externalId is required');
            }

            if (payRes.rows.length === 0) {
                throw new Error('Платіж не знайдено');
            }

            const payment = payRes.rows[0];
            if (payment.status === 'PAID') {
                await client.query('COMMIT');
                return {
                    alreadyProcessed: true,
                    paymentId: payment.id,
                    tenantId: payment.tenantId,
                    newPeriodEnd: payment.paidAt ? new Date(payment.paidAt).toISOString() : new Date().toISOString(),
                };
            }

            const meta = parsePaymentMeta(payment.comment);
            const months = meta?.months ?? 1;
            const daysToAdd = months * 30;

            let targetPlanId: string | null = null;
            if (meta?.planCode) {
                const planRes = await client.query(`SELECT id FROM "Plan" WHERE code = $1 LIMIT 1`, [
                    meta.planCode,
                ]);
                targetPlanId = planRes.rows[0]?.id || null;
            }

            const tenantRes = await client.query(
                `SELECT id, "planId" FROM "Tenant" WHERE id = $1 FOR UPDATE`,
                [payment.tenantId]
            );
            if (!targetPlanId) {
                targetPlanId = tenantRes.rows[0]?.planId || null;
            }

            const subRes = await client.query(
                `SELECT * FROM "Subscription" WHERE "tenantId" = $1 ORDER BY "createdAt" DESC LIMIT 1 FOR UPDATE`,
                [payment.tenantId]
            );

            const now = new Date();
            const existingEndRaw = subRes.rows[0]?.currentPeriodEnd;
            const existingEnd = existingEndRaw ? new Date(existingEndRaw) : null;
            const baseDate =
                existingEnd && !isNaN(existingEnd.getTime()) && existingEnd > now ? existingEnd : now;
            const newPeriodEnd = new Date(baseDate.getTime() + daysToAdd * 24 * 60 * 60 * 1000);

            if (subRes.rows.length > 0) {
                await client.query(
                    `UPDATE "Subscription"
                     SET status = 'ACTIVE',
                         "planId" = COALESCE($1, "planId"),
                         "currentPeriodEnd" = $2,
                         "updatedAt" = NOW()
                     WHERE id = $3`,
                    [targetPlanId, newPeriodEnd, subRes.rows[0].id]
                );
            } else {
                await client.query(
                    `INSERT INTO "Subscription" ("tenantId", "planId", "status", "currentPeriodStart", "currentPeriodEnd")
                     VALUES ($1, $2, 'ACTIVE', NOW(), $3)`,
                    [payment.tenantId, targetPlanId, newPeriodEnd]
                );
            }

            await client.query(
                `UPDATE "Tenant"
                 SET status = 'ACTIVE',
                     "planId" = COALESCE($1, "planId"),
                     "updatedAt" = NOW()
                 WHERE id = $2`,
                [targetPlanId, payment.tenantId]
            );

            await client.query(
                `UPDATE "Payment" SET status = 'PAID', "paidAt" = NOW() WHERE id = $1`,
                [payment.id]
            );

            await client.query('COMMIT');
            invalidateTenantAccessCache(payment.tenantId);

            return {
                alreadyProcessed: false,
                paymentId: payment.id,
                tenantId: payment.tenantId,
                newPeriodEnd: newPeriodEnd.toISOString(),
            };
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    static async handleWayForPayWebhook(body: any) {
        const secretKey = process.env.WAYFORPAY_SECRET_KEY?.trim();
        if (!secretKey) throw new Error('WAYFORPAY_SECRET_KEY is not configured');

        const expectedSig = computeWayForPaySignature(
            [
                body.merchantAccount || '',
                body.orderReference || '',
                body.amount || '',
                body.currency || '',
                body.authCode || '',
                body.cardPan || '',
                body.transactionStatus || '',
                body.reasonCode || '',
            ],
            secretKey
        );

        if (!body.merchantSignature || expectedSig !== String(body.merchantSignature).toLowerCase()) {
            const err: any = new Error('Invalid WayForPay signature');
            err.statusCode = 403;
            throw err;
        }

        if (String(body.transactionStatus) === 'Approved' && body.orderReference) {
            await this.activatePaymentAndExtendSubscription({
                externalId: String(body.orderReference),
            });
        }

        const time = Math.floor(Date.now() / 1000);
        const orderReference = String(body.orderReference || '');
        const status = 'accept';
        const signature = computeWayForPaySignature([orderReference, status, time], secretKey);

        return { orderReference, status, time, signature };
    }

    static async handleLiqPayWebhook(body: any) {
        const privateKey = process.env.LIQPAY_PRIVATE_KEY?.trim();
        if (!privateKey) throw new Error('LIQPAY_PRIVATE_KEY is not configured');

        const data = String(body?.data || '');
        const signature = String(body?.signature || '');
        const expected = computeLiqPaySignature(data, privateKey);

        if (!data || !signature || expected !== signature) {
            const err: any = new Error('Invalid LiqPay signature');
            err.statusCode = 403;
            throw err;
        }

        const decoded = JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
        if ((decoded.status === 'success' || decoded.status === 'sandbox') && decoded.order_id) {
            await this.activatePaymentAndExtendSubscription({
                externalId: String(decoded.order_id),
            });
        }
        return { ok: true };
    }

    static async handleMonobankWebhook(body: any) {
        const token = process.env.MONOBANK_TOKEN?.trim();
        if (!token) throw new Error('MONOBANK_TOKEN is not configured');

        const invoiceId = String(body?.invoiceId || '');
        const status = String(body?.status || '');
        if (!invoiceId) {
            const err: any = new Error('Missing invoiceId');
            err.statusCode = 400;
            throw err;
        }

        if (status === 'success') {
            // Double-check invoice status directly with Monobank API to prevent spoofed webhooks
            const verifyRes = await fetch(
                `https://api.monobank.ua/api/merchant/invoice/status?invoiceId=${encodeURIComponent(invoiceId)}`,
                { headers: { 'X-Token': token } }
            );
            if (!verifyRes.ok) {
                const err: any = new Error('Failed to verify Monobank invoice status');
                err.statusCode = 403;
                throw err;
            }
            const verified = (await verifyRes.json()) as { status?: string; reference?: string };
            if (verified.status === 'success') {
                await this.activatePaymentAndExtendSubscription({
                    externalId: invoiceId,
                });
            }
        }
        return { ok: true };
    }
}
