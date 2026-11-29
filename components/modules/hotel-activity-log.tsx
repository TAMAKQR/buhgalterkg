'use client';

import Link from 'next/link';
import useSWR from 'swr';
import { useMemo, useState } from 'react';

type ActivityLog = {
    id: string;
    stayId: string | null;
    actorUserId: string | null;
    actorName: string;
    actorRole: string;
    action: string;
    details: unknown;
    createdAt: string;
    stay: { guestName: string | null; bookingNumber: string | null; room: { label: string } } | null;
};

const actionLabels: Record<string, string> = {
    booking_created: 'Создал бронь',
    guest_checked_in: 'Заселил гостя',
    guest_checked_out: 'Выселил гостя',
    booking_cancelled: 'Отменил бронь',
    stay_updated: 'Изменил данные проживания',
};

const fetcher = async (url: string) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error('Не удалось загрузить историю действий');
    return response.json() as Promise<{ logs: ActivityLog[] }>;
};

export function HotelActivityLog({ hotelId }: { hotelId: string }) {
    const { data, error, isLoading } = useSWR(`/api/hotels/${hotelId}/activity?limit=500`, fetcher);
    const logs = data?.logs ?? [];
    const [actorFilter, setActorFilter] = useState('');
    const actors = useMemo(() => [...new Map(logs.map((log) => [log.actorUserId ?? log.actorName, { id: log.actorUserId ?? log.actorName, name: log.actorName }])).values()], [logs]);
    const visibleLogs = actorFilter ? logs.filter((log) => (log.actorUserId ?? log.actorName) === actorFilter) : logs;

    return (
        <main className="mx-auto min-h-screen w-full max-w-5xl space-y-5 px-4 py-6 text-slate-900 dark:text-slate-100">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                    <Link href={`/admin/hotels/${hotelId}`} className="text-sm text-blue-700 hover:underline dark:text-blue-300">← К отелю</Link>
                    <h1 className="mt-2 text-2xl font-semibold">История действий</h1>
                    <p className="mt-1 text-sm text-slate-500">Кто создал бронь, заселил или выселил гостя и когда это произошло.</p>
                </div>
                <label className="text-sm">Сотрудник{' '}
                    <select value={actorFilter} onChange={(event) => setActorFilter(event.target.value)} className="rounded-lg border border-slate-200 bg-white px-3 py-2 dark:border-white/10 dark:bg-[#171b21]">
                        <option value="">Все сотрудники</option>
                        {actors.map((actor) => <option key={actor.id} value={actor.id}>{actor.name}</option>)}
                    </select>
                </label>
            </div>
            <section className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-white/10 dark:bg-[#171b21]">
                {isLoading ? <p className="p-5 text-sm">Загружаю историю…</p> : null}
                {error ? <p className="p-5 text-sm text-red-600">Не удалось загрузить историю действий.</p> : null}
                {!isLoading && !error && logs.length === 0 ? <p className="p-5 text-sm text-slate-500">Новых записей пока нет. История будет записываться для действий после включения журнала.</p> : null}
                <div className="divide-y divide-slate-100 dark:divide-white/10">
                    {visibleLogs.map((log) => {
                        const details = log.details && typeof log.details === 'object' ? log.details as Record<string, unknown> : {};
                        const room = typeof details.room === 'string' ? details.room : log.stay?.room.label;
                        const guest = typeof details.guestName === 'string' ? details.guestName : log.stay?.guestName;
                        const actualAt = log.action === 'guest_checked_out' ? details.actualCheckOut : log.action === 'guest_checked_in' ? details.actualCheckIn : null;
                        return (
                            <article key={log.id} className="grid gap-2 p-4 sm:grid-cols-[190px_1fr]">
                                <time className="text-sm text-slate-500">{new Date(log.createdAt).toLocaleString('ru-RU')}</time>
                                <div>
                                    <p className="font-medium">{log.actorName} <span className="font-normal text-slate-500">({log.actorRole})</span> — {actionLabels[log.action] ?? log.action}</p>
                                    <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
                                        {[room ? `Номер ${room}` : null, guest ? `Гость: ${guest}` : null, log.stay?.bookingNumber ? `Бронь ${log.stay.bookingNumber}` : null].filter(Boolean).join(' · ') || 'Детали не указаны'}
                                    </p>
                                    {typeof actualAt === 'string' && <p className="mt-1 text-sm">Фактическое время: {new Date(actualAt).toLocaleString('ru-RU')}</p>}
                                    {Array.isArray(details.changedFields) && <p className="mt-1 text-xs text-slate-500">Изменены поля: {(details.changedFields as unknown[]).join(', ')}</p>}
                                </div>
                            </article>
                        );
                    })}
                </div>
            </section>
        </main>
    );
}
