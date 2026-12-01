/// <reference types="vite/client" />
interface Window { Razorpay?: new (options: Record<string, any>) => { open: () => void; on: (event: string, handler: (response: any) => void) => void }; }
