import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { assertHotelAccess } from '@/lib/permissions';
import { handleApiError } from '@/lib/server/errors';
import { getSessionUser } from '@/lib/server/session';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest, { params }: { params: Promise<{ hotelId: string }> }) {
    try {
        const session = await getSessionUser(request);
        const { hotelId } = await params;
        assertHotelAccess(session, hotelId);
        const search = request.nextUrl.searchParams;
        const actorUserId = search.get('userId') || undefined;
        const stayId = search.get('stayId') || undefined;
        const limit = Math.min(Math.max(Number(search.get('limit') || 100), 1), 500);
        const cursor = search.get('cursor') || undefined;

        const logs = await prisma.roomStayAuditLog.findMany({
            where: { hotelId, ...(actorUserId ? { actorUserId } : {}), ...(stayId ? { stayId } : {}) },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: limit,
            ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
            select: {
                id: true,
                stayId: true,
                actorUserId: true,
                actorName: true,
                actorRole: true,
                action: true,
                details: true,
                createdAt: true,
                stay: { select: { guestName: true, bookingNumber: true, room: { select: { label: true } } } },
            },
        });

        return NextResponse.json({ logs, nextCursor: logs.length === limit ? logs.at(-1)?.id ?? null : null });
    } catch (error) {
        return handleApiError(error, 'Failed to load hotel activity');
    }
}
