import { HotelActivityLog } from '@/components/modules/hotel-activity-log';

export default async function HotelActivityPage({ params }: { params: Promise<{ hotelId: string }> }) {
    const { hotelId } = await params;
    return <HotelActivityLog hotelId={hotelId} />;
}
