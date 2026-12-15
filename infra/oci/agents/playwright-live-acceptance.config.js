const path = require('path');

const outputDir = path.resolve(
  process.env.OCI_E2E_OUTPUT_DIR || 'artifacts/oci-live-acceptance',
);

module.exports = {
  testDir: __dirname,
  testMatch: 'oci-live-acceptance.spec.js',
  timeout: 15 * 60 * 1000,
  expect: {
    timeout: 100 * 1000,
  },
  use: {
    baseURL: process.env.E2E_BASE_URL,
    trace: 'off',
    video: 'off',
    screenshot: 'off',
  },
  outputDir,
  preserveOutput: 'never',
  // No HTML reporter: it records typed values (the validation password) and
  // release evidence is public. Traces, videos and screenshots stay off too.
  reporter: [['list', { printSteps: true }], [require.resolve('./release-summary-reporter'), { outputDir }]],
};
