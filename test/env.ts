process.env.NODE_ENV = 'test';
process.env.DB_NAME = process.env.TEST_DB_NAME ?? 'darwajd_test';
process.env.UPLOAD_DIR = process.env.UPLOAD_DIR ?? '/tmp/darwajd-test-uploads';
process.env.MAILGUN_API_KEY = '';
process.env.TAP_SECRET_KEY = 'sk_test_fallbackkey';
