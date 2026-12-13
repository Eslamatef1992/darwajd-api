import 'dotenv/config';

function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing environment variable ${name}`);
  }
  return v;
}

const nodeEnv = env('NODE_ENV', 'development');

export const config = {
  nodeEnv,
  isProd: nodeEnv === 'production',
  isTest: nodeEnv === 'test',
  port: Number(env('PORT', '4000')),
  corsOrigins: env('CORS_ORIGINS', 'http://localhost:5173').split(',').map((s) => s.trim()),
  apiPublicUrl: env('API_PUBLIC_URL', 'http://localhost:4000'),
  adminUrl: env('ADMIN_URL', 'http://localhost:5173'),
  webUrl: env('WEB_URL', 'http://localhost:5174'),
  db: {
    host: env('DB_HOST', '127.0.0.1'),
    port: Number(env('DB_PORT', '3306')),
    user: env('DB_USER', 'root'),
    password: env('DB_PASSWORD', ''),
    database: env('DB_NAME', 'darwajd'),
    // Only for MySQL on the same machine (127.0.0.1). Use TLS for a remote database instead.
    allowPublicKeyRetrieval: env('DB_ALLOW_PUBLIC_KEY_RETRIEVAL', 'false') === 'true',
  },
  jwtSecret: env('JWT_SECRET', nodeEnv === 'production' ? undefined : 'dev-secret-change-me'),
  jwtExpiresIn: env('JWT_EXPIRES_IN', '12h'),
  uploadDir: env('UPLOAD_DIR', './uploads'),
  mailgun: {
    apiKey: env('MAILGUN_API_KEY', ''),
    domain: env('MAILGUN_DOMAIN', ''),
    baseUrl: env('MAILGUN_BASE_URL', 'https://api.mailgun.net'),
    from: env('MAIL_FROM', 'Dar Wajd <no-reply@example.com>'),
    staffTo: env('MAIL_STAFF_TO', ''),
    logoUrl: env('LOGO_URL', ''),
    supportWhatsapp: env('SUPPORT_WHATSAPP', ''),
  },
  tap: {
    // Optional: keys are normally entered in Admin > Settings > Payments. This is a fallback.
    secretKey: env('TAP_SECRET_KEY', ''),
    baseUrl: env('TAP_BASE_URL', 'https://api.tap.company'),
  },
};
