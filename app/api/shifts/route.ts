import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { Prisma, ShiftStatus, UserRole } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/server/session';
import { assertHotelOperatorAccess, assertOperationalRole } from '@/lib/permissions';
import { handleApiError, SessionError } from '@/lib/server/errors';
import { upgradeLegacyPin, verifyPin } from '@/lib/pin';

export const dynamic = 'force-dynamic';

const openShiftSchema = z.object({
    hotelId: z.string().cuid(),
    openingCash: z.number().int().nonnegative(),
    openingCashUsd: z.number().int().nonnegative().optional(),
    note: z.string().optional(),
    action: z.literal('open'),
    pinCode: z.string().regex(/^\d{6}$/).optional()
});

export async function POST(request: NextRequest) {
    try {
        const body = await request.json();
        const session = await getSessionUser(request);
        const payload = openShiftSchema.parse(body);

        assertHotelOperatorAccess(session, payload.hotelId);

        if (session.role !== 'MANAGER' && !payload.pinCode) {
            return new NextResponse('Введите код менеджера для открытия смены', { status: 400 });
        }

        let managerId = session.id;
        if (payload.pinCode) {
            const assignments = await prisma.hotelAssignment.findMany({
                where: {
                    hotelId: payload.hotelId,
                    isActive: true,
                    role: UserRole.MANAGER,
                    user: { role: UserRole.MANAGER }
                },
                include: { user: true }
            });
            const assignment = assignments.find((candidate) => verifyPin(payload.pinCode as string, candidate));

            if (!assignment) {
                return new NextResponse('Неверный код менеджера', { status: 401 });
            }

            await upgradeLegacyPin(payload.pinCode, assignment);

            managerId = assignment.userId;
        }

        const shift = await prisma.$transaction(async (tx) => {
            const lockedHotel = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
                SELECT "id"
                FROM "Hotel"
                WHERE "id" = ${payload.hotelId}
                FOR UPDATE
            `);

            if (lockedHotel.length !== 1) {
                throw new SessionError('Объект не найден', 404);
            }

            const activeShift = await tx.shift.findFirst({
                where: { hotelId: payload.hotelId, status: ShiftStatus.OPEN },
                select: { id: true }
            });
            if (activeShift) {
                throw new SessionError('На этой точке уже есть активная смена. Завершите её перед открытием новой.', 409);
            }

            const nextNumberResult = await tx.shift.aggregate({
                where: { hotelId: payload.hotelId },
                _max: { number: true }
            });

            const nextNumber = (nextNumberResult._max.number ?? 0) + 1;

            return tx.shift.create({
                data: {
                    hotelId: payload.hotelId,
                    managerId,
                    openingCash: payload.openingCash,
                    openingCashUsd: payload.openingCashUsd ?? 0,
                    openingNote: payload.note,
                    number: nextNumber
                }
            });
        });

        return NextResponse.json(shift, { status: 201 });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return new NextResponse(error.message, { status: 400 });
        }
        if ((error as { code?: string } | null)?.code === 'P2002') {
            return new NextResponse('Не удалось открыть смену, попробуйте ещё раз', { status: 409 });
        }
        return handleApiError(error, 'Failed to open shift');
    }
}

export async function GET(request: NextRequest) {
    try {
        const session = await getSessionUser(request);
        assertOperationalRole(session);
        const hotelId = request.nextUrl.searchParams.get('hotelId');

        if (hotelId) {
            assertHotelOperatorAccess(session, hotelId);
        }

        const shifts = await prisma.shift.findMany({
            where: {
                hotelId: hotelId ?? undefined,
                managerId: session.role === 'MANAGER' ? session.id : undefined,
                ...(session.role === 'MANAGER' ? { status: ShiftStatus.OPEN } : {})
            },
            orderBy: { openedAt: 'desc' },
            take: 20,
            include: { hotel: true, manager: true }
        });

        return NextResponse.json(shifts);
    } catch (error) {
        return handleApiError(error, 'Failed to load shifts');
    }
}
