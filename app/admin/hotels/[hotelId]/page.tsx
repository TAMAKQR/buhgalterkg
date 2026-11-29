import { AdminHotelDetail } from '@/components/modules/admin-hotel-detail';
import Link from 'next/link';

export default async function HotelDetailPage({ params }: { params: Promise<{ hotelId: string }> }) {
    const { hotelId } = await params;
    return (
        <>
            <div className="mx-auto w-full max-w-7xl px-4 pt-4 text-right">
                <Link href={`/admin/hotels/${hotelId}/activity`} className="inline-flex rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 dark:border-white/10 dark:bg-[#171b21] dark:text-slate-200 dark:hover:bg-white/5">
                    История действий
                </Link>
            </div>
            <AdminHotelDetail hotelId={hotelId} />
        </>
    );
}
