# CareSync — Server

Backend API for **CareSync**, a next-generation telehealth and specialist care booking platform (Assignment-10). Patients find verified specialists, book consultation slots, pay online and get AI-guided triage; doctors (operators) manage schedules and patient queues; admins verify doctors and monitor platform analytics.

- **Live API:** https://caresync-server-4mdt.vercel.app
- **Client repository:** https://github.com/zahidhasan25/caresync-client
- **Client live site:** https://caresync-client-phi.vercel.app

## Tech Stack

- Node.js + Express.js
- MongoDB Atlas (native `mongodb` driver) with an in-memory fallback for local demo runs
- JWT authentication (httpOnly cookie + Bearer token) with role-based middleware
- Google OAuth login
- Stripe Checkout test-mode payments (SSLCommerz sandbox also supported; clearly-labelled demo flow when no gateway keys are configured)
- Gemini API for the AI Health Assistant (with rule-based triage fallback)

## Test Credentials

| Role | Email | Password |
| --- | --- | --- |
| Admin | `admin@caresync.com` | `Admin@1234` |
| Doctor / Operator | `doctor@caresync.com` | `Doctor@123` |
| Patient | `patient@caresync.com` | `Patient@123` |

## Key Features

- Role-based auth: Admin, Operator (Doctor/Clinic), Patient; password validation (min 6 chars, upper + lowercase); Google login
- Specialist catalog with compound filtering (search, department, fee range, location), sorting and server-side pagination
- Consultation slot management with overlap prevention; doctor identity auto-injected from the session
- Appointment booking with double-booking prevention, status flow (Pending → Confirmed → In-Progress → Completed / Cancelled), digital prescriptions
- Stripe Checkout / SSLCommerz sandbox payments with success/fail/cancel callbacks and transaction records
- AI Health Assistant: symptom triage, department recommendation, suggested specialists, safety disclaimer
- MongoDB aggregation analytics for operators and admin (revenue, monthly volume, top specialties)
- Admin doctor approval/verification, user suspend/reactivate and role management, transaction audit
- Wishlist (saved specialists), contact support tickets, profile management

## Local Setup

```bash
npm install
cp .env.example .env   # fill in your own values
npm start              # http://localhost:5000
npm test               # smoke test (in-memory mode, no keys needed)
```

Without `MONGODB_URI` the server runs in **in-memory mode** and seeds demo data on every start, so it works before Atlas is configured. With a real Atlas URI it uses MongoDB collections and aggregation pipelines.

### Environment Variables

See `.env.example`. Main ones: `MONGODB_URI`, `JWT_SECRET`, `CLIENT_URL`, `SERVER_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `STRIPE_SECRET_KEY`, `SSLCOMMERZ_STORE_ID`, `SSLCOMMERZ_STORE_PASSWORD`, `GEMINI_API_KEY`, `PORT`.

Google OAuth redirect URI to register: `<SERVER_URL>/api/auth/google/callback`.

## API Overview

| Area | Endpoints |
| --- | --- |
| Health | `GET /`, `GET /api/health` |
| Auth | `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, `GET /api/auth/google`, `GET /api/auth/google/callback` |
| Doctors | `GET /api/doctors` (filter/sort/paginate), `GET /api/doctors/featured`, `GET /api/doctors/:id`, `GET /api/departments` |
| Slots | `GET /api/slots/doctor/:doctorId`, `GET /api/slots/my`, `POST /api/slots`, `PATCH /api/slots/:id`, `DELETE /api/slots/:id` |
| Appointments | `POST /api/appointments`, `GET /api/appointments/my`, `PATCH /api/appointments/:id/cancel`, `GET /api/appointments/queue`, `PATCH /api/appointments/:id/status`, `PATCH /api/appointments/:id/prescription`, `GET /api/appointments` (admin) |
| Payments | `POST /api/payments/init`, `POST /api/payments/demo/confirm`, `GET /api/payments/stripe/success`, `POST /api/payments/success`, `/fail`, `/cancel`, `/ipn`, `GET /api/payments/my` |
| Analytics | `GET /api/analytics/operator`, `GET /api/analytics/admin` |
| Admin | `GET /api/admin/doctors`, `GET /api/admin/doctors/pending`, `PATCH /api/admin/doctors/:id/approve`, `/reject`, `/verify`, `GET /api/admin/users`, `PATCH /api/admin/users/:id/status`, `/role`, `GET /api/admin/transactions`, `GET /api/admin/tickets` |
| AI | `POST /api/ai/health-assistant` |
| Extras | `GET/POST /api/wishlist`, `DELETE /api/wishlist/:doctorId`, `POST /api/contact`, `GET/PATCH /api/users/me` |

## Deployment

Deployed on Vercel as a serverless Express app (`api/index.js` + `vercel.json`). Set all environment variables in the Vercel project settings, set `NODE_ENV=production`, and point `CLIENT_URL` / `SERVER_URL` to the live domains. The same code also runs on Render with `npm start`.

## Deployment Checklist (read before going live)

- `MONGODB_URI` **must** be set in production. Without it the server runs
  in-memory and data is lost between serverless instances (a loud warning
  is logged). Remove any `< >` brackets around the Atlas password and add
  `0.0.0.0/0` (or the host IPs) in Atlas Network Access.
- `CLIENT_URL` must be the exact live client origin (no trailing slash);
  CORS only allows `CLIENT_URL` and optional comma-separated
  `CLIENT_URLS` (preview domains); localhost origins are allowed only
  outside production. `SERVER_URL` must be the live server
  origin so Google and SSLCommerz callback URLs are correct.
- `JWT_SECRET` must be a long random value in production. If it is
  missing/default, the server falls back to a random per-instance secret
  (nobody can forge tokens, but sessions may reset on cold starts).
- Google OAuth: register **both** redirect URIs in Google Cloud Console:
  `http://localhost:5000/api/auth/google/callback` (local) and
  `<SERVER_URL>/api/auth/google/callback` (live).
- SSLCommerz callbacks are server URLs (`<SERVER_URL>/api/payments/success`
  etc.), so sandbox payment cannot complete against a localhost server
  from SSLCommerz's side — test real sandbox payment after deployment.
  Locally, the labelled demo checkout covers the full flow.
- Seeded slots cover the next 7 days and are automatically topped up on
  server start, so booking keeps working weeks after the first seed.
