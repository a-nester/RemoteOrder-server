import { calculateClientFinalPrice, resolveLiveBasePrice } from '../services/clientPriceDocumentService.js';
import { priceNoVatToWithVat } from './vatCalc.js';

export interface Product {
    id: string;
    name: string;
    officialName?: string | null;
    unit: string;
    category: string;
    inBox?: number | null;
    barcode?: string | null;
    packing?: string | null;
    tara?: string | null;
    prices?: any; // internal use
    price?: number; // external use
    basePrice?: number;
    discountPercent?: number;
    priceTypeIsVat?: boolean;
    priceNoVat?: number;
    priceWithVat?: number;
    photos?: string[];
    deleted: boolean;
    updatedAt: Date;
}

export interface User {
    id: string;
    priceType?: string;
    counterpartyId?: string | null;
}

export interface ActiveClientDiscount {
    discountPercent: number;
    roundingMethod?: string | undefined;
    roundingValue?: number | undefined;
}

export interface TransformProductOptions {
    priceTypeSlug?: string | null | undefined;
    priceTypeId?: string | null | undefined;
    priceTypeIsVat?: boolean | undefined;
    discounts?: Record<string, ActiveClientDiscount> | undefined;
}

export const transformProductForUser = (
    product: Product,
    user?: User,
    options?: TransformProductOptions
): Partial<Product> => {
    // 1. Clone product to avoid mutating original
    const { prices, ...publicProduct } = product;

    // 2. If no user (Public API), return without price info
    if (!user) {
        return publicProduct;
    }

    // 3. Determine live base price (prefer counterparty's PriceType slug, then user.priceType, then standard)
    const effectivePriceTypeSlug = options?.priceTypeSlug || user.priceType || 'standard';
    const basePrice = resolveLiveBasePrice(
        prices,
        effectivePriceTypeSlug,
        options?.priceTypeId,
        null,
        0
    );

    // 4. Apply active client discount if present
    const productIdStr = String(product.id || '');
    const discount = options?.discounts?.[productIdStr] || options?.discounts?.[productIdStr.toLowerCase()];
    const isVat = Boolean(options?.priceTypeIsVat);

    const finalPrice = (discount && discount.discountPercent !== 0)
        ? calculateClientFinalPrice(
            basePrice,
            discount.discountPercent,
            discount.roundingMethod || 'UP',
            discount.roundingValue
        )
        : basePrice;

    const vatFields = isVat
        ? {
            priceTypeIsVat: true,
            priceNoVat: finalPrice,
            priceWithVat: priceNoVatToWithVat(finalPrice)
        }
        : {};

    if (discount && discount.discountPercent !== 0) {
        return {
            ...publicProduct,
            price: finalPrice,
            basePrice,
            discountPercent: discount.discountPercent,
            ...vatFields
        };
    }

    // 5. Return product with base price
    return {
        ...publicProduct,
        price: finalPrice,
        ...vatFields
    };
};
