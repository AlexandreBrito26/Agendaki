-- bcrypt no próprio banco: usado pela API do Cloudflare Workers (frontend/worker).
CREATE EXTENSION IF NOT EXISTS pgcrypto;
