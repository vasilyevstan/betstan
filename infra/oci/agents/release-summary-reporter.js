const fs = require('node:fs');
const path = require('node:path');

// Release artifacts are public. Never serialize a Playwright result, error, step or attachment.
module.exports = class ReleaseSummary {
  constructor({ outputDir }) {
    this.outputDir = outputDir;
    this.tests = [];
  }

  onTestEnd(test, result) {
    this.tests.push({
      title: test.title,
      status: result.status,
      durationMs: result.duration,
      phases: result.annotations.filter(item => item.type === 'phase').map(item => item.description),
    });
  }

  onEnd({ status }) {
    fs.mkdirSync(this.outputDir, { recursive: true });
    const revision = process.env.CLIENT_RELEASE_SHA;
    const clientSha = /^[0-9a-f]{40}$/.test(revision) ? revision : undefined;
    fs.writeFileSync(path.join(this.outputDir, 'summary.json'), JSON.stringify({ status, clientSha, tests: this.tests }, null, 2));
  }
};
