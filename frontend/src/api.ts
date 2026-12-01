// Use the local API during Vite development and the same-origin /api rewrite on Vercel.
const API_BASE = import.meta.env.VITE_API_URL || (import.meta.env.DEV ? 'http://localhost:4000/api' : '/api');

export class ApiError extends Error {
  constructor(message: string, public readonly status: number) { super(message); }
}

async function request<T>(path: string, init: RequestInit = {}, token?: string): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init.headers,
    },
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    const fieldErrors = payload.details?.fieldErrors
      ? Object.entries(payload.details.fieldErrors as Record<string, string[]>).flatMap(([field, messages]) => messages.map(message => `${field}: ${message}`))
      : [];
    const formErrors = Array.isArray(payload.details?.formErrors) ? payload.details.formErrors : [];
    const detail = [...fieldErrors, ...formErrors].join('; ');
    throw new ApiError(detail ? `${payload.error || 'Invalid request'} — ${detail}` : payload.error || `API request failed (${response.status})`, response.status);
  }
  return response.json() as Promise<T>;
}

export const smartparkApi = {
  base: API_BASE,
  health: () => request<{ok:boolean;database:string;service:string}>('/health'),
  login: (email: string, password: string) => request<{token:string;user:{id:string;name:string;email:string}}>('/auth/login', {method:'POST',body:JSON.stringify({email,password})}),
  register: (name: string, email: string, password: string) => request<{token:string;user:{id:string;name:string;email:string}}>('/auth/register', {method:'POST',body:JSON.stringify({name,email,password})}),
  adminLogin: (email: string, password: string) => request<{token:string;user:{id:string;email:string;role:string}}>('/admin/login', {method:'POST',body:JSON.stringify({email,password})}),
  facilities: () => request<any[]>('/facilities'),
  bookingSlots: (startsAt: string, endsAt: string) => request<{facility:{id:string;name:string;address:string};slots:any[]}>('/booking/slots?'+new URLSearchParams({startsAt,endsAt}).toString()),
  createFacility: (token: string, data: {name:string;address:string;slots:Array<{label:string;hourlyRate:number}>}) => request<any>('/facilities', {method:'POST',body:JSON.stringify(data)}, token),
  bookings: (token: string) => request<any[]>('/bookings', {}, token),
  createBooking: (token: string, slotId: string, startsAt: Date, endsAt: Date, vehicleNumber: string) => request<any>('/bookings', {method:'POST',body:JSON.stringify({slotId,startsAt:startsAt.toISOString(),endsAt:endsAt.toISOString(),vehicleNumber})}, token),
  cancelBooking: (token: string, bookingId: string) => request<any>(`/bookings/${encodeURIComponent(bookingId)}/cancel`, {method:'POST',body:'{}'}, token),
  rescheduleBooking: (token: string, bookingId: string, startsAt: Date, endsAt: Date) => request<any>(`/bookings/${encodeURIComponent(bookingId)}/reschedule`, {method:'POST',body:JSON.stringify({startsAt:startsAt.toISOString(),endsAt:endsAt.toISOString()})}, token),
  createPaymentOrder: (token: string, bookingId: string) => request<{orderId:string;amount:number;currency:'INR';keyId:string}>('/payments/order', {method:'POST',body:JSON.stringify({bookingId})}, token),
  paymentFailure: (token: string, bookingId: string, orderId: string) => request<{ok:boolean}>('/payments/failure', {method:'POST',body:JSON.stringify({bookingId,orderId})}, token),
  verifyPayment: (token: string, data: {bookingId:string;razorpay_order_id:string;razorpay_payment_id:string;razorpay_signature:string}) => request<any>('/payments/verify', {method:'POST',body:JSON.stringify(data)}, token),
  iotSensors: () => request<any[]>('/iot/sensors'),
};

export function subscribeToIot(onReading: (reading: {slotId:string;status:string}) => void, onGate?: (event: any) => void) {
  // Vercel functions do not share the backend's in-memory SSE subscriber set.
  // Production views refresh MySQL-backed status over the public API instead.
  if (!import.meta.env.DEV) return () => undefined;
  const stream = new EventSource(`${API_BASE}/iot/events`);
  stream.addEventListener('reading', event => {
    try { onReading(JSON.parse((event as MessageEvent).data)); } catch { /* Ignore malformed event payloads. */ }
  });
  if (onGate) stream.addEventListener('gate', event => {
    try { onGate(JSON.parse((event as MessageEvent).data)); } catch { /* Ignore malformed event payloads. */ }
  });
  return () => stream.close();
}
