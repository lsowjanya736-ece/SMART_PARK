import { createHmac, timingSafeEqual } from 'node:crypto';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { Prisma, PrismaClient, SlotStatus, UserRole, IotSensorType, BookingStatus, PaymentStatus } from '@prisma/client';
import { z } from 'zod';

if (!process.env.VERCEL) require('dotenv').config();

const app = express();
const db = new PrismaClient();
const secret = process.env.JWT_SECRET;
const PROTOTYPE_FACILITY_ID = 'demo-grand-central';
const paymentHoldMinutes = Math.min(60, Math.max(1, Number(process.env.PAYMENT_HOLD_MINUTES || 10)));
const cancellationCutoffMinutes = Math.min(1440, Math.max(0, Number(process.env.CANCELLATION_CUTOFF_MINUTES || 30)));
const PAYMENT_HOLD_MS = paymentHoldMinutes * 60_000;
const CANCELLATION_CUTOFF_MS = cancellationCutoffMinutes * 60_000;
if (!secret || secret.length < 32) throw new Error('Set JWT_SECRET to a random value of at least 32 characters');
// Vercel overwrites X-Forwarded-For with the public client IP before forwarding.
if (process.env.VERCEL) app.set('trust proxy', true);
app.use(helmet());
app.use(cors({ origin: process.env.FRONTEND_ORIGIN || 'http://localhost:5173' }));
app.use(express.json({ limit: '32kb' }));
const jsonRateLimitHandler = (_req: express.Request, res: express.Response) => {
  res.status(429).json({ error: 'Too many requests. Please try again later.' });
};
app.use('/api/auth', rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: true, legacyHeaders: false, handler: jsonRateLimitHandler }));
app.use('/api/admin/login', rateLimit({ windowMs: 15 * 60_000, limit: 15, standardHeaders: true, legacyHeaders: false, handler: jsonRateLimitHandler }));

type AuthRequest = express.Request & { user?: { id: string; role: UserRole } };
const auth = (req: AuthRequest, res: express.Response, next: express.NextFunction) => {
  try {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) return res.status(401).json({ error: 'Authentication required' });
    req.user = jwt.verify(header.slice(7), secret!) as { id: string; role: UserRole };
    next();
  } catch { return res.status(401).json({ error: 'Invalid or expired token' }); }
};
const admin = (req: AuthRequest, res: express.Response, next: express.NextFunction) => req.user?.role === UserRole.ADMIN ? next() : res.status(403).json({ error: 'Admin role required' });
const events = new Set<express.Response>();
const includeBooking = { slot: { include: { facility: true } }, payment: true, vehicle: true, user: { select: { id: true, name: true, email: true } } } satisfies Prisma.BookingInclude;

async function releaseExpiredReservations() {
  const cutoff = new Date(Date.now() - PAYMENT_HOLD_MS);
  const expired = await db.booking.findMany({ where: { status: BookingStatus.PENDING, createdAt: { lt: cutoff } }, select: { id: true } });
  if (!expired.length) return;
  const ids = expired.map(row => row.id);
  await db.$transaction([
    db.payment.updateMany({ where: { bookingId: { in: ids }, status: PaymentStatus.PENDING }, data: { status: PaymentStatus.FAILED } }),
    db.booking.updateMany({ where: { id: { in: ids }, status: BookingStatus.PENDING }, data: { status: BookingStatus.CANCELLED } }),
  ]);
}
const cleanupTimer = setInterval(() => { void releaseExpiredReservations().catch(error => console.error('Reservation cleanup failed', error)); }, 60_000);
cleanupTimer.unref();

function parseWindow(startsAt: string, endsAt: string) {
  const start = new Date(startsAt);
  const end = new Date(endsAt);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) return { error: 'Choose a valid date and time.' } as const;
  const duration = end.getTime() - start.getTime();
  if (start.getTime() < Date.now() + 60_000) return { error: 'Choose a start time at least one minute in the future.' } as const;
  if (duration < 30 * 60_000 || duration > 24 * 60 * 60_000) return { error: 'Booking duration must be between 30 minutes and 24 hours.' } as const;
  return { start, end, duration } as const;
}

function razorpayKeys() {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) return null;
  return { keyId, keySecret };
}
function basicAuth(keyId: string, keySecret: string) { return `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`; }

app.get('/api', (_req, res) => res.json({ service: 'smartpark-api', health: '/api/health' }));
app.get('/api/health', async (_req, res) => {
  try {
    const rows = await db.$queryRaw<Array<{ db: bigint | number }>>(Prisma.sql`SELECT 1 AS db`);
    res.json({ ok: true, database: 'connected', service: 'smartpark-api', probe: rows.map(row => ({ db: Number(row.db) })) });
  }
  catch { res.status(503).json({ ok: false, database: 'disconnected', service: 'smartpark-api' }); }
});
app.post('/api/auth/register', async (req, res, next) => {
  try {
    const input = z.object({ name: z.string().trim().min(2).max(80), email: z.string().email().max(254), password: z.string().min(10).max(100) }).parse(req.body);
    const user = await db.user.create({ data: { name: input.name, email: input.email.toLowerCase(), passwordHash: await bcrypt.hash(input.password, 12) } });
    res.status(201).json({ token: jwt.sign({ id: user.id, role: user.role }, secret!, { expiresIn: '12h' }), user: { id: user.id, name: user.name, email: user.email, role: user.role } });
  } catch (error) { next(error); }
});
app.post('/api/auth/login', async (req, res, next) => {
  try {
    const input = z.object({ email: z.string().email(), password: z.string().min(1) }).parse(req.body);
    const user = await db.user.findUnique({ where: { email: input.email.toLowerCase() } });
    if (!user || !(await bcrypt.compare(input.password, user.passwordHash))) return res.status(401).json({ error: 'Invalid email or password' });
    res.json({ token: jwt.sign({ id: user.id, role: user.role }, secret!, { expiresIn: '12h' }), user: { id: user.id, name: user.name, email: user.email, role: user.role } });
  } catch (error) { next(error); }
});
app.post('/api/admin/login', async (req, res, next) => {
  try {
    const input = z.object({ email: z.string().email(), password: z.string().min(1) }).parse(req.body);
    const user = await db.adminUser.findUnique({ where: { email: input.email.toLowerCase() } });
    if (!user || !(await bcrypt.compare(input.password, user.passwordHash))) return res.status(401).json({ error: 'Invalid admin email or password' });
    res.json({ token: jwt.sign({ id: user.id, role: UserRole.ADMIN }, secret!, { expiresIn: '12h' }), user: { id: user.id, email: user.email, role: UserRole.ADMIN } });
  } catch (error) { next(error); }
});
app.get('/api/auth/me', auth, async (req: AuthRequest, res, next) => {
  try { res.json(await db.user.findUnique({ where: { id: req.user!.id }, select: { id: true, name: true, email: true, role: true } })); }
  catch (error) { next(error); }
});

app.get('/api/facilities', async (_req, res, next) => {
  try { res.json(await db.parkingFacility.findMany({ include: { slots: { select: { id: true, label: true, status: true, hourlyRate: true } } } })); }
  catch (error) { next(error); }
});
app.post('/api/facilities', auth, admin, async (req, res, next) => {
  try {
    const input = z.object({ name: z.string().trim().min(2).max(120), address: z.string().trim().min(3).max(191), slots: z.array(z.object({ label: z.string().trim().min(1).max(40), hourlyRate: z.number().positive().max(100000) })).min(1).max(200) }).parse(req.body);
    const facility = await db.$transaction(tx => tx.parkingFacility.create({ data: { name: input.name, address: input.address, slots: { create: input.slots.map(slot => ({ label: slot.label, hourlyRate: new Prisma.Decimal(slot.hourlyRate) })) } }, include: { slots: { select: { id: true, label: true, status: true, hourlyRate: true } } } }));
    res.status(201).json(facility);
  } catch (error) { next(error); }
});

app.get('/api/booking/slots', async (req, res, next) => {
  try {
    const input = z.object({ startsAt: z.string().datetime(), endsAt: z.string().datetime() }).parse(req.query);
    const window = parseWindow(input.startsAt, input.endsAt);
    if ('error' in window) return res.status(400).json({ error: window.error });
    await releaseExpiredReservations();
    const facility = await db.parkingFacility.findUnique({ where: { id: PROTOTYPE_FACILITY_ID } });
    if (!facility) return res.status(503).json({ error: 'The eight-slot prototype facility has not been seeded.' });
    const slots = await db.parkingSlot.findMany({
      where: { facilityId: PROTOTYPE_FACILITY_ID },
      include: { bookings: { where: { status: { in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] }, startsAt: { lt: window.end }, endsAt: { gt: window.start } }, select: { id: true } } },
    });
    const statusOrder: Record<string, number> = { S1: 1, S2: 2, S3: 3, S4: 4, S5: 5, S6: 6, S7: 7, S8: 8 };
    res.json({ facility: { id: facility.id, name: facility.name, address: facility.address }, startsAt: window.start, endsAt: window.end, slots: slots.sort((a, b) => statusOrder[a.label] - statusOrder[b.label]).map(slot => ({ id: slot.id, label: slot.label, hourlyRate: Number(slot.hourlyRate), sensorStatus: slot.status, status: slot.status === SlotStatus.OCCUPIED ? 'OCCUPIED' : slot.status === SlotStatus.OFFLINE ? 'OFFLINE' : slot.status === SlotStatus.RESERVED || slot.bookings.length ? 'RESERVED' : 'AVAILABLE', available: slot.status === SlotStatus.AVAILABLE && slot.bookings.length === 0 })) });
  } catch (error) { next(error); }
});

app.get('/api/bookings', auth, async (req: AuthRequest, res, next) => {
  try {
    await releaseExpiredReservations();
    res.json(await db.booking.findMany({ where: req.user!.role === UserRole.ADMIN ? {} : { userId: req.user!.id }, include: includeBooking, orderBy: { createdAt: 'desc' } }));
  }
  catch (error) { next(error); }
});
app.post('/api/bookings', auth, async (req: AuthRequest, res, next) => {
  try {
    const input = z.object({ slotId: z.string().min(1), startsAt: z.string().datetime(), endsAt: z.string().datetime(), vehicleNumber: z.string().trim().min(5).max(16).transform(value => value.toUpperCase().replace(/[\s-]/g, '')) }).parse(req.body);
    if (!/^[A-Z]{2}[0-9]{1,2}[A-Z]{1,3}[0-9]{4}$/.test(input.vehicleNumber)) return res.status(400).json({ error: 'Enter a valid Indian vehicle registration number, for example KA01AB1234.' });
    const window = parseWindow(input.startsAt, input.endsAt);
    if ('error' in window) return res.status(400).json({ error: window.error });
    await releaseExpiredReservations();
    const booking = await db.$transaction(async tx => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id FROM ParkingSlot WHERE id = ${input.slotId} FOR UPDATE`);
      if (!rows.length) return null;
      const slot = await tx.parkingSlot.findFirst({ where: { id: input.slotId, facilityId: PROTOTYPE_FACILITY_ID } });
      if (!slot || slot.status !== SlotStatus.AVAILABLE) return null;
      const overlap = await tx.booking.findFirst({ where: { slotId: slot.id, OR: [{ status: BookingStatus.CONFIRMED }, { status: BookingStatus.PENDING, createdAt: { gte: new Date(Date.now() - PAYMENT_HOLD_MS) } }], startsAt: { lt: window.end }, endsAt: { gt: window.start } } });
      if (overlap) return null;
      const existingVehicle = await tx.vehicle.findUnique({ where: { plate: input.vehicleNumber } });
      if (existingVehicle && existingVehicle.userId !== req.user!.id) throw new Error('VEHICLE_ALREADY_REGISTERED');
      const vehicle = existingVehicle || await tx.vehicle.create({ data: { plate: input.vehicleNumber, userId: req.user!.id } });
      const hours = window.duration / 3_600_000;
      const amount = new Prisma.Decimal(slot.hourlyRate.toString()).mul(hours).toDecimalPlaces(2);
      return tx.booking.create({ data: { userId: req.user!.id, slotId: slot.id, vehicleId: vehicle.id, startsAt: window.start, endsAt: window.end, status: BookingStatus.PENDING, amount, payment: { create: { amount } } }, include: includeBooking });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if (!booking) return res.status(409).json({ error: 'This slot is occupied or reserved for the selected time. Choose another slot.' });
    res.status(201).json(booking);
  } catch (error) { if (error instanceof Error && error.message === 'VEHICLE_ALREADY_REGISTERED') return res.status(409).json({ error: 'That vehicle number is already registered to another account.' }); next(error); }
});

app.post('/api/payments/order', auth, async (req: AuthRequest, res, next) => {
  try {
    const input = z.object({ bookingId: z.string().min(1) }).parse(req.body);
    const keys = razorpayKeys();
    if (!keys) return res.status(503).json({ error: 'Razorpay test keys are not configured on the backend.' });
    if (!keys.keyId.startsWith('rzp_test_')) return res.status(503).json({ error: 'Use a Razorpay Test Mode Key ID (rzp_test_...) for this local test integration.' });
    await releaseExpiredReservations();
    const booking = await db.booking.findFirst({ where: { id: input.bookingId, userId: req.user!.id, status: BookingStatus.PENDING, createdAt: { gte: new Date(Date.now() - PAYMENT_HOLD_MS) } }, include: { payment: true } });
    if (!booking?.payment) return res.status(404).json({ error: 'Your unpaid slot hold expired. Select the slot and try again.' });
    const amount = Math.round(Number(booking.amount) * 100);
    if (amount < 100) return res.status(400).json({ error: 'Payment amount must be at least INR 1.' });
    let response: Response;
    try {
      response = await fetch('https://api.razorpay.com/v1/orders', { method: 'POST', headers: { Authorization: basicAuth(keys.keyId, keys.keySecret), 'Content-Type': 'application/json' }, body: JSON.stringify({ amount, currency: 'INR', receipt: booking.id.slice(0, 40), notes: { bookingId: booking.id } }) });
    } catch {
      return res.status(502).json({ error: 'The backend cannot reach Razorpay. Check the server internet connection and retry.' });
    }
    const order = await response.json() as { id?: string; error?: { description?: string } };
    if (response.status === 401) return res.status(502).json({ error: 'Razorpay rejected the test credentials. Replace the Key ID and Key Secret with a matching Test Mode pair.' });
    if (!response.ok || !order.id) return res.status(502).json({ error: order.error?.description || 'Razorpay order creation failed.' });
    await db.payment.update({ where: { bookingId: booking.id }, data: { providerRef: order.id, status: PaymentStatus.PENDING } });
    res.status(201).json({ orderId: order.id, amount, currency: 'INR', keyId: keys.keyId });
  } catch (error) { next(error); }
});
app.post('/api/payments/failure', auth, async (req: AuthRequest, res, next) => {
  try {
    const input = z.object({ bookingId: z.string(), orderId: z.string().optional() }).parse(req.body);
    const payment = await db.payment.findFirst({ where: { bookingId: input.bookingId, booking: { userId: req.user!.id, status: BookingStatus.PENDING } } });
    if (payment && (!input.orderId || payment.providerRef === input.orderId)) await db.payment.update({ where: { id: payment.id }, data: { status: PaymentStatus.FAILED } });
    res.json({ ok: true });
  } catch (error) { next(error); }
});
app.post('/api/payments/verify', auth, async (req: AuthRequest, res, next) => {
  try {
    const input = z.object({ bookingId: z.string(), razorpay_order_id: z.string(), razorpay_payment_id: z.string(), razorpay_signature: z.string().regex(/^[a-fA-F0-9]{64}$/) }).parse(req.body);
    const keys = razorpayKeys();
    if (!keys) return res.status(503).json({ error: 'Razorpay test keys are not configured on the backend.' });
    const booking = await db.booking.findFirst({ where: { id: input.bookingId, userId: req.user!.id }, include: { payment: true } });
    if (!booking?.payment || booking.payment.providerRef !== input.razorpay_order_id) return res.status(400).json({ error: 'Payment order does not match this booking.' });
    const expected = createHmac('sha256', keys.keySecret).update(`${input.razorpay_order_id}|${input.razorpay_payment_id}`).digest();
    const received = Buffer.from(input.razorpay_signature, 'hex');
    if (received.length !== expected.length || !timingSafeEqual(expected, received)) return res.status(400).json({ error: 'Payment signature verification failed.' });
    if (booking.status === BookingStatus.CONFIRMED && booking.payment.providerPaymentId === input.razorpay_payment_id) return res.json({ booking, payment: booking.payment });
    if (booking.status !== BookingStatus.PENDING || booking.createdAt.getTime() < Date.now() - PAYMENT_HOLD_MS) return res.status(409).json({ error: 'This reservation expired before payment confirmation. Contact support with your payment ID.' });
    const result = await db.$transaction(async tx => {
      const payment = await tx.payment.update({ where: { bookingId: booking.id }, data: { status: PaymentStatus.PAID, providerPaymentId: input.razorpay_payment_id } });
      const confirmed = await tx.booking.update({ where: { id: booking.id, status: BookingStatus.PENDING }, data: { status: BookingStatus.CONFIRMED }, include: includeBooking });
      return { payment, booking: confirmed };
    });
    res.json(result);
  } catch (error) { next(error); }
});

app.post('/api/bookings/:id/cancel', auth, async (req: AuthRequest, res, next) => {
  try {
    const booking = await db.booking.findFirst({ where: { id: String(req.params.id), userId: req.user!.id }, include: { payment: true } });
    if (!booking || (booking.status !== BookingStatus.PENDING && booking.status !== BookingStatus.CONFIRMED)) return res.status(404).json({ error: 'Active booking not found.' });
    if (booking.status === BookingStatus.CONFIRMED && booking.startsAt.getTime() - Date.now() < CANCELLATION_CUTOFF_MS) return res.status(409).json({ error: 'Confirmed bookings must be cancelled at least 30 minutes before arrival.' });
    if (booking.payment?.status === PaymentStatus.PAID && booking.payment.providerPaymentId) {
      const keys = razorpayKeys();
      if (!keys) return res.status(503).json({ error: 'Payment credentials are required to refund this booking. Configure Razorpay and retry.' });
      let refundResponse: Response;
      try {
        refundResponse = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(booking.payment.providerPaymentId)}/refund`, { method: 'POST', headers: { Authorization: basicAuth(keys.keyId, keys.keySecret), 'Content-Type': 'application/json' }, body: JSON.stringify({ amount: Math.round(Number(booking.amount) * 100), notes: { bookingId: booking.id, reason: 'Customer cancellation' } }) });
      } catch {
        return res.status(502).json({ error: 'The backend cannot reach Razorpay to submit the refund. The booking remains active.' });
      }
      const refund = await refundResponse.json() as { id?: string; error?: { description?: string } };
      if (!refundResponse.ok) return res.status(502).json({ error: refund.error?.description || 'Razorpay refund failed; the booking remains active.' });
    }
    const result = await db.$transaction(async tx => {
      const updated = await tx.booking.update({ where: { id: booking.id }, data: { status: BookingStatus.CANCELLED } });
      if (booking.payment?.status === PaymentStatus.PAID) await tx.payment.update({ where: { bookingId: booking.id }, data: { status: PaymentStatus.REFUNDED } });
      else if (booking.payment) await tx.payment.update({ where: { bookingId: booking.id }, data: { status: PaymentStatus.FAILED } });
      return updated;
    });
    res.json(result);
  } catch (error) { next(error); }
});
app.post('/api/bookings/:id/reschedule', auth, async (req: AuthRequest, res, next) => {
  try {
    const input = z.object({ startsAt: z.string().datetime(), endsAt: z.string().datetime() }).parse(req.body);
    const window = parseWindow(input.startsAt, input.endsAt);
    if ('error' in window) return res.status(400).json({ error: window.error });
    if (window.start.getTime() < Date.now() + CANCELLATION_CUTOFF_MS) return res.status(400).json({ error: 'The new arrival time must be at least 30 minutes ahead.' });
    const booking = await db.booking.findFirst({ where: { id: String(req.params.id), userId: req.user!.id }, include: { payment: true } });
    if (!booking || booking.status !== BookingStatus.CONFIRMED || booking.payment?.status !== PaymentStatus.PAID) return res.status(409).json({ error: 'Only paid, confirmed bookings can be rescheduled.' });
    if (booking.startsAt.getTime() - Date.now() < CANCELLATION_CUTOFF_MS) return res.status(409).json({ error: 'Reschedule at least 30 minutes before arrival.' });
    if (booking.startsAt.getTime() <= Date.now() || window.duration !== booking.endsAt.getTime() - booking.startsAt.getTime()) return res.status(400).json({ error: 'Keep the original parking duration when rescheduling.' });
    const moved = await db.$transaction(async tx => {
      await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id FROM ParkingSlot WHERE id = ${booking.slotId} FOR UPDATE`);
      const overlap = await tx.booking.findFirst({ where: { slotId: booking.slotId, id: { not: booking.id }, status: { in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] }, startsAt: { lt: window.end }, endsAt: { gt: window.start } } });
      if (overlap) return null;
      return tx.booking.update({ where: { id: booking.id }, data: { startsAt: window.start, endsAt: window.end }, include: includeBooking });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if (!moved) return res.status(409).json({ error: 'Your slot is already reserved during that time. Choose another time.' });
    res.json(moved);
  } catch (error) { next(error); }
});

app.get('/api/iot/events', (req, res) => {
  res.status(200).set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' });
  res.flushHeaders(); res.write('event: ready\ndata: {}\n\n'); events.add(res); req.on('close', () => events.delete(res));
});
app.get('/api/iot/sensors', async (_req, res, next) => {
  try {
    const sensors = await db.iotDevice.findMany({ where: { OR: [{ sensorType: { in: [IotSensorType.ENTRY, IotSensorType.EXIT] } }, { slot: { facilityId: PROTOTYPE_FACILITY_ID } }] }, include: { slot: true, gateEvents: { orderBy: { receivedAt: 'desc' }, take: 1 }, readings: { orderBy: { receivedAt: 'desc' }, take: 1 } } });
    res.json(sensors.map(sensor => ({ id: sensor.id, type: sensor.sensorType, slot: sensor.slot?.label || null, lastSeen: sensor.lastSeen, lastReading: sensor.readings[0] || sensor.gateEvents[0] || null, online: Boolean(sensor.lastSeen && Date.now() - sensor.lastSeen.getTime() < 2 * 60_000) })));
  } catch (error) { next(error); }
});
app.post('/api/iot/readings', async (req, res, next) => {
  try {
    const deviceId = String(req.body?.device_id || '');
    const device = await db.iotDevice.findUnique({ where: { id: deviceId } });
    const supplied = req.header('x-device-token') || '';
    if (!device || !(await bcrypt.compare(supplied, device.tokenHash))) return res.status(401).json({ error: 'Invalid IoT device credentials.' });
    const input = z.object({ device_id: z.string(), slot_id: z.string().optional(), distance: z.number().nonnegative().max(1000).optional(), occupied: z.boolean().optional(), vehicle_number: z.string().trim().max(16).optional(), timestamp: z.string().datetime().optional() }).parse(req.body);
    const receivedAt = input.timestamp ? new Date(input.timestamp) : new Date();
    if (device.sensorType === IotSensorType.OCCUPANCY) {
      if (!device.slotId || typeof input.occupied !== 'boolean' || input.slot_id && input.slot_id !== device.slotId) return res.status(400).json({ error: 'Occupancy sensors must report occupied and match their assigned slot.' });
      const reading = await db.$transaction(async tx => {
        await tx.iotDevice.update({ where: { id: device.id }, data: { lastSeen: receivedAt } });
        await tx.parkingSlot.update({ where: { id: device.slotId! }, data: { status: input.occupied ? SlotStatus.OCCUPIED : SlotStatus.AVAILABLE } });
        return tx.sensorReading.create({ data: { deviceId: device.id, slotId: device.slotId!, distanceCm: input.distance, occupied: input.occupied!, receivedAt } });
      });
      const payload = JSON.stringify({ slotId: device.slotId, status: input.occupied ? 'OCCUPIED' : 'AVAILABLE', reading });
      for (const client of events) client.write(`event: reading\ndata: ${payload}\n\n`);
      res.status(201).json({ ok: true, id: reading.id });
      return;
    }
    if (input.occupied !== undefined || input.distance !== undefined) return res.status(400).json({ error: 'Entry/exit sensors send vehicle_number only.' });
    const gateEvent = await db.$transaction(async tx => {
      await tx.iotDevice.update({ where: { id: device.id }, data: { lastSeen: receivedAt } });
      return tx.iotGateEvent.create({ data: { deviceId: device.id, vehicleNumber: input.vehicle_number, receivedAt } });
    });
    const payload = JSON.stringify({ sensorId: device.id, type: device.sensorType, vehicleNumber: gateEvent.vehicleNumber, receivedAt: gateEvent.receivedAt });
    for (const client of events) client.write(`event: gate\ndata: ${payload}\n\n`);
    res.status(201).json({ ok: true, id: gateEvent.id, type: device.sensorType });
  } catch (error) { next(error); }
});
app.get('/api/admin/bookings', auth, admin, async (_req, res, next) => {
  try {
    await releaseExpiredReservations();
    res.json(await db.booking.findMany({ include: includeBooking, orderBy: { createdAt: 'desc' } }));
  }
  catch (error) { next(error); }
});
app.get('/api/admin/devices', auth, admin, async (_req, res, next) => {
  try { res.json(await db.iotDevice.findMany({ include: { slot: { include: { facility: true } } } })); }
  catch (error) { next(error); }
});
app.use('/api', (_req, res) => res.status(404).json({ error: 'API route not found.' }));
app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (error instanceof z.ZodError) return res.status(400).json({ error: 'Invalid request', details: error.flatten() });
  if (error && typeof error === 'object' && 'type' in error) {
    const parserError = error as { type?: unknown };
    if (parserError.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body must contain valid JSON.' });
    if (parserError.type === 'entity.too.large') return res.status(413).json({ error: 'Request body is too large.' });
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') return res.status(409).json({ error: 'A record with that value already exists.' });
    if (error.code === 'P2034') return res.status(409).json({ error: 'Another booking was completed at the same time. Refresh slots and retry.' });
    if (error.code === 'P2003') return res.status(409).json({ error: 'The request conflicts with related database records.' });
    if (error.code === 'P2025') return res.status(404).json({ error: 'The requested record was not found or is no longer available.' });
  }
  if (error instanceof Prisma.PrismaClientInitializationError) return res.status(503).json({ error: 'Database is temporarily unavailable.' });
  console.error(error);
  res.status(500).json({ error: 'Internal server error.' });
});

const port = Number(process.env.PORT || 4000);
app.listen(port, () => console.log(`SmartPark API listening on ${port}`));
