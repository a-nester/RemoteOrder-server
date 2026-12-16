export const VAT_RATE = 0.2;
export const VAT_MULTIPLIER = 1.2;

export function round2(val: number): number {
    const n = Number(val || 0);
    if (!Number.isFinite(n)) return 0;
    return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function priceNoVatToWithVat(priceNoVat: number): number {
    return round2(Number(priceNoVat || 0) * VAT_MULTIPLIER);
}

export function priceWithVatToNoVat(priceWithVat: number): number {
    return round2(Number(priceWithVat || 0) / VAT_MULTIPLIER);
}

export interface NetVatItemInput {
    quantity: number;
    priceNoVat: number;
}

export interface NetVatItemComputed {
    quantity: number;
    priceNoVat: number;
    priceWithVat: number;
    totalNoVat: number;
    totalWithVat: number;
}

/**
 * 1C Variant A ("ПДВ зверху"):
 *  - per line: totalNoVat = round(quantity * priceNoVat, 2)
 *  - document: totalWithoutVat = sum(totalNoVat)
 *  - document: vatAmount = round(totalWithoutVat * 0.2, 2)
 *  - document: totalWithVat = round(totalWithoutVat + vatAmount, 2)
 *  - per line totalWithVat is allocated as round(totalNoVat * 1.2, 2),
 *    with any ±0.01..0.02 rounding residual adjusted on the largest-amount line
 *    so sum(item.totalWithVat) === totalWithVat exactly (for item-level reports & TTN).
 */
export function calculateVatDocumentTotals<T extends NetVatItemInput>(items: T[]): {
    items: Array<T & NetVatItemComputed>;
    totalWithoutVat: number;
    vatAmount: number;
    totalWithVat: number;
} {
    const computed = items.map((item) => {
        const qty = Number(item.quantity || 0);
        const priceNoVat = round2(Number(item.priceNoVat || 0));
        const priceWithVat = priceNoVatToWithVat(priceNoVat);
        const totalNoVat = round2(qty * priceNoVat);
        const totalWithVat = round2(totalNoVat * VAT_MULTIPLIER);
        return {
            ...item,
            quantity: qty,
            priceNoVat,
            priceWithVat,
            totalNoVat,
            totalWithVat,
        };
    });

    const totalWithoutVat = round2(computed.reduce((sum, it) => sum + it.totalNoVat, 0));
    const vatAmount = round2(totalWithoutVat * VAT_RATE);
    const totalWithVat = round2(totalWithoutVat + vatAmount);

    if (computed.length > 0) {
        const rawWithVatSum = round2(computed.reduce((sum, it) => sum + it.totalWithVat, 0));
        const diff = round2(totalWithVat - rawWithVatSum);
        if (Math.abs(diff) >= 0.005) {
            let maxItem = computed[0]!;
            for (let i = 1; i < computed.length; i++) {
                const candidate = computed[i];
                if (candidate && candidate.totalNoVat > maxItem.totalNoVat) {
                    maxItem = candidate;
                }
            }
            maxItem.totalWithVat = round2(maxItem.totalWithVat + diff);
        }
    }

    return {
        items: computed,
        totalWithoutVat,
        vatAmount,
        totalWithVat,
    };
}
