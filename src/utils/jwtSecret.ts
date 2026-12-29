import dotenv from 'dotenv';

dotenv.config();

let warnedMissingSecret = false;

export function getJwtSecret(): string {
    const envSecret = process.env.JWT_SECRET?.trim();
    if (envSecret) {
        return envSecret;
    }

    if (process.env.REQUIRE_JWT_SECRET === 'true') {
        throw new Error('FATAL: JWT_SECRET environment variable is required but not set.');
    }

    if (!warnedMissingSecret) {
        warnedMissingSecret = true;
        console.warn(
            '⚠️ [SECURITY WARNING] JWT_SECRET is not set in environment variables. ' +
            'Please configure a strong random JWT_SECRET before onboarding SaaS tenants.'
        );
    }

    return 'your-secret-key';
}
