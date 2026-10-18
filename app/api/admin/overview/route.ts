import { NextRequest, NextResponse } from "next/server";
import { LedgerEntryType, PaymentMethod, Prisma, RoomStatus, ShiftStatus, UserRole } from "@prisma/client";

import { prisma } from "@/lib/db";
import { getCountryConfig } from "@/lib/country";
import { assertAdmin } from "@/lib/permissions";
import { getSessionUser } from "@/lib/server/session";
import { parseDateOnly, parseInputValue } from "@/lib/timezone";
import { handleApiError } from "@/lib/server/errors";
import { getCountryFromRequest } from "@/lib/server/request-country";

export const dynamic = "force-dynamic";

const DEFAULT_OVERVIEW_RANGE_DAYS = 31;
const MAX_OVERVIEW_RANGE_DAYS = 370;

const getTodayParts = (timeZone: string) => {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(new Date());

    const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";

    return {
        year: Number(pick("year")),
        month: Number(pick("month")),
        day: Number(pick("day")),
    };
};

const getDaysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

const shiftMonth = (year: number, month: number, delta: number) => {
    const shifted = new Date(Date.UTC(year, month - 1 + delta, 1));
    return {
        year: shifted.getUTCFullYear(),
        month: shifted.getUTCMonth() + 1,
    };
};

const toDateKey = ({ year, month, day }: { year: number; month: number; day: number }) => (
    `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
);

const toDateKeyInTimeZone = (date: Date, timeZone: string) => {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(date);
    const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
    return `${pick("year")}-${pick("month")}-${pick("day")}`;
};

const toUtcDate = ({ year, month, day }: { year: number; month: number; day: number }) => (
    new Date(Date.UTC(year, month - 1, day))
);

const countInclusiveDays = (
    start: { year: number; month: number; day: number },
    end: { year: number; month: number; day: number },
) => {
    const diff = toUtcDate(end).getTime() - toUtcDate(start).getTime();
    return Math.floor(diff / 86_400_000) + 1;
};

const cycleRangeFormatter = new Intl.DateTimeFormat("ru-RU", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
});

const formatCycleRange = (
    start: { year: number; month: number; day: number },
    end: { year: number; month: number; day: number },
) => `${cycleRangeFormatter.format(toUtcDate(start))} - ${cycleRangeFormatter.format(toUtcDate(end))}`;

const getFinancialCycleWindow = (timeZone: string, cycleStartDay: number) => {
    const today = getTodayParts(timeZone);
    const normalizedCycleStartDay = Math.min(Math.max(cycleStartDay || 1, 1), 31);
    const currentMonthStartDay = Math.min(normalizedCycleStartDay, getDaysInMonth(today.year, today.month));
    const startMonth = today.day >= currentMonthStartDay
        ? { year: today.year, month: today.month }
        : shiftMonth(today.year, today.month, -1);
    const nextMonth = shiftMonth(startMonth.year, startMonth.month, 1);
    const start = {
        year: startMonth.year,
        month: startMonth.month,
        day: Math.min(normalizedCycleStartDay, getDaysInMonth(startMonth.year, startMonth.month)),
    };
    const nextStart = {
        year: nextMonth.year,
        month: nextMonth.month,
        day: Math.min(normalizedCycleStartDay, getDaysInMonth(nextMonth.year, nextMonth.month)),
    };
    const endDate = new Date(toUtcDate(nextStart).getTime() - 86_400_000);
    const end = {
        year: endDate.getUTCFullYear(),
        month: endDate.getUTCMonth() + 1,
        day: endDate.getUTCDate(),
    };
    const totalDays = countInclusiveDays(start, end);
    const elapsedDays = countInclusiveDays(start, today);

    return {
        start,
        end,
        label: formatCycleRange(start, end),
        cycleStartDay: normalizedCycleStartDay,
        totalDays,
        elapsedDays,
        remainingDays: Math.max(totalDays - elapsedDays, 0),
    };
};

const clampPositive = (value: number) => Math.max(value, 0);

const scorePart = (value: number, max: number) => (max > 0 ? clampPositive(value) / max : 0);

const EXPENSE_PAGE_SIZE = 50;
const EXPENSE_PAGE_SIZE_MAX = 100;
const expenseEntryTypes = [
    LedgerEntryType.CASH_OUT,
    LedgerEntryType.MANAGER_PAYOUT,
    LedgerEntryType.ADJUSTMENT,
] as const;

const collectionSqlPredicate = Prisma.sql`
    "entry"."entryType"::text = 'CASH_OUT'
    AND (
        COALESCE("category"."name", '') ILIKE '%инкассац%'
        OR COALESCE("category"."name", '') ILIKE '%инкасац%'
        OR COALESCE("category"."name", '') ILIKE '%inkass%'
        OR COALESCE("category"."name", '') ILIKE '%incass%'
        OR COALESCE("category"."name", '') ILIKE '%collection%'
        OR COALESCE("entry"."note", '') ILIKE '%инкассац%'
        OR COALESCE("entry"."note", '') ILIKE '%инкасац%'
        OR COALESCE("entry"."note", '') ILIKE '%inkass%'
        OR COALESCE("entry"."note", '') ILIKE '%incass%'
        OR COALESCE("entry"."note", '') ILIKE '%collection%'
    )
`;

type RankingLedgerAggregate = {
    hotelId: string;
    hotelName: string;
    currency: string;
    managerId: string | null;
    managerName: string | null;
    shiftId: string | null;
    shiftNumber: number | null;
    shiftOpenedAt: Date | null;
    shiftStatus: ShiftStatus | null;
    entryType: LedgerEntryType;
    method: PaymentMethod;
    isCollection: boolean;
    amount: bigint;
};

type LedgerAggregate = {
    entryType: LedgerEntryType;
    method: PaymentMethod;
    isCollection: boolean;
    amount: bigint;
};

type RankingStayAggregate = {
    hotelId: string;
    hotelName: string;
    currency: string;
    managerId: string | null;
    managerName: string | null;
    shiftId: string | null;
    stays: bigint;
    roomNights: bigint;
};

type RankingShiftAggregate = {
    hotelId: string;
    hotelName: string;
    managerId: string;
    managerName: string;
    shiftId: string | null;
    shiftNumber: number | null;
    shiftOpenedAt: Date | null;
    shiftStatus: ShiftStatus | null;
    shifts: bigint;
};

type DailyLedgerAggregate = {
    date: string;
    entryType: LedgerEntryType;
    isCollection: boolean;
    amount: bigint;
};
const expenseEntrySelect = {
    id: true,
    hotelId: true,
    amount: true,
    method: true,
    note: true,
    recordedAt: true,
    entryType: true,
    expenseCategory: {
        select: {
            name: true,
        },
    },
    hotel: {
        select: {
            name: true,
            currency: true,
            timezone: true,
        },
    },
    manager: {
        select: {
            displayName: true,
        },
    },
} satisfies Prisma.CashEntrySelect;

type ExpenseEntryRecord = Prisma.CashEntryGetPayload<{ select: typeof expenseEntrySelect }>;

const serializeExpenseEntry = (entry: ExpenseEntryRecord) => ({
    id: entry.id,
    hotelId: entry.hotelId,
    hotelName: entry.hotel.name,
    amount: entry.amount,
    method: entry.method,
    note: entry.note,
    categoryName: entry.expenseCategory?.name ?? null,
    recordedAt: entry.recordedAt,
    entryType: entry.entryType,
    managerName: entry.manager?.displayName ?? null,
    currency: entry.hotel.currency,
    timezone: entry.hotel.timezone,
});

const parseBoundedInteger = (value: string | null, fallback: number, max: number) => {
    if (value == null || value.trim() === "") return fallback;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0) return fallback;
    return Math.min(parsed, max);
};

export async function GET(request: NextRequest) {
    try {
        const session = await getSessionUser(request);
        assertAdmin(session);
        const country = getCountryFromRequest(request);
        const countryConfig = getCountryConfig(country);

        const { searchParams } = new URL(request.url);

        const parseIds = (key: string) => {
            return searchParams
                .getAll(key)
                .flatMap((value) => value.split(","))
                .map((value) => value.trim())
                .filter(Boolean);
        };

        const hotelIds = parseIds("hotelId");
        const managerIds = parseIds("managerId");
        const shiftIds = parseIds("shiftId");

        const requestedStartDate = parseInputValue(searchParams.get("startAt"), countryConfig.timezone)
            ?? parseDateOnly(searchParams.get("startDate"), false, countryConfig.timezone);
        const requestedEndDate = parseInputValue(searchParams.get("endAt"), countryConfig.timezone)
            ?? parseDateOnly(searchParams.get("endDate"), true, countryConfig.timezone);
        const endDate = requestedEndDate ?? new Date();
        const startDate = requestedStartDate
            ?? new Date(endDate.getTime() - (DEFAULT_OVERVIEW_RANGE_DAYS - 1) * 86_400_000);

        if (endDate < startDate) {
            return new NextResponse("Дата окончания должна быть не раньше даты начала", { status: 400 });
        }
        if (endDate.getTime() - startDate.getTime() > MAX_OVERVIEW_RANGE_DAYS * 86_400_000) {
            return new NextResponse(`Период не может превышать ${MAX_OVERVIEW_RANGE_DAYS} дней`, { status: 400 });
        }

        const hotelFilter: Prisma.HotelWhereInput = {
            country,
            ...(hotelIds.length ? { id: { in: hotelIds } } : {}),
        };
        const roomHotelFilter: Prisma.RoomWhereInput = {
            ...(hotelIds.length ? { hotelId: { in: hotelIds } } : {}),
            hotel: { country },
        };

        const shiftScopeWhere: Prisma.ShiftWhereInput = {
            hotel: { country },
        };
        if (hotelIds.length) {
            shiftScopeWhere.hotelId = { in: hotelIds };
        }
        if (managerIds.length) {
            shiftScopeWhere.managerId = { in: managerIds };
        }
        if (shiftIds.length) {
            shiftScopeWhere.id = { in: shiftIds };
        }

        const ledgerWhere: Prisma.CashEntryWhereInput = {
            hotel: { country },
        };
        if (hotelIds.length) {
            ledgerWhere.hotelId = { in: hotelIds };
        }
        if (managerIds.length) {
            ledgerWhere.managerId = { in: managerIds };
        }
        if (shiftIds.length) {
            ledgerWhere.shiftId = { in: shiftIds };
        }
        ledgerWhere.recordedAt = { gte: startDate, lte: endDate };

        const expenseWhere: Prisma.CashEntryWhereInput = {
            ...ledgerWhere,
            entryType: { in: [...expenseEntryTypes] },
        };

        const ledgerHotelFilterSql = hotelIds.length
            ? Prisma.sql`AND "entry"."hotelId" IN (${Prisma.join(hotelIds)})`
            : Prisma.sql``;
        const ledgerManagerFilterSql = managerIds.length
            ? Prisma.sql`AND "entry"."managerId" IN (${Prisma.join(managerIds)})`
            : Prisma.sql``;
        const ledgerShiftFilterSql = shiftIds.length
            ? Prisma.sql`AND "entry"."shiftId" IN (${Prisma.join(shiftIds)})`
            : Prisma.sql``;
        const stayHotelFilterSql = hotelIds.length
            ? Prisma.sql`AND "stay"."hotelId" IN (${Prisma.join(hotelIds)})`
            : Prisma.sql``;
        const stayManagerFilterSql = managerIds.length
            ? Prisma.sql`AND "shift"."managerId" IN (${Prisma.join(managerIds)})`
            : Prisma.sql``;
        const stayShiftFilterSql = shiftIds.length
            ? Prisma.sql`AND "stay"."shiftId" IN (${Prisma.join(shiftIds)})`
            : Prisma.sql``;
        const shiftHotelFilterSql = hotelIds.length
            ? Prisma.sql`AND "shift"."hotelId" IN (${Prisma.join(hotelIds)})`
            : Prisma.sql``;
        const shiftManagerFilterSql = managerIds.length
            ? Prisma.sql`AND "shift"."managerId" IN (${Prisma.join(managerIds)})`
            : Prisma.sql``;
        const shiftIdFilterSql = shiftIds.length
            ? Prisma.sql`AND "shift"."id" IN (${Prisma.join(shiftIds)})`
            : Prisma.sql``;

        if (searchParams.get("view") === "expenses") {
            const offset = parseBoundedInteger(searchParams.get("expenseOffset"), 0, 1_000_000);
            const limit = Math.max(1, parseBoundedInteger(searchParams.get("expenseLimit"), EXPENSE_PAGE_SIZE, EXPENSE_PAGE_SIZE_MAX));
            const [entries, total] = await prisma.$transaction([
                prisma.cashEntry.findMany({
                    where: expenseWhere,
                    orderBy: [{ recordedAt: "desc" }, { id: "desc" }],
                    skip: offset,
                    take: limit,
                    select: expenseEntrySelect,
                }),
                prisma.cashEntry.count({ where: expenseWhere }),
            ]);
            const loadedThrough = offset + entries.length;

            return NextResponse.json({
                recentExpenses: entries.map(serializeExpenseEntry),
                recentExpensesMeta: {
                    total,
                    offset,
                    returned: entries.length,
                    limit,
                    hasMore: loadedThrough < total,
                    truncated: loadedThrough < total,
                },
            });
        }

        const [hotelCount, totalRooms, occupiedRooms, activeShifts, lastShift, ledgerGroups, targetHotels] = await prisma.$transaction([
            prisma.hotel.count({ where: hotelFilter }),
            prisma.room.count({ where: roomHotelFilter }),
            prisma.room.count({ where: { status: RoomStatus.OCCUPIED, ...roomHotelFilter } }),
            prisma.shift.count({ where: { status: ShiftStatus.OPEN, ...shiftScopeWhere } }),
            prisma.shift.findFirst({ where: { status: ShiftStatus.OPEN, ...shiftScopeWhere }, orderBy: { openedAt: "desc" }, select: { openedAt: true } }),
            prisma.$queryRaw<LedgerAggregate[]>(Prisma.sql`
                SELECT
                    "entry"."entryType"::text AS "entryType",
                    "entry"."method"::text AS "method",
                    (${collectionSqlPredicate}) AS "isCollection",
                    SUM("entry"."amount")::bigint AS "amount"
                FROM "CashEntry" AS "entry"
                INNER JOIN "Hotel" AS "hotel" ON "hotel"."id" = "entry"."hotelId"
                LEFT JOIN "ExpenseCategory" AS "category"
                    ON "category"."id" = "entry"."expense_category_id"
                WHERE "hotel"."country" = ${country}
                    AND "entry"."recordedAt" >= ${startDate}
                    AND "entry"."recordedAt" <= ${endDate}
                    ${ledgerHotelFilterSql}
                    ${ledgerManagerFilterSql}
                    ${ledgerShiftFilterSql}
                GROUP BY 1, 2, 3
                ORDER BY 1 ASC
            `),
            prisma.hotel.findMany({
                where: hotelFilter,
                select: {
                    id: true,
                    name: true,
                    currency: true,
                    timezone: true,
                    financialCycleStartDay: true,
                    plannedCostItems: { select: { name: true, monthlyAmount: true, kind: true } },
                    employees: {
                        where: { isActive: true },
                        select: { payType: true, payAmount: true },
                    },
                    _count: {
                        select: { rooms: true },
                    },
                },
            }),
        ]);

        const cycleSummaries = targetHotels.map((hotel) => {
            const timeZone = hotel.timezone || countryConfig.timezone;
            const window = getFinancialCycleWindow(timeZone, hotel.financialCycleStartDay ?? 1);
            const cycleStartAt = parseDateOnly(toDateKey(window.start), false, timeZone)!;
            const cycleEndAt = parseDateOnly(toDateKey(window.end), true, timeZone)!;
            const revenueStartAt = startDate && startDate > cycleStartAt ? startDate : cycleStartAt;
            const requestedEndAt = endDate ?? new Date();
            const revenueEndAt = requestedEndAt < cycleEndAt ? requestedEndAt : cycleEndAt;

            return {
                hotel,
                timeZone,
                window,
                revenueStartAt,
                revenueEndAt,
            };
        });

        const cycleRevenueResults = cycleSummaries.length
            ? await prisma.$transaction(
                cycleSummaries.map(({ hotel, revenueStartAt, revenueEndAt }) => prisma.cashEntry.aggregate({
                    where: {
                        hotelId: hotel.id,
                        entryType: LedgerEntryType.CASH_IN,
                        recordedAt: {
                            gte: revenueStartAt,
                            lte: revenueEndAt,
                        },
                        ...(managerIds.length ? { managerId: { in: managerIds } } : {}),
                        ...(shiftIds.length ? { shiftId: { in: shiftIds } } : {}),
                    },
                    _sum: { amount: true },
                }))
            )
            : [];

        const rankingRangeEnd = endDate ?? new Date();
        const rankingRangeStart = startDate ?? new Date(rankingRangeEnd.getTime() - 29 * 86_400_000);
        const rankingDayCount = Math.max(1, Math.ceil((rankingRangeEnd.getTime() - rankingRangeStart.getTime()) / 86_400_000));

        const rankingLedgerShiftColumns = shiftIds.length
            ? Prisma.sql`
                "entry"."shiftId" AS "shiftId",
                "shift"."number" AS "shiftNumber",
                "shift"."openedAt" AS "shiftOpenedAt",
                "shift"."status"::text AS "shiftStatus",
            `
            : Prisma.sql`
                NULL::text AS "shiftId",
                NULL::integer AS "shiftNumber",
                NULL::timestamp AS "shiftOpenedAt",
                NULL::text AS "shiftStatus",
            `;
        const rankingStayShiftColumn = shiftIds.length
            ? Prisma.sql`"stay"."shiftId" AS "shiftId",`
            : Prisma.sql`NULL::text AS "shiftId",`;
        const rankingShiftColumns = shiftIds.length
            ? Prisma.sql`
                "shift"."id" AS "shiftId",
                "shift"."number" AS "shiftNumber",
                "shift"."openedAt" AS "shiftOpenedAt",
                "shift"."status"::text AS "shiftStatus",
            `
            : Prisma.sql`
                NULL::text AS "shiftId",
                NULL::integer AS "shiftNumber",
                NULL::timestamp AS "shiftOpenedAt",
                NULL::text AS "shiftStatus",
            `;

        const [
            recentExpenses,
            recentExpensesTotal,
            rankingLedgerEntries,
            rankingStays,
            rankingShifts,
            dailyEntries,
        ] = await prisma.$transaction([
            prisma.cashEntry.findMany({
                where: expenseWhere,
                orderBy: [{ recordedAt: "desc" }, { id: "desc" }],
                take: EXPENSE_PAGE_SIZE,
                select: expenseEntrySelect,
            }),
            prisma.cashEntry.count({ where: expenseWhere }),
            prisma.$queryRaw<RankingLedgerAggregate[]>(Prisma.sql`
                SELECT
                    "entry"."hotelId" AS "hotelId",
                    "hotel"."name" AS "hotelName",
                    "hotel"."currency" AS "currency",
                    "entry"."managerId" AS "managerId",
                    "manager"."displayName" AS "managerName",
                    ${rankingLedgerShiftColumns}
                    "entry"."entryType"::text AS "entryType",
                    "entry"."method"::text AS "method",
                    (${collectionSqlPredicate}) AS "isCollection",
                    SUM("entry"."amount")::bigint AS "amount"
                FROM "CashEntry" AS "entry"
                INNER JOIN "Hotel" AS "hotel" ON "hotel"."id" = "entry"."hotelId"
                LEFT JOIN "User" AS "manager" ON "manager"."id" = "entry"."managerId"
                LEFT JOIN "Shift" AS "shift" ON "shift"."id" = "entry"."shiftId"
                LEFT JOIN "ExpenseCategory" AS "category"
                    ON "category"."id" = "entry"."expense_category_id"
                WHERE "hotel"."country" = ${country}
                    AND "entry"."recordedAt" >= ${rankingRangeStart}
                    AND "entry"."recordedAt" <= ${rankingRangeEnd}
                    ${ledgerHotelFilterSql}
                    ${ledgerManagerFilterSql}
                    ${ledgerShiftFilterSql}
                GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12
            `),
            prisma.$queryRaw<RankingStayAggregate[]>(Prisma.sql`
                SELECT
                    "stay"."hotelId" AS "hotelId",
                    "hotel"."name" AS "hotelName",
                    "hotel"."currency" AS "currency",
                    "shift"."managerId" AS "managerId",
                    "manager"."displayName" AS "managerName",
                    ${rankingStayShiftColumn}
                    COUNT(*)::bigint AS "stays",
                    COALESCE(SUM(
                        CASE
                            WHEN LEAST("stay"."scheduledCheckOut", ${rankingRangeEnd})
                                <= GREATEST("stay"."scheduledCheckIn", ${rankingRangeStart})
                                THEN 0
                            ELSE GREATEST(
                                1,
                                CEIL(
                                    EXTRACT(EPOCH FROM (
                                        LEAST("stay"."scheduledCheckOut", ${rankingRangeEnd})
                                        - GREATEST("stay"."scheduledCheckIn", ${rankingRangeStart})
                                    )) / 86400.0
                                )
                            )
                        END
                    ), 0)::bigint AS "roomNights"
                FROM "RoomStay" AS "stay"
                INNER JOIN "Hotel" AS "hotel" ON "hotel"."id" = "stay"."hotelId"
                LEFT JOIN "Shift" AS "shift" ON "shift"."id" = "stay"."shiftId"
                LEFT JOIN "User" AS "manager" ON "manager"."id" = "shift"."managerId"
                WHERE "hotel"."country" = ${country}
                    AND "stay"."status" IN ('CHECKED_IN'::"StayStatus", 'CHECKED_OUT'::"StayStatus")
                    AND "stay"."scheduledCheckOut" > ${rankingRangeStart}
                    AND "stay"."scheduledCheckIn" < ${rankingRangeEnd}
                    ${stayHotelFilterSql}
                    ${stayManagerFilterSql}
                    ${stayShiftFilterSql}
                GROUP BY 1, 2, 3, 4, 5, 6
            `),
            prisma.$queryRaw<RankingShiftAggregate[]>(Prisma.sql`
                SELECT
                    "shift"."hotelId" AS "hotelId",
                    "hotel"."name" AS "hotelName",
                    "shift"."managerId" AS "managerId",
                    "manager"."displayName" AS "managerName",
                    ${rankingShiftColumns}
                    COUNT(*)::bigint AS "shifts"
                FROM "Shift" AS "shift"
                INNER JOIN "Hotel" AS "hotel" ON "hotel"."id" = "shift"."hotelId"
                INNER JOIN "User" AS "manager" ON "manager"."id" = "shift"."managerId"
                WHERE "hotel"."country" = ${country}
                    AND "shift"."openedAt" >= ${rankingRangeStart}
                    AND "shift"."openedAt" <= ${rankingRangeEnd}
                    ${shiftHotelFilterSql}
                    ${shiftManagerFilterSql}
                    ${shiftIdFilterSql}
                GROUP BY 1, 2, 3, 4, 5, 6, 7, 8
            `),
            prisma.$queryRaw<DailyLedgerAggregate[]>(Prisma.sql`
                SELECT
                    TO_CHAR(
                        (("entry"."recordedAt" AT TIME ZONE 'UTC') AT TIME ZONE ${countryConfig.timezone})::date,
                        'YYYY-MM-DD'
                    ) AS "date",
                    "entry"."entryType"::text AS "entryType",
                    (${collectionSqlPredicate}) AS "isCollection",
                    SUM("entry"."amount")::bigint AS "amount"
                FROM "CashEntry" AS "entry"
                INNER JOIN "Hotel" AS "hotel" ON "hotel"."id" = "entry"."hotelId"
                LEFT JOIN "ExpenseCategory" AS "category"
                    ON "category"."id" = "entry"."expense_category_id"
                WHERE "hotel"."country" = ${country}
                    AND "entry"."recordedAt" >= ${startDate}
                    AND "entry"."recordedAt" <= ${endDate}
                    ${ledgerHotelFilterSql}
                    ${ledgerManagerFilterSql}
                    ${ledgerShiftFilterSql}
                GROUP BY 1, 2, 3
                ORDER BY 1 ASC
            `),
        ]);

        /*
         * Ranking score:
         * hotels: revenue 35%, net 25%, revenue/room 20%, occupied room-nights 15%, expense control 5%.
         * managers: revenue 35%, net 25%, revenue/shift 20%, average stay activity 10%, expense control 10%.
         */
        const hotelRankBuckets = new Map<string, {
            id: string;
            name: string;
            currency: string;
            rooms: number;
            revenue: number;
            expenses: number;
            payouts: number;
            collections: number;
            adjustments: number;
            stays: number;
            roomNights: number;
            shifts: number;
        }>();
        const managerRankBuckets = new Map<string, {
            id: string;
            name: string;
            revenue: number;
            expenses: number;
            payouts: number;
            collections: number;
            adjustments: number;
            stays: number;
            roomNights: number;
            shifts: number;
            hotels: Set<string>;
        }>();
        const managerHotelRankBuckets = new Map<string, {
            id: string;
            hotelId: string;
            hotelName: string;
            managerId: string;
            managerName: string;
            revenue: number;
            expenses: number;
            payouts: number;
            collections: number;
            adjustments: number;
            stays: number;
            roomNights: number;
            shifts: number;
        }>();

        const ensureHotelBucket = (hotel: { id: string; name: string; currency?: string | null }) => {
            const existing = hotelRankBuckets.get(hotel.id);
            if (existing) {
                return existing;
            }
            const targetHotel = targetHotels.find((item) => item.id === hotel.id);
            const created = {
                id: hotel.id,
                name: hotel.name,
                currency: hotel.currency ?? countryConfig.currency,
                rooms: targetHotel?._count.rooms ?? 0,
                revenue: 0,
                expenses: 0,
                payouts: 0,
                collections: 0,
                adjustments: 0,
                stays: 0,
                roomNights: 0,
                shifts: 0,
            };
            hotelRankBuckets.set(hotel.id, created);
            return created;
        };

        const ensureManagerBucket = (manager: { id: string; displayName: string }) => {
            const existing = managerRankBuckets.get(manager.id);
            if (existing) {
                return existing;
            }
            const created = {
                id: manager.id,
                name: manager.displayName,
                revenue: 0,
                expenses: 0,
                payouts: 0,
                collections: 0,
                adjustments: 0,
                stays: 0,
                roomNights: 0,
                shifts: 0,
                hotels: new Set<string>(),
            };
            managerRankBuckets.set(manager.id, created);
            return created;
        };

        const ensureManagerHotelBucket = (
            hotel: { id: string; name: string },
            manager: { id: string; displayName: string }
        ) => {
            const key = `${hotel.id}:${manager.id}`;
            const existing = managerHotelRankBuckets.get(key);
            if (existing) {
                return existing;
            }
            const created = {
                id: key,
                hotelId: hotel.id,
                hotelName: hotel.name,
                managerId: manager.id,
                managerName: manager.displayName,
                revenue: 0,
                expenses: 0,
                payouts: 0,
                collections: 0,
                adjustments: 0,
                stays: 0,
                roomNights: 0,
                shifts: 0,
            };
            managerHotelRankBuckets.set(key, created);
            return created;
        };

        const applyRankingAmount = (
            bucket: { revenue: number; expenses: number; payouts: number; collections: number; adjustments: number },
            entry: Pick<RankingLedgerAggregate, "entryType" | "isCollection">,
            amount: number,
        ) => {
            if (entry.entryType === LedgerEntryType.CASH_IN) {
                bucket.revenue += amount;
            } else if (entry.isCollection) {
                bucket.collections += amount;
            } else if (entry.entryType === LedgerEntryType.CASH_OUT) {
                bucket.expenses += amount;
            } else if (entry.entryType === LedgerEntryType.MANAGER_PAYOUT) {
                bucket.payouts += amount;
            } else if (entry.entryType === LedgerEntryType.ADJUSTMENT) {
                bucket.adjustments += amount;
            }
        };

        for (const hotel of targetHotels) {
            ensureHotelBucket({ id: hotel.id, name: hotel.name, currency: hotel.currency });
        }

        for (const entry of rankingLedgerEntries) {
            const hotel = { id: entry.hotelId, name: entry.hotelName, currency: entry.currency };
            const manager = entry.managerId && entry.managerName !== null
                ? { id: entry.managerId, displayName: entry.managerName }
                : null;
            const amount = Number(entry.amount);
            const hotelBucket = ensureHotelBucket(hotel);
            const managerBucket = manager ? ensureManagerBucket(manager) : null;
            const managerHotelBucket = manager ? ensureManagerHotelBucket(hotel, manager) : null;
            if (managerBucket) {
                managerBucket.hotels.add(entry.hotelName);
            }

            applyRankingAmount(hotelBucket, entry, amount);
            if (managerBucket) {
                applyRankingAmount(managerBucket, entry, amount);
            }
            if (managerHotelBucket) {
                applyRankingAmount(managerHotelBucket, entry, amount);
            }
        }

        for (const stay of rankingStays) {
            const hotel = { id: stay.hotelId, name: stay.hotelName, currency: stay.currency };
            const stayCount = Number(stay.stays);
            const nights = Number(stay.roomNights);
            const hotelBucket = ensureHotelBucket(hotel);
            hotelBucket.stays += stayCount;
            hotelBucket.roomNights += nights;

            if (stay.managerId && stay.managerName !== null) {
                const manager = { id: stay.managerId, displayName: stay.managerName };
                const managerBucket = ensureManagerBucket(manager);
                const managerHotelBucket = ensureManagerHotelBucket(hotel, manager);
                managerBucket.hotels.add(stay.hotelName);
                managerBucket.stays += stayCount;
                managerBucket.roomNights += nights;
                managerHotelBucket.stays += stayCount;
                managerHotelBucket.roomNights += nights;
            }
        }

        for (const shift of rankingShifts) {
            const shiftCount = Number(shift.shifts);
            const hotelBucket = hotelRankBuckets.get(shift.hotelId);
            if (hotelBucket) {
                hotelBucket.shifts += shiftCount;
            }
            const hotel = { id: shift.hotelId, name: shift.hotelName };
            const manager = { id: shift.managerId, displayName: shift.managerName };
            const managerBucket = ensureManagerBucket(manager);
            const managerHotelBucket = ensureManagerHotelBucket(hotel, manager);
            managerBucket.hotels.add(shift.hotelName);
            managerBucket.shifts += shiftCount;
            managerHotelBucket.shifts += shiftCount;
        }

        const rankingManagerIds = Array.from(managerRankBuckets.keys());
        const activeRankingAssignments = rankingManagerIds.length
            ? await prisma.hotelAssignment.findMany({
                where: {
                    userId: { in: rankingManagerIds },
                    isActive: true,
                    role: UserRole.MANAGER,
                    user: { role: UserRole.MANAGER },
                    hotel: { country },
                },
                select: { userId: true, hotelId: true },
            })
            : [];
        const activeRankingManagerIds = new Set(activeRankingAssignments.map((assignment) => assignment.userId));
        const activeRankingManagerHotelKeys = new Set(
            activeRankingAssignments.map((assignment) => `${assignment.hotelId}:${assignment.userId}`)
        );

        const hotelBuckets = Array.from(hotelRankBuckets.values()).map((item) => {
            const net = item.revenue - item.expenses - item.payouts + item.adjustments;
            const expenseTotal = item.expenses + item.payouts;
            const possibleRoomNights = item.rooms * rankingDayCount;
            return {
                ...item,
                net,
                expenseTotal,
                revenuePerRoom: item.rooms > 0 ? Math.round(item.revenue / item.rooms) : item.revenue,
                averageStayRevenue: item.stays > 0 ? Math.round(item.revenue / item.stays) : 0,
                occupancyRate: possibleRoomNights > 0 ? Math.min(item.roomNights / possibleRoomNights, 1) : 0,
                expenseRatio: item.revenue > 0 ? expenseTotal / item.revenue : 0,
            };
        });
        const managerBuckets = Array.from(managerRankBuckets.values()).map((item) => {
            const net = item.revenue - item.expenses - item.payouts + item.adjustments;
            const expenseTotal = item.expenses + item.payouts;
            return {
                ...item,
                net,
                expenseTotal,
                revenuePerShift: item.shifts > 0 ? Math.round(item.revenue / item.shifts) : item.revenue,
                averageStayRevenue: item.stays > 0 ? Math.round(item.revenue / item.stays) : 0,
                expenseRatio: item.revenue > 0 ? expenseTotal / item.revenue : 0,
            };
        });

        const hotelMax = {
            revenue: Math.max(...hotelBuckets.map((item) => item.revenue), 0),
            net: Math.max(...hotelBuckets.map((item) => clampPositive(item.net)), 0),
            revenuePerRoom: Math.max(...hotelBuckets.map((item) => item.revenuePerRoom), 0),
        };
        const managerMax = {
            revenue: Math.max(...managerBuckets.map((item) => item.revenue), 0),
            net: Math.max(...managerBuckets.map((item) => clampPositive(item.net)), 0),
            revenuePerShift: Math.max(...managerBuckets.map((item) => item.revenuePerShift), 0),
            averageStayRevenue: Math.max(...managerBuckets.map((item) => item.averageStayRevenue), 0),
        };

        const hotelLeaders = hotelBuckets
            .map((item) => {
                const expenseControl = item.revenue > 0 ? Math.max(0, 1 - item.expenseRatio) : 0;
                const score = Math.round(
                    scorePart(item.revenue, hotelMax.revenue) * 35 +
                    scorePart(item.net, hotelMax.net) * 25 +
                    scorePart(item.revenuePerRoom, hotelMax.revenuePerRoom) * 20 +
                    item.occupancyRate * 15 +
                    expenseControl * 5
                );

                return {
                    id: item.id,
                    name: item.name,
                    currency: item.currency,
                    score,
                    revenue: item.revenue,
                    net: item.net,
                    expenses: item.expenseTotal,
                    rooms: item.rooms,
                    shifts: item.shifts,
                    stays: item.stays,
                    roomNights: item.roomNights,
                    revenuePerRoom: item.revenuePerRoom,
                    averageStayRevenue: item.averageStayRevenue,
                    occupancyRate: item.occupancyRate,
                    expenseRatio: item.expenseRatio,
                };
            })
            .sort((first, second) => second.score - first.score || second.revenue - first.revenue)
            .slice(0, 8);

        const managerLeaders = managerBuckets
            .map((item) => {
                const expenseControl = item.revenue > 0 ? Math.max(0, 1 - item.expenseRatio) : 0;
                const score = Math.round(
                    scorePart(item.revenue, managerMax.revenue) * 35 +
                    scorePart(item.net, managerMax.net) * 25 +
                    scorePart(item.revenuePerShift, managerMax.revenuePerShift) * 20 +
                    scorePart(item.averageStayRevenue, managerMax.averageStayRevenue) * 10 +
                    expenseControl * 10
                );

                return {
                    id: item.id,
                    name: item.name,
                    score,
                    revenue: item.revenue,
                    net: item.net,
                    expenses: item.expenseTotal,
                    shifts: item.shifts,
                    stays: item.stays,
                    roomNights: item.roomNights,
                    revenuePerShift: item.revenuePerShift,
                    averageStayRevenue: item.averageStayRevenue,
                    expenseRatio: item.expenseRatio,
                    hotels: Array.from(item.hotels).slice(0, 4),
                    isActive: activeRankingManagerIds.has(item.id),
                };
            })
            .sort((first, second) => second.score - first.score || second.revenue - first.revenue)
            .slice(0, 8);

        const managerHotelBuckets = Array.from(managerHotelRankBuckets.values()).map((item) => {
            const net = item.revenue - item.expenses - item.payouts + item.adjustments;
            const expenseTotal = item.expenses + item.payouts;
            return {
                ...item,
                net,
                expenseTotal,
                revenuePerShift: item.shifts > 0 ? Math.round(item.revenue / item.shifts) : item.revenue,
                averageStayRevenue: item.stays > 0 ? Math.round(item.revenue / item.stays) : 0,
                expenseRatio: item.revenue > 0 ? expenseTotal / item.revenue : 0,
            };
        });
        const managerHotelGroups = Array.from(
            managerHotelBuckets.reduce((groups, item) => {
                const list = groups.get(item.hotelId) ?? [];
                list.push(item);
                groups.set(item.hotelId, list);
                return groups;
            }, new Map<string, typeof managerHotelBuckets>())
        )
            .map(([hotelId, items]) => {
                const localMax = {
                    revenue: Math.max(...items.map((item) => item.revenue), 0),
                    net: Math.max(...items.map((item) => clampPositive(item.net)), 0),
                    revenuePerShift: Math.max(...items.map((item) => item.revenuePerShift), 0),
                    averageStayRevenue: Math.max(...items.map((item) => item.averageStayRevenue), 0),
                };
                const managers = items
                    .map((item) => {
                        const expenseControl = item.revenue > 0 ? Math.max(0, 1 - item.expenseRatio) : 0;
                        const score = Math.round(
                            scorePart(item.revenue, localMax.revenue) * 35 +
                            scorePart(item.net, localMax.net) * 25 +
                            scorePart(item.revenuePerShift, localMax.revenuePerShift) * 20 +
                            scorePart(item.averageStayRevenue, localMax.averageStayRevenue) * 10 +
                            expenseControl * 10
                        );

                        return {
                            id: item.managerId,
                            name: item.managerName,
                            score,
                            revenue: item.revenue,
                            net: item.net,
                            expenses: item.expenseTotal,
                            shifts: item.shifts,
                            stays: item.stays,
                            roomNights: item.roomNights,
                            revenuePerShift: item.revenuePerShift,
                            averageStayRevenue: item.averageStayRevenue,
                            expenseRatio: item.expenseRatio,
                            hotels: [item.hotelName],
                            isActive: activeRankingManagerHotelKeys.has(`${item.hotelId}:${item.managerId}`),
                        };
                    })
                    .sort((first, second) => second.score - first.score || second.revenue - first.revenue)
                    .slice(0, 4);

                return {
                    hotelId,
                    hotelName: items[0]?.hotelName ?? "Объект",
                    managers,
                };
            })
            .filter((group) => group.managers.length > 0)
            .sort((first, second) => {
                const firstScore = first.managers[0]?.score ?? 0;
                const secondScore = second.managers[0]?.score ?? 0;
                return secondScore - firstScore || first.hotelName.localeCompare(second.hotelName, "ru");
            });

        const createBreakdown = () => ({ total: 0, cash: 0, card: 0 });
        const ledgerTotals: Record<LedgerEntryType, { total: number; cash: number; card: number }> = {
            [LedgerEntryType.CASH_IN]: createBreakdown(),
            [LedgerEntryType.CASH_OUT]: createBreakdown(),
            [LedgerEntryType.MANAGER_PAYOUT]: createBreakdown(),
            [LedgerEntryType.ADJUSTMENT]: createBreakdown(),
        };
        const collectionTotals = createBreakdown();

        for (const group of ledgerGroups) {
            const amount = Number(group.amount);
            if (group.isCollection) {
                collectionTotals.total += amount;
                if (group.method === PaymentMethod.CASH) {
                    collectionTotals.cash += amount;
                } else if (group.method === PaymentMethod.CARD) {
                    collectionTotals.card += amount;
                }
                continue;
            }
            const bucket = ledgerTotals[group.entryType];
            bucket.total += amount;
            if (group.method === PaymentMethod.CASH) {
                bucket.cash += amount;
            } else if (group.method === PaymentMethod.CARD) {
                bucket.card += amount;
            }
        }

        const totals = {
            cashIn: ledgerTotals[LedgerEntryType.CASH_IN].total,
            cashInBreakdown: {
                cash: ledgerTotals[LedgerEntryType.CASH_IN].cash,
                card: ledgerTotals[LedgerEntryType.CASH_IN].card,
            },
            cashOut: ledgerTotals[LedgerEntryType.CASH_OUT].total,
            cashOutBreakdown: {
                cash: ledgerTotals[LedgerEntryType.CASH_OUT].cash,
                card: ledgerTotals[LedgerEntryType.CASH_OUT].card,
            },
            collections: collectionTotals.total,
            collectionsBreakdown: {
                cash: collectionTotals.cash,
                card: collectionTotals.card,
            },
            payouts: ledgerTotals[LedgerEntryType.MANAGER_PAYOUT].total,
            payoutsBreakdown: {
                cash: ledgerTotals[LedgerEntryType.MANAGER_PAYOUT].cash,
                card: ledgerTotals[LedgerEntryType.MANAGER_PAYOUT].card,
            },
            adjustments: ledgerTotals[LedgerEntryType.ADJUSTMENT].total,
            adjustmentsBreakdown: {
                cash: ledgerTotals[LedgerEntryType.ADJUSTMENT].cash,
                card: ledgerTotals[LedgerEntryType.ADJUSTMENT].card,
            },
        };

        const occupancyRate = totalRooms > 0 ? occupiedRooms / totalRooms : 0;
        const monthlyCostPlan = targetHotels.reduce(
            (totals, hotel) => {
                const employeePayroll = hotel.employees
                    .filter((employee) => employee.payType === 'MONTHLY')
                    .reduce((sum, employee) => sum + employee.payAmount, 0);
                totals.payroll += employeePayroll;
                totals.other += hotel.plannedCostItems
                    .filter((item) => employeePayroll === 0 || item.kind !== 'PAYROLL')
                    .reduce((sum, item) => sum + item.monthlyAmount, 0);
                return totals;
            },
            { payroll: 0, rent: 0, utilities: 0, supplies: 0, other: 0 }
        );
        const monthlyRequiredRevenue =
            monthlyCostPlan.payroll +
            monthlyCostPlan.rent +
            monthlyCostPlan.utilities +
            monthlyCostPlan.supplies +
            monthlyCostPlan.other;
        const cycleMetrics = cycleSummaries.map(({ hotel, window, revenueStartAt, revenueEndAt, timeZone }, index) => {
            const revenue = cycleRevenueResults[index]?._sum.amount ?? 0;
            const selectedElapsedDays = revenueEndAt >= revenueStartAt
                ? countInclusiveDays(
                    {
                        year: Number(toDateKeyInTimeZone(revenueStartAt, timeZone).slice(0, 4)),
                        month: Number(toDateKeyInTimeZone(revenueStartAt, timeZone).slice(5, 7)),
                        day: Number(toDateKeyInTimeZone(revenueStartAt, timeZone).slice(8, 10)),
                    },
                    {
                        year: Number(toDateKeyInTimeZone(revenueEndAt, timeZone).slice(0, 4)),
                        month: Number(toDateKeyInTimeZone(revenueEndAt, timeZone).slice(5, 7)),
                        day: Number(toDateKeyInTimeZone(revenueEndAt, timeZone).slice(8, 10)),
                    },
                )
                : 0;
            const employeePayroll = hotel.employees
                    .filter((employee) => employee.payType === 'MONTHLY')
                    .reduce((sum, employee) => sum + employee.payAmount, 0);
            const requiredRevenue =
                hotel.plannedCostItems
                    .filter((item) => employeePayroll === 0 || item.kind !== 'PAYROLL')
                    .reduce((sum, item) => sum + item.monthlyAmount, 0) +
                employeePayroll;
            const remainingRevenue = Math.max(requiredRevenue - revenue, 0);
            const selectedRemainingDays = Math.max(window.totalDays - selectedElapsedDays, 0);
            const currentAverage = selectedElapsedDays > 0 ? Math.round(revenue / selectedElapsedDays) : 0;
            const requiredAverage = remainingRevenue > 0 && selectedRemainingDays > 0
                ? Math.ceil(remainingRevenue / selectedRemainingDays)
                : 0;

            return {
                label: window.label,
                cycleStartDay: window.cycleStartDay,
                totalDays: window.totalDays,
                elapsedDays: selectedElapsedDays,
                remainingDays: selectedRemainingDays,
                revenue,
                currentAverage,
                requiredAverage,
                projectedRevenue: currentAverage * window.totalDays,
            };
        });
        const periodLabels = Array.from(new Set(cycleMetrics.map((item) => item.label)));
        const cycleDays = Array.from(new Set(cycleMetrics.map((item) => item.cycleStartDay)));
        const sharedTimeline = cycleMetrics.length > 0 && periodLabels.length === 1;
        const monthRevenue = cycleMetrics.reduce((sum, item) => sum + item.revenue, 0);
        const remainingToTarget = Math.max(monthlyRequiredRevenue - monthRevenue, 0);
        const coveredPct = monthlyRequiredRevenue > 0 ? Math.min(monthRevenue / monthlyRequiredRevenue, 1) : 0;
        const currentDailyAverage = cycleMetrics.reduce((sum, item) => sum + item.currentAverage, 0);
        const requiredDailyAverage = cycleMetrics.reduce((sum, item) => sum + item.requiredAverage, 0);
        const projectedRevenue = cycleMetrics.reduce((sum, item) => sum + item.projectedRevenue, 0);
        const projectedNetProfit = projectedRevenue - monthlyRequiredRevenue;
        const uncalculatedEmployeeCount = targetHotels.reduce(
            (sum, hotel) => sum + hotel.employees.filter((employee) => employee.payType !== 'MONTHLY').length,
            0
        );
        const elapsedDays = sharedTimeline ? cycleMetrics[0]?.elapsedDays ?? null : null;
        const totalDays = sharedTimeline ? cycleMetrics[0]?.totalDays ?? null : null;
        const remainingDays = sharedTimeline ? cycleMetrics[0]?.remainingDays ?? null : null;
        const periodLabel = cycleMetrics.length === 0
            ? "текущий расчетный период"
            : sharedTimeline
                ? periodLabels[0]
                : "текущие расчетные периоды по каждому объекту";

        /* ── Daily series for line chart ── */
        const dayMap = new Map<string, { cashIn: number; cashOut: number; collections: number }>();
        for (const row of dailyEntries) {
            const amount = Number(row.amount);
            const entry = dayMap.get(row.date) ?? { cashIn: 0, cashOut: 0, collections: 0 };
            if (row.entryType === LedgerEntryType.CASH_IN) {
                entry.cashIn += amount;
            } else if (row.isCollection) {
                entry.collections += amount;
            } else if (row.entryType === LedgerEntryType.CASH_OUT || row.entryType === LedgerEntryType.MANAGER_PAYOUT) {
                entry.cashOut += amount;
            }
            dayMap.set(row.date, entry);
        }

        // Preserve calendar continuity for charts: days without ledger entries
        // must remain visible instead of being skipped on the x-axis.
        if (startDate && endDate) {
            const startKey = toDateKeyInTimeZone(startDate, countryConfig.timezone);
            const endKey = toDateKeyInTimeZone(endDate, countryConfig.timezone);
            const cursor = new Date(`${startKey}T12:00:00.000Z`);
            const last = new Date(`${endKey}T12:00:00.000Z`);
            for (let guard = 0; cursor <= last && guard < 3_660; guard += 1) {
                const key = cursor.toISOString().slice(0, 10);
                if (!dayMap.has(key)) dayMap.set(key, { cashIn: 0, cashOut: 0, collections: 0 });
                cursor.setUTCDate(cursor.getUTCDate() + 1);
            }
        }

        const dailySeries = Array.from(dayMap.entries())
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([date, values]) => ({ date, ...values }));

        const shiftBreakdownMap = new Map<string, {
            id: string;
            number: number;
            openedAt: Date;
            status: ShiftStatus;
            hotelId: string;
            hotelName: string;
            managerName: string;
            cashIn: number;
            cashOut: number;
            collections: number;
            payouts: number;
            adjustments: number;
            stays: number;
        }>();

        if (shiftIds.length > 0) {
            for (const shift of rankingShifts) {
                if (!shift.shiftId || shift.shiftNumber == null || !shift.shiftOpenedAt || !shift.shiftStatus) continue;
                shiftBreakdownMap.set(shift.shiftId, {
                    id: shift.shiftId,
                    number: shift.shiftNumber,
                    openedAt: shift.shiftOpenedAt,
                    status: shift.shiftStatus,
                    hotelId: shift.hotelId,
                    hotelName: shift.hotelName,
                    managerName: shift.managerName,
                    cashIn: 0,
                    cashOut: 0,
                    collections: 0,
                    payouts: 0,
                    adjustments: 0,
                    stays: 0,
                });
            }
            for (const entry of rankingLedgerEntries) {
                if (!entry.shiftId || entry.shiftNumber == null || !entry.shiftOpenedAt || !entry.shiftStatus) continue;
                const bucket = shiftBreakdownMap.get(entry.shiftId) ?? {
                    id: entry.shiftId,
                    number: entry.shiftNumber,
                    openedAt: entry.shiftOpenedAt,
                    status: entry.shiftStatus,
                    hotelId: entry.hotelId,
                    hotelName: entry.hotelName,
                    managerName: entry.managerName ?? "Менеджер",
                    cashIn: 0,
                    cashOut: 0,
                    collections: 0,
                    payouts: 0,
                    adjustments: 0,
                    stays: 0,
                };
                const amount = Number(entry.amount);
                if (entry.entryType === LedgerEntryType.CASH_IN) bucket.cashIn += amount;
                else if (entry.isCollection) bucket.collections += amount;
                else if (entry.entryType === LedgerEntryType.CASH_OUT) bucket.cashOut += amount;
                else if (entry.entryType === LedgerEntryType.MANAGER_PAYOUT) bucket.payouts += amount;
                else if (entry.entryType === LedgerEntryType.ADJUSTMENT) bucket.adjustments += amount;
                shiftBreakdownMap.set(entry.shiftId, bucket);
            }
            for (const stay of rankingStays) {
                if (!stay.shiftId) continue;
                const bucket = shiftBreakdownMap.get(stay.shiftId);
                if (bucket) bucket.stays += Number(stay.stays);
            }
        }
        const shiftBreakdowns = Array.from(shiftBreakdownMap.values())
            .map((item) => ({ ...item, net: item.cashIn - item.cashOut - item.collections - item.payouts + item.adjustments }))
            .sort((a, b) => b.openedAt.getTime() - a.openedAt.getTime());

        return NextResponse.json({
            display: {
                country,
                timezone: countryConfig.timezone,
                currency: countryConfig.currency,
            },
            totals: {
                ...totals,
                netCash: totals.cashIn - totals.cashOut - totals.collections - totals.payouts + totals.adjustments,
            },
            occupancy: {
                hotels: hotelCount,
                rooms: totalRooms,
                occupiedRooms,
                rate: occupancyRate,
            },
            shifts: {
                active: activeShifts,
                lastOpenedAt: lastShift?.openedAt ?? null,
            },
            businessTarget: {
                hotelsInScope: targetHotels.length,
                periodLabel,
                cycleStartDay: cycleDays.length === 1 ? cycleDays[0] : null,
                mixedCycleDays: cycleDays.length > 1 || !sharedTimeline,
                costs: monthlyCostPlan,
                monthlyRequiredRevenue,
                monthRevenue,
                remainingToTarget,
                coveredPct,
                elapsedDays,
                totalDays,
                remainingDays,
                currentDailyAverage,
                requiredDailyAverage,
                projectedRevenue,
                projectedNetProfit,
                uncalculatedEmployeeCount,
                onTrack: monthlyRequiredRevenue > 0 ? projectedRevenue >= monthlyRequiredRevenue : false,
            },
            dailySeries,
            breakdowns: shiftIds.length > 0 ? { shifts: shiftBreakdowns } : undefined,
            rankings: {
                period: {
                    startAt: rankingRangeStart,
                    endAt: rankingRangeEnd,
                    days: rankingDayCount,
                },
                hotels: hotelLeaders,
                managers: managerLeaders,
                managersByHotel: managerHotelGroups,
            },
            recentExpenses: recentExpenses.map(serializeExpenseEntry),
            recentExpensesMeta: {
                total: recentExpensesTotal,
                offset: 0,
                returned: recentExpenses.length,
                limit: EXPENSE_PAGE_SIZE,
                hasMore: recentExpenses.length < recentExpensesTotal,
                truncated: recentExpenses.length < recentExpensesTotal,
            },
        });
    } catch (error) {
        return handleApiError(error, "Failed to load overview");
    }
}
