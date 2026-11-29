import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { LedgerEntryType, PaymentMethod, ShiftStatus, StayStatus } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/server/session';
import { assertAdmin } from '@/lib/permissions';
import { handleApiError, SessionError } from '@/lib/server/errors';
import { getCountryFromRequest } from '@/lib/server/request-country';
import { lockRoomsForStayMutation } from '@/lib/server/room-stay-lock';
import { lockShiftsForLedgerMutation } from '@/lib/server/shift-lock';
import { detectStayPaymentMethod, normalizeBookingSource, resolveBookingSource, sumStayPayments } from '@/lib/stays';
import { normalizeMealPlan } from '@/lib/meal-plan';
import { writeStayAuditLog } from '@/lib/server/stay-audit';

export const dynamic = 'force-dynamic';
const BOOKING_TURNOVER_MS = 30 * 60 * 1000;

const createStaySchema = z.object({
    roomId: z.string().cuid(),
    guestName: z.string().max(80).optional().nullable(),
    guestPhone: z.string().max(40).optional().nullable(),
    companyName: z.string().max(120).optional().nullable(),
    bookingSource: z.string().max(80).optional().nullable(),
    bookingNumber: z.string().max(80).optional().nullable(),
    scheduledCheckIn: z.string().datetime(),
    scheduledCheckOut: z.string().datetime(),
    shiftId: z.string().cuid().optional().nullable(),
    totalAmount: z.number().int().positive(),
    prepaymentAmount: z.number().int().min(0).optional(),
    prepaymentMethod: z.enum(['CASH', 'CARD', 'ONLINE']).optional().nullable(),
    mealPlan: z.array(z.enum(['BREAKFAST', 'LUNCH', 'DINNER'])).max(3).optional(),
    notes: z.string().max(500).optional().nullable()
});

const normalizeOptionalText = (value?: string | null) => {
    if (value == null) {
        return null;
    }
    const trimmed = value.trim();
    return trimmed.length ? trimmed : null;
};

export async function POST(request: NextRequest) {
    try {
        const body = await request.json();
        const session = await getSessionUser(request);
        assertAdmin(session);
        const country = getCountryFromRequest(request);

        const payload = createStaySchema.parse(body);
        const scheduledCheckIn = new Date(payload.scheduledCheckIn);
        const scheduledCheckOut = new Date(payload.scheduledCheckOut);

        if (Number.isNaN(scheduledCheckIn.getTime()) || Number.isNaN(scheduledCheckOut.getTime())) {
            return new NextResponse('Некорректные даты брони', { status: 400 });
        }

        if (scheduledCheckOut <= scheduledCheckIn) {
            return new NextResponse('Дата выезда должна быть позже даты заезда', { status: 400 });
        }

        if (scheduledCheckIn.getTime() < Date.now()) {
            return new NextResponse('Нельзя создать бронь задним числом', { status: 400 });
        }

        const room = await prisma.room.findFirst({
            where: {
                id: payload.roomId,
                isActive: true,
                hotel: { country }
            },
            include: { hotel: true }
        });

        if (!room) {
            return new NextResponse('Номер не найден', { status: 404 });
        }

        const normalizedBookingSource = normalizeBookingSource(payload.bookingSource);
        const resolvedBookingSource = normalizedBookingSource
            ? resolveBookingSource(normalizedBookingSource, room.hotel.extranetNames)
            : null;

        if (normalizedBookingSource && (!room.hotel.usesExtranets || !resolvedBookingSource)) {
            return new NextResponse('Выбранный экстранет не настроен для этой точки', { status: 400 });
        }

        const bookingNumber = normalizeOptionalText(payload.bookingNumber);
        if (resolvedBookingSource && !bookingNumber) {
            return new NextResponse('Укажите номер бронирования', { status: 400 });
        }

        const prepaymentAmount = payload.prepaymentAmount ?? 0;
        const prepaymentMethod = prepaymentAmount > 0 ? payload.prepaymentMethod : null;
        if (prepaymentAmount > 0 && !prepaymentMethod) {
            return new NextResponse('Укажите способ предоплаты', { status: 400 });
        }
        if (prepaymentAmount > payload.totalAmount) {
            return new NextResponse('Предоплата не может быть больше общей суммы тарифа', { status: 400 });
        }
        if (prepaymentMethod === 'ONLINE' && !room.hotel.allowOnlinePayments) {
            return new NextResponse('Оплата с сайта отключена для этого объекта', { status: 400 });
        }
        if ((payload.mealPlan?.length ?? 0) > 0 && !room.hotel.hasMealPlan) {
            return new NextResponse('Питание отключено для этого объекта', { status: 400 });
        }

        const prepaymentCash = prepaymentMethod === 'CASH' ? prepaymentAmount : 0;
        const prepaymentCard = prepaymentMethod === 'CARD' ? prepaymentAmount : 0;
        const prepaymentOnline = prepaymentMethod === 'ONLINE' ? prepaymentAmount : 0;
        const prepaymentTotal = sumStayPayments({
            cashPaid: prepaymentCash,
            cardPaid: prepaymentCard,
            onlinePaid: prepaymentOnline
        });
        const ledgerPrepaymentMethod = prepaymentMethod === 'CASH'
            ? PaymentMethod.CASH
            : prepaymentMethod === 'CARD'
                ? PaymentMethod.CARD
                : null;

        const requestedShift = payload.shiftId
            ? await prisma.shift.findFirst({
                where: {
                    id: payload.shiftId,
                    hotelId: room.hotelId,
                    status: ShiftStatus.OPEN,
                    hotel: { country }
                },
                select: { id: true, managerId: true }
            })
            : null;

        if (ledgerPrepaymentMethod && !requestedShift) {
            return new NextResponse('Для наличной или безналичной предоплаты нужна активная смена', { status: 400 });
        }

        const stay = await prisma.$transaction(async (tx) => {
            await lockRoomsForStayMutation(tx, [room.id]);

            const lockedRoom = await tx.room.findUnique({
                where: { id: room.id },
                select: { isActive: true },
            });
            if (!lockedRoom?.isActive) {
                throw new SessionError('Номер архивирован и недоступен для новых броней', 409);
            }

            const lockedPrepaymentShift = requestedShift
                ? (await lockShiftsForLedgerMutation(tx, [requestedShift.id], {
                    hotelId: room.hotelId,
                    actorId: session.id,
                    actorRole: session.role,
                    requireOpenShiftIds: [requestedShift.id],
                })).get(requestedShift.id)!
                : null;

            const conflictingStay = await tx.roomStay.findFirst({
                where: {
                    roomId: room.id,
                    status: { in: [StayStatus.SCHEDULED, StayStatus.CHECKED_IN] },
                    scheduledCheckIn: { lt: new Date(scheduledCheckOut.getTime() + BOOKING_TURNOVER_MS) },
                    scheduledCheckOut: { gt: new Date(scheduledCheckIn.getTime() - BOOKING_TURNOVER_MS) }
                },
                select: { id: true }
            });

            if (conflictingStay) {
                throw new SessionError('Между выездом и следующим заездом должно быть не менее 30 минут', 409);
            }

            const createdStay = await tx.roomStay.create({
                data: {
                    roomId: room.id,
                    hotelId: room.hotelId,
                    shiftId: requestedShift?.id ?? null,
                    guestName: normalizeOptionalText(payload.guestName),
                    guestPhone: normalizeOptionalText(payload.guestPhone),
                    companyName: normalizeOptionalText(payload.companyName),
                    bookingSource: resolvedBookingSource,
                    bookingNumber,
                    scheduledCheckIn,
                    scheduledCheckOut,
                    status: StayStatus.SCHEDULED,
                    mealPlan: normalizeMealPlan(payload.mealPlan),
                    notes: normalizeOptionalText(payload.notes),
                    amountPaid: prepaymentTotal,
                    totalAmount: payload.totalAmount,
                    paymentMethod: detectStayPaymentMethod({
                        cashPaid: prepaymentCash,
                        cardPaid: prepaymentCard,
                        onlinePaid: prepaymentOnline
                    }),
                    cashPaid: prepaymentCash,
                    cardPaid: prepaymentCard,
                    onlinePaid: prepaymentOnline
                }
            });

            await writeStayAuditLog(tx, {
                hotelId: room.hotelId,
                stayId: createdStay.id,
                actor: session,
                action: 'booking_created',
                details: {
                    guestName: createdStay.guestName,
                    room: room.label,
                    scheduledCheckIn: createdStay.scheduledCheckIn.toISOString(),
                    scheduledCheckOut: createdStay.scheduledCheckOut.toISOString(),
                    bookingSource: createdStay.bookingSource,
                    bookingNumber: createdStay.bookingNumber,
                },
            });

            if (ledgerPrepaymentMethod && requestedShift) {
                await tx.cashEntry.create({
                    data: {
                        hotelId: room.hotelId,
                        shiftId: requestedShift.id,
                        managerId: lockedPrepaymentShift!.managerId,
                        stayId: createdStay.id,
                        entryType: LedgerEntryType.CASH_IN,
                        method: ledgerPrepaymentMethod,
                        amount: prepaymentAmount,
                        note: `Предоплата №${room.label}`,
                        meta: {
                            source: 'room_stay',
                            kind: 'booking_prepayment',
                            stayId: createdStay.id,
                            roomId: room.id
                        }
                    }
                });
            }

            return createdStay;
        });

        return NextResponse.json(stay, { status: 201 });
    } catch (error) {
        return handleApiError(error, 'Failed to create stay booking');
    }
}
