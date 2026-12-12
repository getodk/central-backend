const { execSync } = require('node:child_process');

const should = require('should');

const { testServiceFullTrx } = require('../setup');

describe('lib/bin/s3 @slow', () => {
  describe('s3 disabled', () => {
    const commands = [
      'count-blobs failed',
      'count-blobs pending',
      'count-blobs uploaded',
      'reset-failed-to-pending',
      'upload-pending',
    ];

    const env = {
      ...process.env,
      NODE_CONFIG_ENV: 'default',
    };

    commands.forEach(cmd => {
      describe(`s3 ${cmd}`, () => {
        it('should fail with error', testServiceFullTrx(() => {
          try {
            execSync(`node lib/bin/s3 ${cmd}`, { env });
            should.fail('should have failed');
          } catch (err) {
            should(err.stderr).not.be.undefined();
            err.stderr.toString().should.match(/S3 blob support is not enabled/);
          }
        }));

        it('should succeed silently if --quiet is passed', testServiceFullTrx(() => {
          const stdout = execSync(`node lib/bin/s3 --quiet ${cmd}`, { env });
          stdout.toString().should.eql('');
        }));
      });
    });
  });

  describe('s3 enabled, no blobs', () => {
    const env = {
      ...process.env,
      NODE_CONFIG_ENV: 'default',
      NODE_CONFIG: JSON.stringify({
        default: {
          external: {
            s3blobStore: {
              server: 'x://bad-protocol.example.test',
              accessKey: 'key-1',
              secretKey: 'secret-1',
              bucketName: 'test-bucket',
            },
          },
        },
      }),
    };

    describe('count-blobs', () => {
      [ 'failed', 'pending', 'uploaded' ].forEach(status => {
        it(`should count 0 blobs with status: ${status}`, testServiceFullTrx(() => {
          execSync(`node lib/bin/s3         count-blobs ${status}`, { env }).toString().should.eql('0\n');
          execSync(`node lib/bin/s3 --quiet count-blobs ${status}`, { env }).toString().should.eql('0\n');
        }));
      });
    });

    describe('reset-failed-to-pending', () => {
      it('should reset 0 blobs', testServiceFullTrx(() => {
        execSync('node lib/bin/s3         reset-failed-to-pending', { env }).toString().should.eql('0 blobs marked for re-uploading.\n');
        execSync('node lib/bin/s3 --quiet reset-failed-to-pending', { env }).toString().should.eql('0 blobs marked for re-uploading.\n');
      }));
    });

    describe('upload-pending', () => {
      it('should upload 0 blobs', testServiceFullTrx(() => {
        execSync('node lib/bin/s3         upload-pending', { env }).toString().should.match(/Uploading 0 blobs.*Upload completed/s);
        execSync('node lib/bin/s3 --quiet upload-pending', { env }).toString().should.match(/Uploading 0 blobs.*Upload completed/s);
      }));
    });
  });
});
