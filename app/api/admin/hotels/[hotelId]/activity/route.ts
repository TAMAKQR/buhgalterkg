import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { assertAdmin, assertHotelAccess } from '@/lib/permissions';
import { handleApiError } from '@/lib/server/errors';
import { getSessionUser } from '@/lib/server/session';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest, { params }: { params: Promise<{ hotelId: string }> }) {
    try {
        const session = await getSessionUser(request);
        assertAdmin(session);
        const { hotelId } = await params;
        assertHotelAccess(session, hotelId);
        const shiftId = request.nextUrl.searchParams.get('shiftId');
        if (!shiftId) return new NextResponse('Shift is required', { status: 400 });

        const shift = await prisma.shift.findFirst({
            where: { id: shiftId, hotelId },
            select: { openedAt: true, closedAt: true },
        });
        if (!shift) return new NextResponse('Shift not found', { status: 404 });

        const logs = await prisma.roomStayAuditLog.findMany({
            where: {
                hotelId,
                createdAt: {
                    gte: shift.openedAt,
                    lte: shift.closedAt ?? new Date(),
                },
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: 501,
            select: {
                id: true,
                stayId: true,
                actorUserId: true,
                actorName: true,
                actorRole: true,
                action: true,
                details: true,
                createdAt: true,
                stay: {
                    select: {
                        guestName: true,
                        bookingNumber: true,
                        room: { select: { label: true } },
                    },
                },
            },
        });

        return NextResponse.json({
            logs: logs.slice(0, 500).map((log) => ({
                ...log,
                stay: log.stay ? {
                    guestName: log.stay.guestName,
                    bookingNumber: log.stay.bookingNumber,
                    roomLabel: log.stay.room.label,
                } : null,
            })),
            truncated: logs.length > 500,
        });
    } catch (error) {
        return handleApiError(error, 'Failed to load hotel activity');
    }
}
