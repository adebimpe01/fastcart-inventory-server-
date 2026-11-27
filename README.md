# FastCart server (Phase 1)

```bash
cp .env.example .env      # set DATABASE_URL and the JWT secrets
npm install
npx prisma migrate dev --name init
npm run dev
```

Endpoints: POST /api/auth/register | verify-email | login | refresh | logout, GET /api/auth/me,
GET/PATCH /api/employees, POST /api/employees/invite, GET /api/employees/permissions/catalogue,
GET /api/invitations/:token, POST /api/invitations/:token/accept
