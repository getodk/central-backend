const { execSync } = require('node:child_process');

const should = require('should');

describe.only('lib/bin/s3', () => {
  const commands = [
    'count-blobs failed',
    'count-blobs pending',
    'count-blobs uploaded',
    'reset-failed-to-pending',
    'upload-pending',
  ];

  describe('s3 disabled', () => {
    const env = {
      ...process.env,
      NODE_CONFIG_ENV: 'default',
      NODE_CONFIG: JSON.stringify({
        // add config here if required
      }),
    };

    commands.forEach(cmd => {
      describe(`s3 ${cmd}`, () => {
        it('should fail with error', () => {
          try {
            execSync(`node lib/bin/s3 ${cmd}`, { env });
            should.fail('should have failed');
          } catch (err) {
            should(err.stderr).not.be.undefined();
            err.stderr.toString().should.match(/S3 blob support is not enabled/);
          }
        });

        it('should succeed silently if --quiet is passed', () => {
          const stdout = execSync(`node lib/bin/s3 --quiet ${cmd}`, { env });
          stdout.toString().should.eql('');
        });
      });
    });
  });
});
