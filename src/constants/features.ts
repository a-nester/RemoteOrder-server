export const ALL_FEATURES = [
    'vat_accounting',
    'official_docs_ttn',
    'client_pricing',
    'route_sheets',
    'collection_planner',
    'finance',
    'inventory_advanced',
    'territories',
    'client_apps',
    'price_list_export',
    'telegram_backups',
] as const;

export type FeatureKey = (typeof ALL_FEATURES)[number];

export const FEATURE_CATALOG: Record<FeatureKey, { name: string; description: string }> = {
    vat_accounting: {
        name: 'ПДВ-облік',
        description: 'Типи цін з ПДВ, переведення ÷ 1.2, розрахунок ПДВ зверху (1С Варіант А), стовпчики без/з ПДВ',
    },
    official_docs_ttn: {
        name: 'Офіційні документи та ТТН',
        description: 'Офіційні назви, ЄДРПОУ, пресети водіїв/транспорту, друк та експорт офіційної накладної й ТТН',
    },
    client_pricing: {
        name: 'Персональні ціни клієнтів',
        description: 'Документи установки цін клієнтів, матриця персональних знижок/націнок та правила округлення',
    },
    route_sheets: {
        name: 'Маршрутні листи та логістика',
        description: 'Маршрутні листи доставки, групування накладних і пакетний друк документів водію',
    },
    collection_planner: {
        name: 'Планувальник збору замовлень',
        description: 'Циклічний планувальник обдзвону/візитів по днях тижня для менеджерів',
    },
    finance: {
        name: 'Фінанси та взаєморозрахунки',
        description: 'Каси, ордери, статті руху коштів, контроль оплат, акти звірки та звіт руху коштів',
    },
    inventory_advanced: {
        name: 'Розширений склад',
        description: 'Інвентаризації, переміщення між складами, повернення постачальнику, масове перепроведення',
    },
    territories: {
        name: 'Території та права менеджерів',
        description: 'Поділ клієнтів по територіях, розмежування видимості складів, територій і типів цін',
    },
    client_apps: {
        name: 'Клієнтські додатки (Десктоп + Телефон)',
        description: 'Доступ до десктопного та мобільного додатків, інкрементальна офлайн-синхронізація',
    },
    price_list_export: {
        name: 'Брендовані прайс-листи (Excel / Друк)',
        description: 'Генерація прайс-листів у Excel та на друк із персональними знижками й реквізитами компанії',
    },
    telegram_backups: {
        name: 'Автобекапи в Telegram',
        description: 'Персональний Telegram-бот компанії та вивантаження резервних копій даних організації',
    },
};

export const START_PLAN_FEATURES: FeatureKey[] = [
    'price_list_export',
];

export const BUSINESS_PLAN_FEATURES: FeatureKey[] = [
    'price_list_export',
    'client_pricing',
    'finance',
    'territories',
    'inventory_advanced',
    'collection_planner',
];

export const PRO_PLAN_FEATURES: FeatureKey[] = [...ALL_FEATURES];
