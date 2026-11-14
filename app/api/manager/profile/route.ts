import { NextRequest, NextResponse } from 'next/server';
import { LedgerEntryType, ShiftStatus } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/server/session';
import { assertHotelOperatorAccess } from '@/lib/permissions';
import { handleApiError } from '@/lib/server/errors';
import { calculateManagerPayout } from '@/lib/manager-payout';
import { calculateBonusFromTiers } from '@/lib/bonus';
import { hasConfiguredPin } from '@/lib/pin';
import { isStayIncomeNote } from '@/lib/ledger';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
    try {
        const session = await getSessionUser(request);
        const hotelId = request.nextUrl.searchParams.get('hotelId') ?? session.hotels[0]?.id;

        if (!hotelId) {
            return new NextResponse('Manager is not assigned to a hotel', { status: 400 });
        }

        assertHotelOperatorAccess(session, hotelId);

        const [assignment, shifts, bonusTiers] = await Promise.all([
            prisma.hotelAssignment.findFirst({
                where: { hotelId, userId: session.id, isActive: true },
                select: { shiftPayAmount: true, revenueSharePct: true, createdAt: true, pinCode: true, pinHash: true }
            }),
            prisma.shift.findMany({
                where: {
                    hotelId,
                    managerId: session.id,
                    ...(session.role === 'MANAGER' ? { status: ShiftStatus.OPEN } : {})
                },
                orderBy: { openedAt: 'desc' },
                take: 25
            }),
            prisma.bonusTier.findMany({
                where: { hotelId },
                orderBy: { threshold: 'asc' }
            })
        ]);

        const shiftIds = shifts.map((shift) => shift.id);
        const ledgerGroups = shiftIds.length
            ? await prisma.cashEntry.groupBy({
                by: ['shiftId', 'entryType'],
                where: { shiftId: { in: shiftIds } },
                _sum: { amount: true }
            })
            : [];

        const stayIncomeEntries = shiftIds.length
            ? await prisma.cashEntry.findMany({
                where: { shiftId: { in: shiftIds }, hotelId, entryType: LedgerEntryType.CASH_IN },
                select: { shiftId: true, amount: true, note: true }
            })
            : [];

        const stayHistory = shiftIds.length
            ? await prisma.roomStay.findMany({
                where: { shiftId: { in: shiftIds }, hotelId },
                orderBy: { scheduledCheckIn: 'desc' },
                select: {
                    id: true,
                    shiftId: true,
                    guestName: true,
                    guestPhone: true,
                    companyName: true,
                    status: true,
                    scheduledCheckIn: true,
                    scheduledCheckOut: true,
                    actualCheckIn: true,
                    actualCheckOut: true,
                    bookingSource: true,
                    bookingNumber: true,
                    totalAmount: true,
                    amountPaid: true,
                    cashPaid: true,
                    cardPaid: true,
                    onlinePaid: true,
                    tariffPending: true,
                    notes: true,
                    room: { select: { label: true, floor: true } }
                }
            })
            : [];

        const staysByShift = new Map<string, typeof stayHistory>();
        for (const stay of stayHistory) {
            if (!stay.shiftId) continue;
            const bucket = staysByShift.get(stay.shiftId) ?? [];
            bucket.push(stay);
            staysByShift.set(stay.shiftId, bucket);
        }

        const ledgerTotals = new Map<string, { cashIn: number; payouts: number }>();
        for (const shiftId of shiftIds) {
            ledgerTotals.set(shiftId, { cashIn: 0, payouts: 0 });
        }

        const stayRevenueMap = new Map<string, number>();
        for (const entry of stayIncomeEntries) {
            if (!entry.shiftId || !isStayIncomeNote(entry.note)) continue;
            stayRevenueMap.set(entry.shiftId, (stayRevenueMap.get(entry.shiftId) ?? 0) + entry.amount);
        }

        for (const group of ledgerGroups) {
            if (!group.shiftId) {
                continue;
            }
            const bucket = ledgerTotals.get(group.shiftId) ?? { cashIn: 0, payouts: 0 };
            if (group.entryType === LedgerEntryType.CASH_IN) {
                bucket.cashIn += group._sum?.amount ?? 0;
            }
            if (group.entryType === LedgerEntryType.MANAGER_PAYOUT) {
                bucket.payouts += group._sum?.amount ?? 0;
            }
            ledgerTotals.set(group.shiftId, bucket);
        }

        const shiftHistory = shifts.map((shift) => {
            const ledger = ledgerTotals.get(shift.id) ?? { cashIn: 0, payouts: 0 };
            const shiftBonus = calculateBonusFromTiers(stayRevenueMap.get(shift.id) ?? 0, bonusTiers);
            const payout = calculateManagerPayout({
                shiftPayAmount: assignment?.shiftPayAmount,
                revenueSharePct: assignment?.revenueSharePct,
                bonusAmount: shiftBonus?.computed ?? 0,
                cashIn: ledger.cashIn,
                payouts: ledger.payouts,
            });

            return {
                id: shift.id,
                number: shift.number,
                status: shift.status,
                openedAt: shift.openedAt,
                closedAt: shift.closedAt,
                openingCash: shift.openingCash,
                closingCash: shift.closingCash,
                handoverCash: shift.handoverCash,
                notes: {
                    opening: shift.openingNote,
                    closing: shift.closingNote,
                    handover: shift.handoverNote
                },
                payout: {
                    expected: payout.expected,
                    paid: payout.paid,
                    pending: payout.pending
                },
                stays: staysByShift.get(shift.id) ?? []
            };
        });

        return NextResponse.json({
            manager: {
                id: session.id,
                displayName: session.displayName,
            },
            assignment: assignment
                ? {
                    shiftPayAmount: assignment.shiftPayAmount,
                    revenueSharePct: assignment.revenueSharePct,
                    createdAt: assignment.createdAt,
                    hasPin: hasConfiguredPin(assignment)
                }
                : null,
            shifts: shiftHistory
        });
    } catch (error) {
        return handleApiError(error, 'Failed to load manager profile');
    }
}
