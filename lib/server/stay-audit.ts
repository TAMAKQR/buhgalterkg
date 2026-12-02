import { Prisma } from '@prisma/client';
import type { SessionUser } from '@/lib/types';

type AuditClient = Pick<Prisma.TransactionClient, 'roomStayAuditLog'>;

export const writeStayAuditLog = async (
    tx: AuditClient,
    input: {
        hotelId: string;
        stayId?: string | null;
        actor: SessionUser;
        action: string;
        details?: Prisma.InputJsonValue;
    }
) => tx.roomStayAuditLog.create({
    data: {
        hotelId: input.hotelId,
        stayId: input.stayId ?? null,
        actorUserId: input.actor.id === 'manual-admin' ? null : input.actor.id,
        actorName: input.actor.displayName,
        actorRole: input.actor.role,
        action: input.action,
        ...(input.details ? { details: input.details } : {}),
    },
});
