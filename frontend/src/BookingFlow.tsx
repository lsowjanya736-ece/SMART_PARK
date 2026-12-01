import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowRight, CalendarDays, CarFront, CheckCircle2, Clock3, CreditCard, Loader2, MapPin, RefreshCw, ShieldCheck } from 'lucide-react';
import { smartparkApi, subscribeToIot } from './api';

type ApiSlot = { id: string; label: string; hourlyRate: number; sensorStatus: string; status: 'AVAILABLE' | 'OCCUPIED' | 'RESERVED' | 'OFFLINE'; available: boolean };
type BookingRecord = { id: string; startsAt: string; endsAt: string; amount: number | string; status: string; vehicle?: { plate: string } | null; slot?: { label: string; facility?: { name: string; address: string } }; payment?: { status: string } | null };
const pad = (value: number) => String(value).padStart(2, '0');
const localDate = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const localTime = (date: Date) => `${pad(date.getHours())}:${pad(date.getMinutes())}`;
const roundedStart = () => { const value = new Date(); value.setSeconds(0, 0); value.setMinutes(value.getMinutes() < 30 ? 30 : 0); if (new Date().getMinutes() >= 30) value.setHours(value.getHours() + 1); return value; };
const money = (value: number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(value);
const parseLocal = (date: string, time: string) => new Date(`${date}T${time}:00`);
const localWindow = (date: string, startTime: string, endTime: string) => {
  const start = parseLocal(date, startTime);
  const end = parseLocal(date, endTime);
  if (end <= start) end.setDate(end.getDate() + 1);
  return { start, end };
};
function formatDateTime(value: string) { return new Date(value).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }); }

function loadRazorpay(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (window.Razorpay) return resolve();
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.onload = () => window.Razorpay ? resolve() : reject(new Error('Razorpay Checkout did not initialize.'));
    script.onerror = () => reject(new Error('Could not load Razorpay Checkout. Check your connection.'));
    document.body.appendChild(script);
  });
}

export function BookingFlow({ token, onConfirmed }: { token: string | null; onConfirmed: (booking: BookingRecord) => void }) {
  const navigate = useNavigate();
  const start = useMemo(roundedStart, []);
  const [date, setDate] = useState(localDate(start));
  const [startTime, setStartTime] = useState(localTime(start));
  const [endTime, setEndTime] = useState(localTime(new Date(start.getTime() + 2 * 60 * 60_000)));
  const [vehicleNumber, setVehicleNumber] = useState('');
  const [slots, setSlots] = useState<ApiSlot[]>([]);
  const [facility, setFacility] = useState({ name: 'SmartPark IoT Prototype', address: '' });
  const [selectedSlot, setSelectedSlot] = useState('');
  const [pendingBookingId, setPendingBookingId] = useState('');
  const [loading, setLoading] = useState(false);
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [refreshIndex, setRefreshIndex] = useState(0);
  const { start: startsAt, end: endsAt } = localWindow(date, startTime, endTime);
  const durationHours = (endsAt.getTime() - startsAt.getTime()) / 3_600_000;
  const chosen = slots.find(slot => slot.id === selectedSlot);
  const total = chosen ? Math.round(chosen.hourlyRate * durationHours * 100) / 100 : 0;
  const durationValid = Number.isFinite(durationHours) && durationHours >= 0.5 && durationHours <= 24;

  useEffect(() => {
    if (!durationValid) { setSlots([]); setSelectedSlot(''); return; }
    let active = true;
    const fetchSlots = async () => {
      setLoading(true);
      try {
        const result = await smartparkApi.bookingSlots(startsAt.toISOString(), endsAt.toISOString());
        if (!active) return;
        setSlots(result.slots);
        setFacility(result.facility);
        setSelectedSlot(current => result.slots.some((slot: ApiSlot) => slot.id === current && (slot.available || Boolean(pendingBookingId))) ? current : '');
        setError('');
      } catch (err) {
        if (active) { setSlots([]); setSelectedSlot(''); setError(err instanceof Error ? err.message : 'Could not load slot availability.'); }
      } finally { if (active) setLoading(false); }
    };
    void fetchSlots();
    const interval = window.setInterval(() => setRefreshIndex(value => value + 1), 15_000);
    return () => { active = false; window.clearInterval(interval); };
  // refreshIndex refreshes current sensor and reservation status.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date, startTime, endTime, durationValid, refreshIndex, pendingBookingId]);

  const clearHold = async () => {
    if (!pendingBookingId || !token) return;
    const id = pendingBookingId;
    setPendingBookingId('');
    await smartparkApi.cancelBooking(token, id).catch(() => undefined);
  };
  const updateWindow = (field: 'date' | 'start' | 'end', value: string) => {
    void clearHold();
    setNotice(''); setError('');
    if (field === 'date') setDate(value);
    if (field === 'start') setStartTime(value);
    if (field === 'end') setEndTime(value);
  };

  const proceedToPayment = async (event: FormEvent) => {
    event.preventDefault();
    setError(''); setNotice('');
    if (!token) { navigate('/login', { state: { from: '/find-parking' } }); return; }
    if (!chosen?.available && !pendingBookingId) { setError('Select an available slot before continuing.'); return; }
    if (!durationValid) { setError('Choose a duration from 30 minutes up to 24 hours.'); return; }
    if (startsAt.getTime() < Date.now() + 60_000) { setError('Choose a start time at least one minute in the future.'); return; }
    if (!/^[A-Za-z]{2}[0-9]{1,2}[A-Za-z]{1,3}[0-9]{4}$/.test(vehicleNumber.replace(/[\s-]/g, ''))) { setError('Enter a valid Indian vehicle number, for example KA01AB1234.'); return; }
    let bookingId = pendingBookingId;
    if (!bookingId) {
      setPaying(true);
      try {
        const booking = await smartparkApi.createBooking(token, chosen.id, startsAt, endsAt, vehicleNumber);
        bookingId = booking.id;
        setPendingBookingId(bookingId);
      } catch (err) { setError(err instanceof Error ? err.message : 'Could not reserve this slot.'); setPaying(false); return; }
    }
    setPaying(true);
    try {
      const order = await smartparkApi.createPaymentOrder(token, bookingId);
      await loadRazorpay();
      if (!window.Razorpay) throw new Error('Razorpay Checkout is unavailable.');
      const checkout = new window.Razorpay({
        key: order.keyId, amount: order.amount, currency: order.currency, name: 'SmartPark', description: `${chosen.label} ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· ${vehicleNumber.toUpperCase()}`,
        order_id: order.orderId, prefill: {}, theme: { color: '#536fe8' },
        modal: { ondismiss: () => { setError('Payment was cancelled. Your slot is held for 10 minutes; retry payment below.'); setNotice('Payment not completed. You have time to retry.'); setPaying(false); } },
        handler: async (response: any) => {
          try {
            const result = await smartparkApi.verifyPayment(token, { bookingId, razorpay_order_id: response.razorpay_order_id, razorpay_payment_id: response.razorpay_payment_id, razorpay_signature: response.razorpay_signature });
            setPendingBookingId(''); onConfirmed(result.booking);
            navigate(`/booking/confirmation/${bookingId}`, { state: { booking: result.booking } });
          } catch (err) { setError(err instanceof Error ? err.message : 'Payment verification failed. You can retry while your slot hold is active.'); }
          finally { setPaying(false); }
        },
      });
      checkout.on('payment.failed', (response: any) => {
        void smartparkApi.paymentFailure(token, bookingId, order.orderId).catch(() => undefined);
        setError(response?.error?.description || 'Payment failed. Your slot is held for 10 minutes; retry payment below.');
        setNotice('You can retry payment for this reservation.'); setPaying(false);
      });
      checkout.open();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start payment.');
      setPaying(false);
    }
  };

  const availableCount = slots.filter(slot => slot.available).length;
  return <div className="booking-flow">
    <div className="booking-title-row"><div><small className="eyebrow">SMARTPARK RESERVATIONS</small><h1>Choose your parking slot.</h1><p>Live availability for {facility.name}. Your space is confirmed after payment.</p></div><button className="btn subtle" type="button" onClick={() => setRefreshIndex(value => value + 1)}><RefreshCw size={15}/> Refresh</button></div>
    <form onSubmit={proceedToPayment}>
      <section className="panel booking-panel">
        <div className="booking-panel-head"><div><span className="booking-icon"><MapPin size={18}/></span><div><h2>{facility.name}</h2><p>{facility.address || '8 monitored spaces ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· IoT status updates'}</p></div></div><span className="live-label"><i/> {availableCount} of 8 available</span></div>
        <div className="booking-fields">
          <label><span><CalendarDays size={15}/> Parking date</span><input type="date" min={localDate(new Date())} value={date} onChange={event => updateWindow('date', event.target.value)} required/></label>
          <label><span><Clock3 size={15}/> Start time</span><input type="time" step={1800} value={startTime} onChange={event => updateWindow('start', event.target.value)} required/></label>
          <label><span><Clock3 size={15}/> End time</span><input type="time" step={1800} value={endTime} onChange={event => updateWindow('end', event.target.value)} required/></label>
          <label><span><CarFront size={15}/> Vehicle number</span><input value={vehicleNumber} onChange={event => { void clearHold(); setVehicleNumber(event.target.value.toUpperCase()); }} placeholder="KA01AB1234" maxLength={16} autoCapitalize="characters" required/></label>
        </div>
        {!durationValid && <p className="field-warning">Choose an end time at least 30 minutes after start, up to 24 hours.</p>}
        <div className="parking-lot-wrap"><div className="parking-lot-top"><span>ENTRY SENSOR</span><span>ENTRY LANE <ArrowRight size={14}/></span></div><div className="parking-lot">
          {Array.from({ length: 8 }, (_, index) => {
            const slot = slots.find(item => item.label === `S${index + 1}`);
            const status = slot?.status || 'OFFLINE';
            const disabled = !slot?.available || loading || !durationValid;
            return <button type="button" key={`S${index + 1}`} disabled={disabled} aria-pressed={selectedSlot === slot?.id} onClick={() => { void clearHold(); setSelectedSlot(slot!.id); setError(''); }} className={`parking-space ${status.toLowerCase()} ${selectedSlot === slot?.id ? 'selected' : ''}`}>
              <span className="space-label">S{index + 1}</span><CarFront size={27}/><span className="space-state">{loading ? 'Checking' : status === 'AVAILABLE' ? 'Available' : status === 'RESERVED' ? 'Reserved' : status === 'OCCUPIED' ? 'Occupied' : 'Offline'}</span>
            </button>;
          })}
        </div><div className="parking-lot-bottom"><span>EXIT LANE <ArrowRight size={14}/></span><span>EXIT SENSOR</span></div></div>
        <div className="slot-legend"><span><i className="status-dot available"/> Available</span><span><i className="status-dot occupied"/> Occupied</span><span><i className="status-dot reserved"/> Reserved</span><span><i className="status-dot offline"/> Offline</span><small>Unavailable slots cannot be selected.</small></div>
      </section>
      <aside className="booking-summary panel"><div className="summary-head"><span><CreditCard size={17}/></span><div><h2>Booking summary</h2><p>Review before you pay</p></div></div>
        <div className="summary-row"><span>Slot</span><b>{chosen?.label || 'Choose a slot'}</b></div><div className="summary-row"><span>Vehicle</span><b>{vehicleNumber || 'ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â'}</b></div><div className="summary-row"><span>Parking time</span><b>{durationValid ? `${durationHours} ${durationHours === 1 ? 'hour' : 'hours'}` : 'ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â'}</b></div><div className="summary-row"><span>Rate</span><b>{chosen ? `${money(chosen.hourlyRate)} / hour` : 'ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â'}</b></div>
        <div className="summary-total"><span>Total amount</span><strong>{money(total)}</strong></div><div className="summary-assurance"><ShieldCheck size={15}/><span>Secure Razorpay Test Mode checkout. Slot confirmed only after signature verification.</span></div>
        {error && <div className="payment-error" role="alert">{error}</div>}{notice && <p className="booking-notice">{notice}</p>}
        <button className="btn primary payment-proceed" disabled={paying || (!chosen?.available && !pendingBookingId) || loading || !durationValid}>{paying ? <><Loader2 className="spin" size={16}/> Preparing secure paymentÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦</> : pendingBookingId ? <>Retry payment <ArrowRight size={16}/></> : <>Proceed to Payment <ArrowRight size={16}/></>}</button>
        {pendingBookingId && <button type="button" className="text-button cancel-hold" onClick={() => { void clearHold(); setError(''); setNotice('Unpaid slot hold released.'); }}>Cancel this hold</button>}
        <p className="hold-policy">Unpaid slots are held for 10 minutes. Confirmed bookings can be cancelled or rescheduled until 30 minutes before arrival.</p>
      </aside>
    </form>
  </div>;
}

export function BookingConfirmation({ token, booking: initialBooking }: { token: string | null; booking?: BookingRecord }) {
  const { bookingId = '' } = useParams();
  const [booking, setBooking] = useState(initialBooking);
  const [error, setError] = useState('');
  const navigate = useNavigate();
  useEffect(() => {
    if (booking || !token) return;
    let active = true;
    smartparkApi.bookings(token).then((rows: BookingRecord[]) => { if (active) setBooking(rows.find(row => row.id === bookingId)); }).catch(err => { if (active) setError(err instanceof Error ? err.message : 'Could not load your booking receipt.'); });
    return () => { active = false; };
  }, [booking, bookingId, token]);
  if (!token && !booking) return <section className="panel confirmation-panel"><h1>Sign in to view this booking confirmation.</h1><button className="btn primary" onClick={() => navigate('/login')}>Sign in</button></section>;
  if (!booking) return <section className="panel confirmation-panel"><h1>{error || 'Loading booking confirmationÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦'}</h1><button className="btn subtle" onClick={() => navigate('/bookings')}>View My Bookings</button></section>;
  return <section className="panel confirmation-panel"><div className="confirmation-check"><CheckCircle2 size={29}/></div><small className="eyebrow">PAYMENT VERIFIED</small><h1>Your parking is confirmed.</h1><p>Keep this booking ID for your records.</p><div className="confirmation-details"><span>Booking ID</span><b>{booking.id}</b><span>Parking slot</span><b>{booking.slot?.label || 'ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â'}</b><span>Vehicle number</span><b>{booking.vehicle?.plate || 'ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â'}</b><span>Payment status</span><b className="paid-status">{booking.payment?.status || 'PAID'}</b><span>Booking time</span><b>{formatDateTime(booking.startsAt)} ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ {new Date(booking.endsAt).toLocaleTimeString('en-IN', { timeStyle: 'short' })}</b><span>Total paid</span><b>{money(Number(booking.amount))}</b></div><div className="confirmation-actions"><button className="btn primary" onClick={() => navigate('/bookings')}>My Bookings <ArrowRight size={15}/></button><button className="btn subtle" onClick={() => navigate('/find-parking')}>Book another slot</button></div></section>;
}

export function MyBookingsPage({ token, onCancel, onReschedule }: { token: string | null; onCancel: (id: string) => Promise<void>; onReschedule: (id: string, startsAt: Date, endsAt: Date) => Promise<void> }) {
  const navigate = useNavigate();
  const [bookings, setBookings] = useState<BookingRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState('');
  const [date, setDate] = useState('');
  const [startTime, setStartTime] = useState('');
  const [endTime, setEndTime] = useState('');
  const [busyId, setBusyId] = useState('');
  useEffect(() => {
    if (!token) { setLoading(false); return; }
    let active = true;
    smartparkApi.bookings(token).then((rows: BookingRecord[]) => { if (active) setBookings(rows); }).catch(err => { if (active) setError(err instanceof Error ? err.message : 'Could not load bookings.'); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [token]);
  const startEdit = (booking: BookingRecord) => { const start = new Date(booking.startsAt), end = new Date(booking.endsAt); setEditing(booking.id); setDate(localDate(start)); setStartTime(localTime(start)); setEndTime(localTime(end)); setError(''); };
  const submitReschedule = async (event: FormEvent) => {
    event.preventDefault();
    const bookingId = editing;
    try { setBusyId(bookingId); setError(''); const window = localWindow(date, startTime, endTime); await onReschedule(bookingId, window.start, window.end); const rows = token ? await smartparkApi.bookings(token) : []; setBookings(rows); setEditing(''); }
    catch (err) { setError(err instanceof Error ? err.message : 'Could not reschedule booking.'); }
    finally { setBusyId(''); }
  };
  const cancelBooking = async (booking: BookingRecord) => {
    if (!window.confirm(booking.payment?.status === 'PAID' ? 'Cancel this booking and request a full Razorpay refund? The 30-minute cancellation cutoff applies.' : 'Release this unpaid reservation?')) return;
    try { setBusyId(booking.id); setError(''); await onCancel(booking.id); const rows = token ? await smartparkApi.bookings(token) : []; setBookings(rows); }
    catch (err) { setError(err instanceof Error ? err.message : 'Could not cancel booking.'); }
    finally { setBusyId(''); }
  };
  return <div className="my-bookings-page"><div className="booking-title-row"><div><small className="eyebrow">RESERVATION HISTORY</small><h1>My bookings.</h1><p>Manage your reservations and payment records.</p></div><button className="btn primary" onClick={() => navigate('/find-parking')}>Book parking <ArrowRight size={15}/></button></div>
    {!token ? <section className="panel bookings-empty"><h2>Sign in to view your bookings.</h2><button className="btn primary" onClick={() => navigate('/login')}>Sign in</button></section> : loading ? <p>Loading your bookingsÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦</p> : <>
      {error && <div className="payment-error" role="alert">{error}</div>}
      {!bookings.length && <section className="panel bookings-empty"><CarFront size={30}/><h2>No bookings yet</h2><p>Your paid and pending reservations will appear here.</p><button className="btn primary" onClick={() => navigate('/find-parking')}>Choose a slot</button></section>}
      <div className="my-bookings-list">{bookings.map(booking => {
        const active = booking.status === 'CONFIRMED' || booking.status === 'PENDING';
        const canChange = booking.status === 'CONFIRMED' && booking.payment?.status === 'PAID' && new Date(booking.startsAt).getTime() - Date.now() >= 30 * 60_000;
        return <article className="panel my-booking-card" key={booking.id}><div className="my-booking-top"><div className="booking-slot-icon"><CarFront size={21}/></div><div className="my-booking-info"><h2>{booking.slot?.label || 'Parking slot'} <span>ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· {booking.slot?.facility?.name || 'SmartPark'}</span></h2><p><CalendarDays size={14}/>{formatDateTime(booking.startsAt)} ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ {new Date(booking.endsAt).toLocaleTimeString('en-IN', { timeStyle: 'short' })}</p><p><CarFront size={14}/>{booking.vehicle?.plate || 'Vehicle not listed'}</p></div><strong className="booking-amount">{money(Number(booking.amount))}</strong></div><div className="my-booking-meta"><span className={`booking-status ${booking.status.toLowerCase()}`}>{booking.status}</span><span>Payment: {booking.payment?.status || 'PENDING'}</span><span>Booking ID: {booking.id}</span></div>
          {editing === booking.id && <form className="reschedule-form" onSubmit={submitReschedule}><label>New date<input type="date" min={localDate(new Date())} value={date} onChange={event => setDate(event.target.value)} required/></label><label>New start<input type="time" step={1800} value={startTime} onChange={event => setStartTime(event.target.value)} required/></label><label>New end<input type="time" step={1800} value={endTime} onChange={event => setEndTime(event.target.value)} required/></label><small>Keep the same slot and parking duration. Reschedule at least 30 minutes before arrival.</small><button className="btn primary" disabled={busyId === booking.id}>{busyId === booking.id ? 'SavingÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦' : 'Save new time'}</button><button type="button" className="btn subtle" onClick={() => setEditing('')}>Keep current time</button></form>}
          {active && <div className="my-booking-actions">{canChange && editing !== booking.id && <button className="btn subtle" onClick={() => startEdit(booking)}>Reschedule</button>}{(booking.status === 'PENDING' || canChange) && <button className="btn outline-danger" disabled={busyId === booking.id} onClick={() => void cancelBooking(booking)}>{busyId === booking.id ? 'ProcessingÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦' : booking.payment?.status === 'PAID' ? 'Cancel and refund' : 'Cancel reservation'}</button>}</div>}
        </article>;
      })}</div>
    </>}
    <p className="booking-policy">Policy: cancel pending unpaid holds any time. Paid bookings can be cancelled with a full Razorpay refund, or rescheduled for the same duration, until 30 minutes before arrival.</p>
  </div>;
}

export function SensorOverview() {
  const [sensors, setSensors] = useState<any[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const refresh = () => smartparkApi.iotSensors().then(rows => { if (active) { setSensors(rows); setError(''); } }).catch(err => { if (active) setError(err instanceof Error ? err.message : 'Sensor status unavailable.'); });
    void refresh();
    const timer = window.setInterval(refresh, 30_000);
    const stop = subscribeToIot(() => { void refresh(); }, event => {
      setSensors(current => current.map(sensor => sensor.id === event.sensorId ? { ...sensor, lastSeen: event.receivedAt, lastReading: event, online: true } : sensor));
    });
    return () => { active = false; window.clearInterval(timer); stop(); };
  }, []);
  const occupancy = sensors.filter(sensor => sensor.type === 'OCCUPANCY');
  const entry = sensors.find(sensor => sensor.type === 'ENTRY');
  const exit = sensors.find(sensor => sensor.type === 'EXIT');
  const onlineCount = sensors.filter(sensor => sensor.online).length;
  return <section className="panel sensor-overview"><div className="sensor-overview-heading"><div><small className="eyebrow">ESP32 ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· LIVE SENSOR FEED</small><h2>Prototype sensors</h2><p>Eight occupancy sensors with dedicated entry and exit sensors.</p></div><span className="sensor-count">{sensors.length} / 10 registered</span></div>
    {error && <p className="payment-error">{error}</p>}
    <div className="sensor-overview-grid">
      {occupancy.map(sensor => <div className={`sensor-mini ${sensor.online ? 'online' : 'offline'}`} key={sensor.id}><span><i/>{sensor.slot}</span><b>{sensor.lastReading?.occupied ? 'Occupied' : sensor.lastSeen ? 'Available' : 'Waiting'}</b></div>)}
      {[['ENTRY', entry], ['EXIT', exit]].map(([label, sensor]: any) => <div className={`sensor-gate ${sensor?.online ? 'online' : 'offline'}`} key={label}><span><i/>{label} SENSOR</span><b>{sensor?.lastReading?.vehicleNumber || 'Waiting for event'}</b><small>{sensor?.lastSeen ? `Last event ${formatDateTime(sensor.lastSeen)}` : 'No event received yet'}</small></div>)}
    </div><div className="sensor-overview-foot"><span><i className="live-indicator"/> {onlineCount} sensors reported in the last 2 minutes</span><span>Entry and exit updates arrive over the IoT event stream.</span></div>
  </section>;
}

