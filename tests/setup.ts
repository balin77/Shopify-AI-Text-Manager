import '@testing-library/jest-dom';
import { afterEach } from 'vitest';

// Mock environment variables for tests
process.env.NODE_ENV = 'test';
// Never post to a real Discord/Slack channel from a test run, whatever the shell exports.
process.env.ALERT_WEBHOOK_URL = '';
// Valid 32-byte hex key (64 hex characters)
process.env.ENCRYPTION_KEY = '988568df2b8ae4861f66586e234cb1ba58560d67e1842fa5040da8f98a3e5162';
process.env.SHOPIFY_API_KEY = 'test-api-key';
process.env.SHOPIFY_API_SECRET = 'test-api-secret';

console.log('✅ Test setup loaded');

// A stand-down plans a delayed re-check (a 45 s unref'd timer): never let one outlive its test.
afterEach(() => {
  (globalThis as { __cpExternalRecheckReset?: () => void }).__cpExternalRecheckReset?.();
});
