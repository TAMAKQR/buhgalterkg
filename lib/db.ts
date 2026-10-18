import { PrismaClient } from '@prisma/client';

const globalForPrisma = globalThis as { prisma?: PrismaClient };

const resolveDatabaseUrl = () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) return undefined;

    try {
        const url = new URL(databaseUrl);
        if (!url.searchParams.has('connection_limit')) {
            const configuredLimit = Number(process.env.PRISMA_CONNECTION_LIMIT ?? '5');
            const connectionLimit = Number.isSafeInteger(configuredLimit) && configuredLimit > 0
                ? Math.min(configuredLimit, 20)
                : 5;
            url.searchParams.set('connection_limit', String(connectionLimit));
        }
        return url.toString();
    } catch {
        // Preserve Prisma's native validation error for malformed connection
        // strings instead of masking it during module initialization.
        return databaseUrl;
    }
};

const databaseUrl = resolveDatabaseUrl();

export const prisma =
    globalForPrisma.prisma ??
    new PrismaClient({
        ...(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : {}),
        log: process.env.PRISMA_LOG_QUERIES === 'true'
            ? ['query', 'error', 'warn']
            : ['error', 'warn']
    });

// Next.js can evaluate server modules from more than one route bundle. Keeping
// the client on globalThis makes every route in this Node process share one
// connection pool instead of allocating a new Prisma engine per bundle.
globalForPrisma.prisma = prisma;
