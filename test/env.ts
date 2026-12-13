process.env.NODE_ENV = 'test';
process.env.DB_NAME = process.env.TEST_DB_NAME ?? 'darwajd_test';
process.env.UPLOAD_DIR = process.env.UPLOAD_DIR ?? '/tmp/darwajd-test-uploads';
process.env.MAILGUN_API_KEY = '';
process.env.UPAYMENTS_API_KEY = 'test-key';
