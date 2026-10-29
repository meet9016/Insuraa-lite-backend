# Insuraa Lite — Backend API

Production-ready, scalable, and modular REST API backend for **Insuraa Lite** (Insurance Management System), built with **Node.js**, **Express.js**, **TypeScript**, and **MongoDB / Mongoose**.

---

## 🛠 Tech Stack

- **Runtime**: Node.js (v18+)
- **Framework**: Express.js
- **Language**: TypeScript (strict type checking & modern ES2022)
- **Database**: MongoDB with Mongoose ODM
- **Authentication**: JWT (JSON Web Tokens) with Access & Refresh Token rotation
- **Password Security**: bcryptjs hashing (with salt factor 10)
- **Validation**: Zod (type-safe request schema validation for body, query, and params)
- **Security & Utilities**:
  - `helmet` (Security headers)
  - `cors` (Configurable CORS origin with credentials)
  - `express-rate-limit` (Brute-force and DDoS protection)
  - `cookie-parser` (HTTP-only cookie token handling)
  - `morgan` (Structured HTTP request logger)

---

## 📁 Project Structure

```
Insuraa-lite-backend/
├── src/
│   ├── config/
│   │   ├── env.ts              # Zod-validated environment config
│   │   └── database.ts         # MongoDB connection & lifecycle hooks
│   ├── constants/
│   │   ├── httpStatusCodes.ts  # HTTP status constants
│   │   └── roles.ts            # RBAC roles (ADMIN, AGENT, STAFF)
│   ├── middlewares/
│   │   ├── auth.middleware.ts  # JWT verification & role authorization
│   │   ├── error.middleware.ts # Centralized global error handler
│   │   ├── rateLimiter.ts      # Rate limiters for general API & auth
│   │   └── validate.middleware.ts # Zod validator middleware
│   ├── modules/
│   │   ├── auth/               # Authentication & session management
│   │   │   ├── auth.controller.ts
│   │   │   ├── auth.routes.ts
│   │   │   ├── auth.service.ts
│   │   │   └── auth.validation.ts
│   │   ├── user/               # User model & user management
│   │   │   ├── user.model.ts
│   │   │   ├── user.controller.ts
│   │   │   ├── user.routes.ts
│   │   │   └── user.service.ts
│   │   ├── customer/           # Customer / Lead management
│   │   │   ├── customer.model.ts
│   │   │   ├── customer.controller.ts
│   │   │   ├── customer.routes.ts
│   │   │   ├── customer.service.ts
│   │   │   └── customer.validation.ts
│   │   ├── policy/             # Insurance policy management
│   │   │   ├── policy.model.ts
│   │   │   ├── policy.controller.ts
│   │   │   ├── policy.routes.ts
│   │   │   ├── policy.service.ts
│   │   │   └── policy.validation.ts
│   │   └── dashboard/          # Summary metrics & analytics
│   │       ├── dashboard.controller.ts
│   │       ├── dashboard.routes.ts
│   │       └── dashboard.service.ts
│   ├── types/
│   │   └── express.d.ts        # Express Request augmentation (req.user)
│   ├── utils/
│   │   ├── apiError.ts         # Operational error class
│   │   ├── apiResponse.ts      # Consistent API response envelope
│   │   ├── asyncHandler.ts     # Async exception catcher
│   │   └── jwt.ts              # JWT signing & verification helpers
│   ├── scripts/
│   │   └── seed.ts             # Database seeder with sample data
│   ├── app.ts                  # Express application setup
│   ├── server.ts               # Server bootstrap & graceful shutdown
│   └── routes/
│       └── index.ts            # Top-level API router (/api/v1)
├── .env.example
├── .gitignore
├── package.json
├── tsconfig.json
└── README.md
```

---

## 🚀 Getting Started

### 1. Prerequisites
- Node.js >= 18
- MongoDB instance running locally (or MongoDB Atlas connection string)

### 2. Install Dependencies
```bash
npm install
```

### 3. Environment Variables
Create a `.env` file from `.env.example`:
```bash
cp .env.example .env
```

Default `.env` configuration:
```env
PORT=5000
NODE_ENV=development
CLIENT_URL=http://localhost:3000

MONGODB_URI=mongodb://localhost:27017/insuraa-lite

JWT_SECRET=super-secret-jwt-key-change-in-production-min-32-chars-long
JWT_EXPIRES_IN=7d
JWT_REFRESH_SECRET=super-secret-refresh-key-change-in-production-min-32
JWT_REFRESH_EXPIRES_IN=30d

RATE_LIMIT_WINDOW_MS=900000
RATE_LIMIT_MAX_REQUESTS=100
```

### 4. Seed Initial Data (Optional)
Run the seeder to create sample admin & agent users, sample customers, and sample policies:
```bash
npm run seed
```
Default accounts created by seeder:
- **Admin**: `admin@insuraa.com` / `password123`
- **Agent**: `agent@insuraa.com` / `password123`

### 5. Run in Development Mode
```bash
npm run dev
```

### 6. Build and Run in Production Mode
```bash
npm run build
npm start
```

---

## 📡 API Endpoints

### 🩺 Health & Status
| Method | Endpoint | Description | Auth Required |
|---|---|---|---|
| `GET` | `/api/health` | Service health check | No |

### 🔐 Authentication (`/api/v1/auth`)
| Method | Endpoint | Description | Auth Required |
|---|---|---|---|
| `POST` | `/api/v1/auth/register` | Register a new user | No |
| `POST` | `/api/v1/auth/login` | Login with email and password | No |
| `POST` | `/api/v1/auth/refresh` | Refresh access token | No (Uses refresh token) |
| `POST` | `/api/v1/auth/logout` | Logout & invalidate refresh token | Yes |
| `GET` | `/api/v1/auth/me` | Get current logged-in user profile | Yes |
| `PATCH` | `/api/v1/auth/me` | Update personal profile | Yes |
| `POST` | `/api/v1/auth/change-password`| Change current password | Yes |

### 👥 Customers (`/api/v1/customers`)
| Method | Endpoint | Description | Auth Required |
|---|---|---|---|
| `GET` | `/api/v1/customers` | List customers (pagination, search, filter) | Yes |
| `POST` | `/api/v1/customers` | Create a new customer | Yes |
| `GET` | `/api/v1/customers/:id` | Get customer details by ID | Yes |
| `PATCH` | `/api/v1/customers/:id` | Update customer details | Yes |
| `DELETE` | `/api/v1/customers/:id`| Remove customer | Yes |

### 🛡 Insurance Policies (`/api/v1/policies`)
| Method | Endpoint | Description | Auth Required |
|---|---|---|---|
| `GET` | `/api/v1/policies` | List policies (pagination, filters by type/status) | Yes |
| `GET` | `/api/v1/policies/expiring` | Get policies expiring within next 30 days | Yes |
| `POST` | `/api/v1/policies` | Create new insurance policy | Yes |
| `GET` | `/api/v1/policies/:id` | Get policy details by ID | Yes |
| `PATCH` | `/api/v1/policies/:id` | Update policy details | Yes |
| `DELETE` | `/api/v1/policies/:id` | Remove policy | Yes |

### 📊 Dashboard (`/api/v1/dashboard`)
| Method | Endpoint | Description | Auth Required |
|---|---|---|---|
| `GET` | `/api/v1/dashboard/metrics` | Retrieve aggregated dashboard metrics | Yes |

---

## 🔒 Security Features
1. **Password Hashing**: Pre-save hook using bcrypt with salt rounds.
2. **Access & Refresh Tokens**: Short-lived access token with refresh token rotation.
3. **Role-Based Access Control**: Granular authorization by `UserRole` (`ADMIN`, `AGENT`, `STAFF`).
4. **Input Sanitization & Validation**: Powered by Zod schemas on body, params, and query strings.
5. **Security Headers**: Powered by Helmet to prevent clickjacking, MIME-sniffing, XSS, etc.
6. **Graceful Shutdown**: Intercepts `SIGINT` / `SIGTERM` signals to cleanly close database connections and pending requests.

<!-- import to postman link -->
<!-- http://localhost:5000/api-docs.json -->

## config -> env.ts file
env.ts aapke .env file ka Gatekeeper (Guard) hai jo ensure karta hai ki backend start hone se pehle saari configurations 100% correct aur strongly-typed hain.

